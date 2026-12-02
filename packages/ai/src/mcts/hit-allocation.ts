import type {
  GameState,
  BattleHitAssignmentAction,
  FollowerInstance,
  Power,
  RegionId,
} from '@ruin/engine';
import { followersInRegion, effectiveDefense, isBattleHitAssignmentLegal, FOLLOWERS, UPGRADE_BY_ID } from '@ruin/engine';

/**
 * Enumerate hit-assignment actions at a battle_hit_assignment decision point.
 *
 * The engine's `enumerateBattleHitStrategies` only returns 3 hand-picked
 * strategies. MCTS wants a richer per-(power, class) action space so it can
 * ask "which group should I commit kills against?" — but every action it sees
 * must be legal, since the engine throws on underallocated assignments.
 *
 * Approach: enumerate strategic "intents" (commit K of one group; ka of A +
 * kb of B), then greedily complete each by taking peasants up to availability
 * and killing the cheapest remaining enemy until no further hit can be spent.
 * The completion step guarantees every emitted action satisfies the engine's
 * full-allocation predicate.
 *
 * Cap on total actions ~30 to keep MCTS branching tractable.
 */

interface Ctx {
  regionId: RegionId;
  hitsRemaining: number;
  peasantsAvailable: number;
  isWarFrenzy: boolean;
}

function readContext(state: GameState): Ctx | null {
  const ctx = state.pendingAction?.context;
  if (!ctx) return null;
  return {
    regionId: ctx['regionId'] as RegionId,
    hitsRemaining: ctx['hitsRemaining'] as number,
    peasantsAvailable: (ctx['peasantsAvailable'] as number | undefined) ?? 0,
    isWarFrenzy: Boolean(ctx['isWarFrenzy']),
  };
}


const MAX_ACTIONS = 30;

export function enumerateKillActions(
  state: GameState,
  attacker: Power,
): BattleHitAssignmentAction[] {
  if (state.pendingAction?.actionKind !== 'battle_hit_assignment') return [];
  const ctxRaw = readContext(state);
  if (!ctxRaw) return [];
  const ctx = ctxRaw;
  const region = state.regions[ctx.regionId];
  if (!region) return [];

  // Non-tipped, non-protected enemies only
  const enemies = followersInRegion(state, ctx.regionId).filter(f => {
    const ctrl = f.controlledBy ?? f.power;
    return ctrl !== attacker && !f.tipped && !f.protected;
  });

  // Per-enemy defense and attack, cached for the duration of enumeration.
  const defOf = new Map<string, number>();
  const atkOf = new Map<string, number>();
  for (const e of enemies) {
    defOf.set(e.id, effectiveDefense(state, ctx.regionId, e, attacker));
    const fDef = FOLLOWERS[e.power]?.[e.class];
    const upgs = state.powers[e.power]?.upgradesInPlay ?? [];
    const isUpg = fDef && upgs.some(uid => UPGRADE_BY_ID[uid]?.upgradeType === e.class);
    atkOf.set(e.id, (isUpg ? fDef?.upgraded.attack : fDef?.base.attack) ?? 0);
  }

  // Group by (controller, owner, class, effectiveDefense) so mind-controlled
  // or warFrenzyHits-weakened figures never hide behind higher-def native ones.
  const groups = new Map<string, FollowerInstance[]>();
  for (const f of enemies) {
    const ctrl = f.controlledBy ?? f.power;
    const def = defOf.get(f.id) ?? 0;
    const key = `${ctrl}|${f.power}|${f.class}|${def}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(f);
  }
  // Sort each group by id for determinism
  for (const members of groups.values()) {
    members.sort((a, b) => a.id.localeCompare(b.id));
  }
  const groupArr = Array.from(groups.values());

  const actions: BattleHitAssignmentAction[] = [];
  const seen = new Set<string>();

  function emitCompleted(intent: string[], peasantsFirst: boolean): void {
    if (actions.length >= MAX_ACTIONS) return;
    const killed = new Set<string>();
    let spent = 0;
    for (const id of intent) {
      const def = defOf.get(id);
      if (def === undefined) continue;
      if (spent + def > ctx.hitsRemaining) continue;
      killed.add(id);
      spent += def;
    }

    let peasants = 0;
    if (peasantsFirst) {
      peasants = Math.min(ctx.peasantsAvailable, ctx.hitsRemaining - spent);
      spent += peasants;
    }

    const remaining = enemies
      .filter(e => !killed.has(e.id))
      .map(e => ({ id: e.id, def: defOf.get(e.id) ?? 0 }))
      .filter(e => e.def > 0)
      .sort((a, b) => a.def - b.def);
    for (const e of remaining) {
      if (spent + e.def > ctx.hitsRemaining) continue;
      killed.add(e.id);
      spent += e.def;
    }

    if (!peasantsFirst) {
      peasants = Math.min(ctx.peasantsAvailable, ctx.hitsRemaining - spent);
      spent += peasants;
    }

    // During War Frenzy, carry leftover sub-lethal hits onto the strongest surviving enemy.
    let warFrenzyPartialHits: Array<{ followerId: string; hits: number }> | undefined;
    const leftover = ctx.hitsRemaining - spent;
    if (ctx.isWarFrenzy && leftover > 0) {
      const survivors = enemies
        .filter(e => !killed.has(e.id) && (defOf.get(e.id) ?? 0) > leftover)
        .sort((a, b) => (atkOf.get(b.id) ?? 0) - (atkOf.get(a.id) ?? 0) || (defOf.get(a.id) ?? 99) - (defOf.get(b.id) ?? 99));
      if (survivors.length > 0) {
        warFrenzyPartialHits = [{ followerId: survivors[0]!.id, hits: leftover }];
      }
    }

    const followerIds = [...killed].sort();
    const partialKey = warFrenzyPartialHits ? warFrenzyPartialHits.map(h => `${h.followerId}:${h.hits}`).join(',') : '';
    const key = `${followerIds.join(',')}|${peasants}|${partialKey}`;
    if (seen.has(key)) return;
    seen.add(key);
    actions.push({
      kind: 'battle_hit_assignment',
      power: attacker,
      regionId: ctx.regionId,
      followerIds,
      ...(peasants > 0 ? { peasantsToTake: peasants } : {}),
      ...(warFrenzyPartialHits ? { warFrenzyPartialHits } : {}),
    });
  }

  function addIntent(intent: string[]): void {
    // Always try enemies-first so killing 3+ enemy groups is never blocked by a Peasant;
    // when Peasants are present, also emit the peasants-first variant.
    emitCompleted(intent, false);
    if (ctx.peasantsAvailable > 0) {
      emitCompleted(intent, true);
    }
  }

  // ── High-priority global intents (never truncated by MAX_ACTIONS) ────────
  // 1. All-cultists first, cheapest def
  addIntent(enemies.filter(e => e.class === 'cultist').sort((a, b) => (defOf.get(a.id) ?? 0) - (defOf.get(b.id) ?? 0)).map(e => e.id));
  // 2. Highest attack first
  addIntent(enemies.slice().sort((a, b) => (atkOf.get(b.id) ?? 0) - (atkOf.get(a.id) ?? 0) || (defOf.get(a.id) ?? 0) - (defOf.get(b.id) ?? 0)).map(e => e.id));
  // 3. Pure greedy (cheapest def / peasants)
  addIntent([]);

  // ── Single-group commits: max kills per group first (fair across all powers), then lower k
  for (const members of groupArr) {
    const def = defOf.get(members[0]!.id) ?? 0;
    if (def <= 0) continue;
    const maxKills = Math.min(members.length, Math.floor(ctx.hitsRemaining / def));
    if (maxKills >= 1) addIntent(members.slice(0, maxKills).map(f => f.id));
  }
  for (const members of groupArr) {
    const def = defOf.get(members[0]!.id) ?? 0;
    if (def <= 0) continue;
    const maxKills = Math.min(members.length, Math.floor(ctx.hitsRemaining / def));
    for (let k = maxKills - 1; k >= 1; k--) {
      addIntent(members.slice(0, k).map(f => f.id));
    }
  }

  // ── Cross-group pair commits: K_a from group A + K_b from group B ───────
  for (let i = 0; i < groupArr.length && actions.length < MAX_ACTIONS; i++) {
    for (let j = i + 1; j < groupArr.length && actions.length < MAX_ACTIONS; j++) {
      const a = groupArr[i]!;
      const b = groupArr[j]!;
      const defA = defOf.get(a[0]!.id) ?? 0;
      const defB = defOf.get(b[0]!.id) ?? 0;
      if (defA <= 0 || defB <= 0) continue;
      const maxA = Math.min(a.length, Math.floor(ctx.hitsRemaining / defA));
      const maxB = Math.min(b.length, Math.floor(ctx.hitsRemaining / defB));
      for (let ka = maxA; ka >= 1 && actions.length < MAX_ACTIONS; ka--) {
        for (let kb = maxB; kb >= 1 && actions.length < MAX_ACTIONS; kb--) {
          if (ka * defA + kb * defB > ctx.hitsRemaining) continue;
          addIntent([...a.slice(0, ka), ...b.slice(0, kb)].map(f => f.id));
        }
      }
    }
  }

  if (actions.length === 0) {
    actions.push({ kind: 'battle_hit_assignment', power: attacker, regionId: ctx.regionId, followerIds: [] });
  }

  // Safety net — if a strategic intent somehow produced an illegal action
  // (state-dependent effects we didn't model), keep the engine-legal subset.
  // After the greedy fixup this should be a no-op in practice.
  const pendingCtx = state.pendingAction?.context;
  const filtered = actions.filter(a => isBattleHitAssignmentLegal(state, a, pendingCtx));
  return filtered.length > 0 ? filtered : actions;
}
