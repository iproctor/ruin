import type {
  GameState, Power, RegionId, FollowerInstance,
  CorruptionHarvestChoiceAction, BattleNextStep, BattleHitAssignmentAction,
  CompanionDiceRollAction, RaptureChoiceAction, WorldCardEffectAction,
} from '../types.js';
import {
  CARD_BY_ID, REGION_ORDER, FOLLOWERS, UPGRADES, UPGRADE_BY_ID, WORLD_CARD_BY_ID,
} from '../constants.js';
import {
  updatePower, updateRegion, isWorldCardActive, followersInRegion,
  isRuined, countRegionCard, isWarCryActive,
} from '../helpers.js';
import { rollWithExplosions, countHits, makeRng, shuffle } from '../dice.js';
import { GameLog } from '../gameLog.js';
import type { ApplyResult } from '../reducers.js';

// ─── Companion-mode dice helper ──────────────────────────────────────────────

/** If humanRollsDice is on and the given power is a human who has not yet
 *  reported hits for this roll, pause the phase. Otherwise return either the
 *  pre-reported hits (and consume them) or null to indicate a normal roll. */
function consumeCompanionHits(
  state: GameState,
  power: Power,
  kind: 'normal' | 'war_frenzy' | 'undying_fury',
): { state: GameState; hits: number } | null {
  const cd = state.battleState?.companionDice;
  if (cd && cd.power === power && cd.kind === kind) {
    const s: GameState = {
      ...state,
      battleState: state.battleState ? { ...state.battleState, companionDice: null } : null,
    };
    return { state: s, hits: cd.hits };
  }
  return null;
}

function shouldPauseForCompanionRoll(state: GameState, power: Power): boolean {
  if (!state.companionOptions?.humanRollsDice) return false;
  return state.powers[power]?.playerType === 'human';
}

function pauseForCompanionRoll(
  state: GameState,
  regionId: RegionId,
  power: Power,
  diceCount: number,
  kind: 'normal' | 'war_frenzy' | 'undying_fury',
  resumeStep: BattleNextStep,
  log: GameLog,
): { state: GameState; log: GameLog } {
  const s: GameState = {
    ...state,
    battleState: {
      ...state.battleState!,
      nextStep: resumeStep,
      companionDice: null,
    },
    pendingAction: {
      waitingFor: power,
      actionKind: 'companion_dice_roll',
      context: { regionId, diceCount, kind },
    },
  };
  log.emit({
    type: 'awaiting_action',
    power,
    actionKind: 'companion_dice_roll',
    context: { regionId, diceCount, kind },
    description: `${regionId}: ${power} rolls ${diceCount} die${diceCount === 1 ? '' : 'ce'} on the physical board — report hits.`,
  });
  return { state: s, log };
}

/** Resume battle after a companion dice-roll action. Stores the reported hits
 *  in battleState so the subsequent roll step uses them instead of rolling. */
export function applyCompanionDiceRoll(
  state: GameState,
  action: CompanionDiceRollAction,
): { state: GameState; log: GameLog } {
  const log = new GameLog();
  const ctx = state.pendingAction?.context ?? {};
  const kind = (ctx['kind'] as 'normal' | 'war_frenzy' | 'undying_fury') ?? 'normal';
  const s: GameState = {
    ...state,
    pendingAction: null,
    battleState: state.battleState
      ? { ...state.battleState, companionDice: { power: action.power, kind, hits: Math.max(0, action.hits | 0) } }
      : null,
  };
  return { state: s, log };
}

// ─── Entry point ─────────────────────────────────────────────────────────────

export function resolveBattlePhase(
  state: GameState,
): { state: GameState; log: GameLog } {
  // Mid-battle resume: battleState already exists after a hit assignment or harvest choice
  if (state.battleState) {
    return resumeBattle(state);
  }

  // Fresh entry: create new battleState
  const s: GameState = {
    ...state,
    phase: 'battle',
    battleState: {
      regionOrder: [...REGION_ORDER],
      currentRegionIndex: 0,
      log: [],
      nextStep: null,
    },
  };
  const log = new GameLog();
  return resolveFromRegion(s, 0, log);
}

/** Resume battle after a hit assignment or corruption harvest choice. */
function resumeBattle(state: GameState): { state: GameState; log: GameLog } {
  const log = new GameLog();
  let s = state;
  const nextStep = s.battleState!.nextStep;
  const regionIdx = s.battleState!.currentRegionIndex;
  const regionId = REGION_ORDER[regionIdx]!;

  // After corruption harvest choice: nextStep is null, advance to next region
  if (nextStep === null) {
    return resolveFromRegion(s, regionIdx + 1, log);
  }

  // After hit assignment: resume from nextStep
  s = { ...s, battleState: { ...s.battleState!, nextStep: null } };

  // War Frenzy clears tipped figures before normal battle starts.
  // If Xarm killed enemies via War Frenzy, award the DAC here (these
  // figures won't be visible to the normal runPostNormal DAC check).
  if (nextStep.type === 'normal_battle' && nextStep.clearTipped) {
    const tipped = followersInRegion(s, regionId).filter(f => f.tipped);
    // War Frenzy supplies its own attack via the card's dice, so a frenzy
    // kill earns Xarm the DAC even with no Xarm figures in the region.
    const enemyKilledByFrenzy = s.activePowers.includes('xarm') &&
      tipped.some(f => (f.controlledBy ?? f.power) !== 'xarm');
    for (const f of tipped) {
      s = removeFigureFromBoard(s, regionId, f.id, log).state;
    }
    if (enemyKilledByFrenzy && !s.powers['xarm']!.dacRegionsThisPhase.includes(regionId)) {
      s = log.apply(s, { type: 'dial_counter', regionId, power: 'xarm' as Power });
    }
  }

  let inner: { state: GameState; log: GameLog };
  switch (nextStep.type) {
    case 'normal_battle':
      inner = runNormalBattle(s, regionId, nextStep.powerIndex, log);
      break;
    case 'undying_fury':
      inner = runUndyingFury(s, regionId, nextStep.powerIndex, log);
      break;
    case 'post_normal':
      inner = runPostNormal(s, regionId, log);
      break;
    case 'post_undying':
      inner = runPostUndying(s, regionId, log);
      break;
    case 'war_frenzy_step': {
      inner = runWarFrenzy(s, regionId, log);
      // After War Frenzy resolves (no pendingAction), continue the region's
      // normal sequence: normal battle (unless Euphoric Haze skips it).
      if (inner.state.pendingAction === null) {
        const region = inner.state.regions[regionId]!;
        const changerOfFateActive2 = regionCardActive(inner.state, regionId, 'tenzen_changer_of_fate');
        const euphoricHaze = !changerOfFateActive2 && regionCardActive(inner.state, regionId, 'lasha_ecstasy');
        if (!euphoricHaze) {
          inner = runNormalBattle(inner.state, regionId, 0, inner.log);
        } else {
          inner = runPostNormal(inner.state, regionId, inner.log);
        }
      }
      break;
    }
    case 'post_rapture': {
      // Lasha just submitted a rapture_choice; pick up the rest of the region
      // (War Frenzy → normal battle → ...).
      inner = resolveRegionAfterRapture(s, regionId, log);
      break;
    }
  }

  // If the step paused for another choice, return
  if (inner.state.pendingAction) {
    return { state: inner.state, log };
  }

  // Otherwise advance to the next region
  const nextIdx = inner.state.battleState!.currentRegionIndex + 1;
  return resolveFromRegion(inner.state, nextIdx, log);
}

/** Resume after a Corruption's Harvest choice has been submitted. */
export function applyCorruptionHarvestChoice(
  state: GameState,
  action: CorruptionHarvestChoiceAction,
): { state: GameState; log: GameLog } {
  const log = new GameLog();
  let s: GameState = { ...state, pendingAction: null };
  const { regionId, followerIds } = action;

  // Kill each chosen figure
  for (const fId of followerIds) {
    const r = killFollower(s, regionId, fId, 'gormen', log);
    s = r.state;
  }

  return { state: s, log };
}

/**
 * Sequentially simulate the engine's affordability accounting for a
 * battle_hit_assignment action and return whether it would leave hits unused
 * while a kill or peasant claim is still affordable. Same logic used by both
 * the engine validation (throws) and the AI's enumerator (filters).
 *
 * Pass `pendingContext` explicitly so MCTS expansion can validate child
 * actions against the context from the parent's pendingAction rather than
 * relying on `state.pendingAction` (which may already point to the next
 * decision after speculative apply).
 */
export function isBattleHitAssignmentLegal(
  state: GameState,
  action: BattleHitAssignmentAction,
  pendingContext?: Record<string, unknown>,
): boolean {
  const ctx = pendingContext ?? state.pendingAction?.context;
  if (!ctx) return true;
  const hitsBudget = (ctx['hitsRemaining'] as number | undefined) ?? Infinity;
  if (!Number.isFinite(hitsBudget)) return true;
  const changerOfFateActive = (ctx['changerOfFateActive'] as boolean | undefined) ?? false;

  const { regionId, followerIds, peasantsToTake = 0, power: attacker, warFrenzyPartialHits } = action;
  if (peasantsToTake < 0) return false;
  const isWarFrenzy = Boolean(ctx['isWarFrenzy']);
  if (!isWarFrenzy && warFrenzyPartialHits && warFrenzyPartialHits.length > 0) return false;

  let spent = peasantsToTake;
  for (const e of warFrenzyPartialHits ?? []) {
    if (e.hits <= 0) return false;
    spent += e.hits;
  }
  const killed = new Set<string>();
  for (const fId of followerIds) {
    if (killed.has(fId)) continue;
    let fig: FollowerInstance | undefined;
    for (const p of state.activePowers) {
      fig = state.powers[p]!.followers.find(f => f.id === fId && f.regionId === regionId);
      if (fig) break;
    }
    if (!fig) continue;
    if ((fig.controlledBy ?? fig.power) === attacker || fig.tipped || fig.protected) continue;
    const def = effectiveDefense(state, regionId, fig, attacker);
    if (spent + def > hitsBudget) continue;
    spent += def;
    killed.add(fId);
  }
  if (spent > hitsBudget) return false;
  const leftover = hitsBudget - spent;
  if (leftover <= 0) return true;

  const peasantsRemaining =
    state.regions[regionId]!.tokens.filter(t => t === 'peasant').length - peasantsToTake;
  if (peasantsRemaining > 0) return false;

  const remainingEnemies = getEnemyFigures(state, regionId, attacker, changerOfFateActive)
    .filter(e => !killed.has(e.figure.id));
  if (remainingEnemies.some(e => e.defense <= leftover)) return false;

  return true;
}

/** Resume after a battle hit assignment choice has been submitted. */
export function applyBattleHitAssignment(
  state: GameState,
  action: BattleHitAssignmentAction,
): ApplyResult {
  const log = new GameLog();
  let s: GameState = { ...state, pendingAction: null };

  const { regionId, followerIds, peasantsToTake = 0, power: attacker, warFrenzyPartialHits } = action;
  const ctx = state.pendingAction!.context;
  const changerOfFateActive = ctx['changerOfFateActive'] as boolean;

  if (!isBattleHitAssignmentLegal(state, action, ctx)) {
    const hitsBudget = (ctx['hitsRemaining'] as number | undefined) ?? Infinity;
    throw new Error(
      `battle_hit_assignment underallocated in ${regionId}: ${hitsBudget} hit(s) budget unused but a kill/peasant is still affordable for ${attacker}`,
    );
  }

  // Apply War Frenzy partial hits (don't kill, just accumulate on figure for Xarm's normal battle)
  let partialSpent = 0;
  const isWarFrenzy = Boolean(ctx['isWarFrenzy']);
  if (isWarFrenzy && warFrenzyPartialHits && warFrenzyPartialHits.length > 0) {
    for (const { followerId, hits } of warFrenzyPartialHits) {
      if (hits <= 0) continue;
      let targetFig: FollowerInstance | undefined;
      for (const p of s.activePowers) {
        targetFig = s.powers[p]!.followers.find(f => f.id === followerId && f.regionId === regionId);
        if (targetFig) break;
      }
      if (!targetFig || (targetFig.controlledBy ?? targetFig.power) === attacker || targetFig.tipped || targetFig.protected) continue;
      s = log.apply(s, { type: 'war_frenzy_partial', regionId, followerId, hits });
      partialSpent += hits;
    }
  }

  // Claim chosen peasants first
  let actualPeasants = 0;
  for (let i = 0; i < peasantsToTake; i++) {
    if (!s.regions[regionId]!.tokens.includes('peasant')) break;
    s = claimPeasant(s, regionId, attacker, log);
    actualPeasants++;
  }

  // Apply kills for each chosen follower. Track remaining hits so we can't
  // kill more than the attacker paid for (e.g. an upgraded-defense figure
  // that the caller misjudged as defense 1).
  const hitsRemaining = (ctx['hitsRemaining'] as number | undefined) ?? Infinity;
  let hitsLeft = hitsRemaining - actualPeasants - partialSpent;
  let xarmKilledEnemy = false;
  const killedIds = new Set<string>();
  for (const fId of followerIds) {
    if (killedIds.has(fId)) continue;
    // Find figure in powers
    let figure: FollowerInstance | undefined;
    for (const p of s.activePowers) {
      figure = s.powers[p]!.followers.find(f => f.id === fId && f.regionId === regionId);
      if (figure) break;
    }
    if (!figure) continue;
    if ((figure.controlledBy ?? figure.power) === attacker || figure.tipped || figure.protected) continue;

    const defense = effectiveDefense(s, regionId, figure, attacker);
    if (hitsLeft < defense) continue; // not enough hits — skip this kill
    hitsLeft -= defense;
    killedIds.add(fId);
    if (attacker === 'xarm' && (figure.controlledBy ?? figure.power) !== 'xarm') {
      xarmKilledEnemy = true;
    }

    // Mark as tipped (battle_kill event sets tipped=true in applyEvent)
    s = log.apply(s, { type: 'battle_kill', regionId, attacker, targetPower: figure.power as Power, targetClass: figure.class, targetId: fId });

    // Xarm Heart Offering: draw a chaos card per kill (stacks per copy)
    const ritualCopies = countRegionCard(s, regionId, 'xarm_ritual_death');
    if (ritualCopies > 0 && attacker === 'xarm') {
      for (let d = 0; d < ritualCopies; d++) {
        s = drawCardForPower(s, 'xarm', log);
      }
    }

    // Xarm Heartrippers upgrade: place 1 corruption token per warrior kill
    // (cannot place corruption in ruined regions or under War Cry).
    if (attacker === 'xarm' &&
        !isRuined(s.regions[regionId]!) &&
        !isWarCryActive(s, regionId) &&
        s.powers['xarm']!.upgradesInPlay.includes('xarm_heartrippers_up') &&
        followersInRegion(s, regionId, 'xarm').some(f => f.class === 'warrior')) {
      s = log.apply(s, { type: 'heartrippers_corruption', regionId, tokens: 1 });
    }

    if (attacker === 'tenzen' && !changerOfFateActive) {
      const slots = s.regions[regionId]!.chaosCards;
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        if (slot?.cardId === 'tenzen_persistence_matrix' && slot.playedBy === 'tenzen') {
          s = log.apply(s, { type: 'card_effect', subtype: 'persistence_matrix_marked', regionId, slotIndex: i as 0 | 1 });
        }
      }
    }
  }

  if (xarmKilledEnemy && !s.powers['xarm']!.dacRegionsThisPhase.includes(regionId)) {
    s = log.apply(s, { type: 'dial_counter', regionId, power: 'xarm' as Power });
  }

  return { state: s, log };
}

// ─── Region iteration ─────────────────────────────────────────────────────────

function resolveFromRegion(
  state: GameState,
  startIdx: number,
  log: GameLog,
): { state: GameState; log: GameLog } {
  let s = state;
  const regions = REGION_ORDER;

  for (let i = startIdx; i < regions.length; i++) {
    const regionId = regions[i]!;
    s = {
      ...s,
      battleState: s.battleState
        ? { ...s.battleState, currentRegionIndex: i }
        : null,
    };

    const result = resolveRegion(s, regionId, log);
    s = result.state;
    log = result.log;

    if (s.pendingAction !== null) {
      return { state: s, log };
    }
  }

  // All regions done — apply end-of-battle effects then move to corruption
  return finalizeBattle(s, log);
}

// ─── Single-region resolution ─────────────────────────────────────────────────

function resolveRegion(
  state: GameState,
  regionId: RegionId,
  log: GameLog,
): { state: GameState; log: GameLog } {
  let s = state;
  const region = s.regions[regionId]!;
  const activePowers = s.activePowers;

  // Determine which powers have figures here (controlling = controlledBy ?? power)
  const regionFigures = followersInRegion(s, regionId);
  const powersPresent = activePowers.filter(p =>
    regionFigures.some(f => (f.controlledBy ?? f.power) === p)
  );

  // Electors Sue for Peace: no battles if event token in region
  if (isWorldCardActive(s, 'electors_sue_for_peace') && region.tokens.includes('event')) {
    return { state: s, log };
  }

  // Detect card effects (Changer of Fate cancels all other card text).
  const changerOfFateActive = regionCardActive(s, regionId, 'tenzen_changer_of_fate');

  // Check if any power can roll dice (attack > 0 or War Frenzy present)
  const hasWarFrenzy = !changerOfFateActive && regionCardActive(s, regionId, 'xarm_war_frenzy');
  const xarmPresent = powersPresent.includes('xarm');

  // War Frenzy fires even if xarm has no figures in the region — the card
  // itself acts as xarm's "presence" for pre-battle dice rolls.
  const effectivePowers = (hasWarFrenzy && !xarmPresent)
    ? [...powersPresent, 'xarm' as const]
    : powersPresent;

  const hasPeasants = region.tokens.includes('peasant');
  const hasEnemyTargets = (attacker: Power) =>
    getEnemyFigures(s, regionId, attacker, changerOfFateActive).length > 0;

  const powersThatCanRoll = effectivePowers.filter(p => {
    const totalAttack = getTotalAttack(s, regionId, p);
    return (totalAttack > 0 || (p === 'xarm' && hasWarFrenzy)) &&
      (hasPeasants || hasEnemyTargets(p));
  });

  // Check whether Inevitable Rot has valid targets even if no dice are rolled
  const hasActiveInevitableRot = !changerOfFateActive &&
    regionCardActive(s, regionId, 'gormen_inevitable_rot') &&
    (region.corruptionTokens['gormen'] ?? 0) > 0 &&
    regionFigures.some(f => {
      const ctrl = f.controlledBy ?? f.power;
      return ctrl !== 'gormen' && (f.class === 'cultist' || f.class === 'warrior') && !f.tipped && !f.protected;
    });

  // Check whether Lasha's Rapture upgrade has an eligible enemy (even if Fate-Shielded)
  const lashaRapturePresent = powersPresent.includes('lasha') &&
    s.powers['lasha']!.upgradesInPlay.includes('lasha_rapture_up') &&
    regionFigures.some(f => f.class === 'incarnation' && (f.controlledBy ?? f.power) === 'lasha');
  const hasRaptureTarget = lashaRapturePresent &&
    regionFigures.some(f => (f.controlledBy ?? f.power) !== 'lasha' && (f.class === 'cultist' || f.class === 'warrior'));

  // Battle occurs if someone can roll (with targets) or Rapture can enthrall
  const battleOccurs = powersThatCanRoll.length > 0 || hasRaptureTarget;
  if (!battleOccurs) {
    if (hasActiveInevitableRot) {
      return runPostUndying(s, regionId, log);
    }
    return { state: s, log };
  }

  // Emit region start event
  log.emit({ type: 'battle_region_start', regionId });

  // ── Beginning-of-battle: Rapture upgrade (Lasha) ─────────────────────────
  // Rapture is an Upgrade (NOT a Chaos Card), so Changer of Fate does NOT
  // cancel it. Deduplicate identical target equivalence classes so we only
  // pause when 2+ strategically distinct enemy Cultists/Warriors exist.
  if (lashaRapturePresent) {
    const raptureRegionFigs = followersInRegion(s, regionId);
    const targets = raptureRegionFigs.filter(f => {
      const ctrl = f.controlledBy ?? f.power;
      return ctrl !== 'lasha' && (f.class === 'cultist' || f.class === 'warrior');
    });
    const seenKeys = new Set<string>();
    const uniqueTargets: FollowerInstance[] = [];
    for (const f of targets) {
      const freeUsed = (s.powers[f.power]?.freeRedeployIds ?? []).includes(f.id) ? 1 : 0;
      const key = `${f.power}|${f.controlledBy ?? f.power}|${f.class}|${f.protected ? 1 : 0}|${f.warFrenzyHits}|${freeUsed}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        uniqueTargets.push(f);
      }
    }
    if (uniqueTargets.length >= 2) {
      return pauseForRaptureChoice(s, regionId, uniqueTargets.map(t => t.id), log);
    }
    const target = uniqueTargets[0];
    if (target) {
      s = log.apply(s, { type: 'rapture_control', regionId, targetPower: target.power as Power, targetClass: target.class, targetId: target.id });
    }
  }

  return resolveRegionAfterRapture(s, regionId, log);
}

/** Continuation of `resolveRegion` after the (possibly interactive) Rapture
 *  enthrall step. Called both from the initial path and from `resumeBattle`
 *  when the player has just submitted a `rapture_choice`. */
function resolveRegionAfterRapture(
  state: GameState,
  regionId: RegionId,
  log: GameLog,
): { state: GameState; log: GameLog } {
  let s = state;
  const region = s.regions[regionId]!;
  const regionFigures = followersInRegion(s, regionId);
  const powersPresent = s.activePowers.filter(p =>
    regionFigures.some(f => (f.controlledBy ?? f.power) === p)
  );
  const changerOfFateActive = regionCardActive(s, regionId, 'tenzen_changer_of_fate');
  const hasWarFrenzy = regionCardActive(s, regionId, 'xarm_war_frenzy');
  // Ecstasy: "No figures roll battle dice in this region this round." This
  // suppresses every dice-rolling step — War Frenzy, normal battle, and
  // Undying Fury (gated below). Computed up-front so the War Frenzy block
  // can also check it.
  const euphoricHaze = !changerOfFateActive && regionCardActive(s, regionId, 'lasha_ecstasy');

  const hasPeasants = region.tokens.includes('peasant');
  const hasAnyNormalTarget = powersPresent.some(p =>
    getTotalAttack(s, regionId, p) > 0 &&
    (hasPeasants || getEnemyFigures(s, regionId, p, changerOfFateActive).length > 0)
  );
  const hasWarFrenzyTarget = !changerOfFateActive && hasWarFrenzy &&
    (hasPeasants || getEnemyFigures(s, regionId, 'xarm', changerOfFateActive).length > 0);
  if (!hasAnyNormalTarget && !hasWarFrenzyTarget) {
    // Still run end-of-battle effects (e.g. Gormen's Inevitable Rot) even when
    // Rapture removed the only attacker or all enemies are Fate-Shielded.
    return runPostUndying(s, regionId, log);
  }

  // ── Beginning-of-battle: War Frenzy ──────────────────────────────────────
  if (!euphoricHaze && hasWarFrenzyTarget) {
    const wfResult = runWarFrenzy(s, regionId, log);
    s = wfResult.state;
    log = wfResult.log;
    if (s.pendingAction !== null) return { state: s, log };
  }

  // ── Normal battle dice ────────────────────────────────────────────────────
  if (!euphoricHaze) {
    const result = runNormalBattle(s, regionId, 0, log);
    s = result.state;
    log = result.log;
    if (s.pendingAction !== null) return { state: s, log };
  } else {
    // Skip normal battle but still run post_normal
    const result = runPostNormal(s, regionId, log);
    s = result.state;
    log = result.log;
    if (s.pendingAction !== null) return { state: s, log };
  }

  // unused — region/peasants only referenced inside conditionals above
  void region;
  return { state: s, log };
}

function pauseForRaptureChoice(
  state: GameState,
  regionId: RegionId,
  candidateIds: string[],
  log: GameLog,
): { state: GameState; log: GameLog } {
  const s: GameState = {
    ...state,
    battleState: {
      ...state.battleState!,
      nextStep: { type: 'post_rapture' },
    },
    pendingAction: {
      waitingFor: 'lasha',
      actionKind: 'rapture_choice',
      context: { regionId, candidateIds },
    },
  };
  log.emit({
    type: 'awaiting_action',
    power: 'lasha',
    actionKind: 'rapture_choice',
    context: { regionId, candidateIds },
    description: `${regionId}: Lasha must choose an enemy Cultist or Warrior to enthrall via The Rapture.`,
  });
  return { state: s, log };
}

/** Resume after Lasha submitted a rapture_choice. Re-validates the target,
 *  applies the rapture_control event, then continues the region's pipeline. */
export function applyRaptureChoice(
  state: GameState,
  action: RaptureChoiceAction,
): { state: GameState; log: GameLog } {
  const log = new GameLog();
  let s: GameState = { ...state, pendingAction: null };
  const { regionId, targetFollowerId } = action;

  const figs = followersInRegion(s, regionId);
  const target = figs.find(f => f.id === targetFollowerId);
  if (!target) {
    throw new Error(`rapture_choice: target ${targetFollowerId} not in ${regionId}`);
  }
  const ctrl = target.controlledBy ?? target.power;
  if (ctrl === 'lasha' || (target.class !== 'cultist' && target.class !== 'warrior')) {
    throw new Error(`rapture_choice: ${targetFollowerId} is not a valid Rapture target`);
  }

  s = log.apply(s, {
    type: 'rapture_control',
    regionId,
    targetPower: target.power as Power,
    targetClass: target.class,
    targetId: target.id,
  });
  return { state: s, log };
}

function runWarFrenzy(
  state: GameState,
  regionId: RegionId,
  log: GameLog,
): { state: GameState; log: GameLog } {
  let s = state;
  const changerOfFateActive = regionCardActive(s, regionId, 'tenzen_changer_of_fate');

  let hits: number;
  let rolls: number[];
  const consumed = consumeCompanionHits(s, 'xarm', 'war_frenzy');
  if (consumed) {
    s = consumed.state;
    hits = consumed.hits;
    rolls = [];
  } else if (shouldPauseForCompanionRoll(s, 'xarm')) {
    return pauseForCompanionRoll(
      s, regionId, 'xarm', 2, 'war_frenzy',
      { type: 'war_frenzy_step' },
      log,
    );
  } else {
    const rng = makeBattleRng(s);
    rolls = rollWithExplosions(2, rng);
    hits = countHits(rolls);
  }
  s = { ...s, actionCount: s.actionCount + 1 };
  log.emit({ type: 'action_applied', actionCount: s.actionCount });
  log.emit({ type: 'battle_roll', regionId, power: 'xarm', dice: rolls, hits, kind: 'war_frenzy' });

  if (hits > 0) {
    const peasantsAvailableWF = s.regions[regionId]!.tokens.filter(t => t === 'peasant').length;
    const enemiesWF = getEnemyFigures(s, regionId, 'xarm', changerOfFateActive);
    const canKillWF = enemiesWF.some((e) => e.defense <= hits);
    // Pause when hits < min(enemy.defense) only if Xarm also has normal-battle
    // attack in this region so partial hits can actually carry over.
    const canAssignPartialWF = enemiesWF.length > 0 && getTotalAttack(s, regionId, 'xarm') > 0;
    if (peasantsAvailableWF > 0 || canKillWF || canAssignPartialWF) {
      return pauseForHitChoice(
        s, regionId, 'xarm', hits, changerOfFateActive,
        { type: 'normal_battle', powerIndex: 0, clearTipped: true },
        log,
        { isWarFrenzy: true },
      );
    }
  }
  return { state: s, log };
}

// ─── Step-based region resolution ────────────────────────────────────────────

function runNormalBattle(
  state: GameState,
  regionId: RegionId,
  startPowerIndex: number,
  log: GameLog,
): { state: GameState; log: GameLog } {
  let s = state;
  const changerOfFateActive = regionCardActive(s, regionId, 'tenzen_changer_of_fate');
  const euphoricHaze = !changerOfFateActive && regionCardActive(s, regionId, 'lasha_ecstasy');
  if (euphoricHaze) {
    return runPostNormal(s, regionId, log);
  }

  const chokepoint = isWorldCardActive(s, 'orcs_invade') && s.regions[regionId]!.tokens.includes('event');
  const activePowers = s.activePowers;
  const normalFigs = followersInRegion(s, regionId);
  const powersPresent = activePowers.filter(p =>
    normalFigs.some(f => (f.controlledBy ?? f.power) === p)
  );

  for (let i = startPowerIndex; i < activePowers.length; i++) {
    const power = activePowers[i]!;
    if (!powersPresent.includes(power)) continue;

    const totalAttack = getTotalAttack(s, regionId, power);
    if (totalAttack === 0) continue;
    const peasantsAvailableBeforeRoll = s.regions[regionId]!.tokens.includes('peasant');
    if (!peasantsAvailableBeforeRoll && getEnemyFigures(s, regionId, power, changerOfFateActive).length === 0) {
      continue;
    }

    const diceCap = chokepoint ? 1 : totalAttack;
    let hits: number;
    let rolls: number[];
    const consumed = consumeCompanionHits(s, power, 'normal');
    if (consumed) {
      s = consumed.state;
      hits = consumed.hits;
      rolls = [];
    } else if (shouldPauseForCompanionRoll(s, power)) {
      return pauseForCompanionRoll(
        s, regionId, power, diceCap, 'normal',
        { type: 'normal_battle', powerIndex: i },
        log,
      );
    } else {
      const rng = makeBattleRng(s);
      rolls = rollWithExplosions(diceCap, rng);
      hits = countHits(rolls);
    }
    s = { ...s, actionCount: s.actionCount + 1 };
    log.emit({ type: 'action_applied', actionCount: s.actionCount });
    log.emit({ type: 'battle_roll', regionId, power, dice: rolls, hits, kind: 'normal' });

    if (hits > 0) {
      const peasantsAvailable = s.regions[regionId]!.tokens.filter(t => t === 'peasant').length;
      const enemies = getEnemyFigures(s, regionId, power, changerOfFateActive);
      const canKill = enemies.some((e) => e.defense <= hits);

      if (peasantsAvailable > 0 || canKill) {
        // Determine what to do after this choice is resolved
        const isLastPower = i === activePowers.length - 1 ||
          !activePowers.slice(i + 1).some(p => {
            const pp = followersInRegion(s, regionId, p).length > 0;
            return pp && getTotalAttack(s, regionId, p) > 0 &&
              (peasantsAvailable > 0 || getEnemyFigures(s, regionId, p, changerOfFateActive).length > 0);
          });
        const nextStep: BattleNextStep = isLastPower
          ? { type: 'post_normal' }
          : { type: 'normal_battle', powerIndex: i + 1 };
        return pauseForHitChoice(s, regionId, power, hits, changerOfFateActive, nextStep, log);
      }
    }
  }

  return runPostNormal(s, regionId, log);
}

function runPostNormal(
  state: GameState,
  regionId: RegionId,
  log: GameLog,
): { state: GameState; log: GameLog } {
  let s = state;
  const changerOfFateActive = regionCardActive(s, regionId, 'tenzen_changer_of_fate');

  // ── Remove tipped figures ─────────────────────────────────────────────────
  const postNormalFigs = followersInRegion(s, regionId);
  const tipped = postNormalFigs.filter(f => f.tipped);

  for (const f of tipped) {
    const r = removeFigureFromBoard(s, regionId, f.id, log);
    s = r.state;
  }

  // ── Undying Fury ─────────────────────────────────────────────────────────
  const euphoricHaze = !changerOfFateActive && regionCardActive(s, regionId, 'lasha_ecstasy');
  if (!changerOfFateActive && regionCardActive(s, regionId, 'xarm_bloody_rebirth') && !euphoricHaze) {
    return runUndyingFury(s, regionId, 0, log);
  }

  return runPostUndying(s, regionId, log);
}

function runUndyingFury(
  state: GameState,
  regionId: RegionId,
  startPowerIndex: number,
  log: GameLog,
): { state: GameState; log: GameLog } {
  let s = state;
  const changerOfFateActive = regionCardActive(s, regionId, 'tenzen_changer_of_fate');
  const chokepoint = isWorldCardActive(s, 'orcs_invade') && s.regions[regionId]!.tokens.includes('event');
  const activePowers = s.activePowers;

  for (let i = startPowerIndex; i < activePowers.length; i++) {
    const power = activePowers[i]!;
    const totalAttack = getTotalAttack(s, regionId, power);
    if (totalAttack === 0) continue;
    const peasantsAvailableBeforeRoll = s.regions[regionId]!.tokens.includes('peasant');
    if (!peasantsAvailableBeforeRoll && getEnemyFigures(s, regionId, power, changerOfFateActive).length === 0) {
      continue;
    }

    const diceCap = chokepoint ? 1 : totalAttack;
    let hits: number;
    let rolls: number[];
    const consumed = consumeCompanionHits(s, power, 'undying_fury');
    if (consumed) {
      s = consumed.state;
      hits = consumed.hits;
      rolls = [];
    } else if (shouldPauseForCompanionRoll(s, power)) {
      return pauseForCompanionRoll(
        s, regionId, power, diceCap, 'undying_fury',
        { type: 'undying_fury', powerIndex: i },
        log,
      );
    } else {
      const rng = makeBattleRng(s);
      rolls = rollWithExplosions(diceCap, rng);
      hits = countHits(rolls);
    }
    s = { ...s, actionCount: s.actionCount + 1 };
    log.emit({ type: 'action_applied', actionCount: s.actionCount });
    log.emit({ type: 'battle_roll', regionId, power, dice: rolls, hits, kind: 'undying_fury' });

    if (hits > 0) {
      const peasantsAvailableUF = s.regions[regionId]!.tokens.filter(t => t === 'peasant').length;
      const enemiesUF = getEnemyFigures(s, regionId, power, changerOfFateActive);
      const canKillUF = enemiesUF.some((e) => e.defense <= hits);
      if (peasantsAvailableUF > 0 || canKillUF) {
        const isLastPower = i === activePowers.length - 1 ||
          !activePowers.slice(i + 1).some(p =>
            getTotalAttack(s, regionId, p) > 0 &&
            (peasantsAvailableUF > 0 || getEnemyFigures(s, regionId, p, changerOfFateActive).length > 0)
          );
        const nextStep: BattleNextStep = isLastPower
          ? { type: 'post_undying' }
          : { type: 'undying_fury', powerIndex: i + 1 };
        return pauseForHitChoice(s, regionId, power, hits, changerOfFateActive, nextStep, log);
      }
    }
  }

  return runPostUndying(s, regionId, log);
}

function runPostUndying(
  state: GameState,
  regionId: RegionId,
  log: GameLog,
): { state: GameState; log: GameLog } {
  let s = state;
  const changerOfFateActive = regionCardActive(s, regionId, 'tenzen_changer_of_fate');

  // Remove newly tipped figures from undying fury round
  const tipped2 = followersInRegion(s, regionId).filter(f => f.tipped);
  for (const f of tipped2) {
    const r = removeFigureFromBoard(s, regionId, f.id, log);
    s = r.state;
  }

  // Reset warFrenzyHits on all surviving figures in this region
  const surviving = followersInRegion(s, regionId).filter(f => f.warFrenzyHits > 0);
  const clearedIds: string[] = surviving.map(f => f.id);
  if (clearedIds.length > 0) {
    s = log.apply(s, { type: 'battle_cleanup', clearedWarFrenzyHits: clearedIds, resetDialCounters: false });
  }

  // ── End-of-battle: Corruption's Harvest ──────────────────────────────────
  const rotCopies = countRegionCard(s, regionId, 'gormen_inevitable_rot');
  if (rotCopies > 0) {
    const gormenCorr = s.regions[regionId]!.corruptionTokens['gormen'] ?? 0;
    const maxKills = gormenCorr * rotCopies;
    if (maxKills > 0) {
      const targets = followersInRegion(s, regionId).filter(f => {
        const ctrl = f.controlledBy ?? f.power;
        return ctrl !== 'gormen' && (f.class === 'cultist' || f.class === 'warrior') && !f.tipped && !f.protected;
      });

      if (targets.length > 0) {
        s = {
          ...s,
          pendingAction: {
            waitingFor: 'gormen',
            actionKind: 'corruption_harvest_choice',
            context: { regionId, maxKills },
          },
        };
        log.emit({ type: 'awaiting_action', power: 'gormen', actionKind: 'corruption_harvest_choice', context: { regionId, maxKills }, description: `${regionId}: ${CARD_BY_ID['gormen_inevitable_rot']!.name} — Gormen may kill up to ${maxKills} enemy figure(s). Waiting for choice.` });
        return { state: s, log };
      }
    }
  }

  return { state: s, log };
}

// ─── Pause for hit choice ─────────────────────────────────────────────────────

function pauseForHitChoice(
  state: GameState,
  regionId: RegionId,
  attacker: Power,
  hitsRemaining: number,
  changerOfFateActive: boolean,
  nextStep: BattleNextStep,
  log: GameLog,
  extraContext: Record<string, unknown> = {},
): { state: GameState; log: GameLog } {
  const peasantsAvailable = state.regions[regionId]!.tokens.filter(t => t === 'peasant').length;
  const context = { regionId, hitsRemaining, changerOfFateActive, peasantsAvailable, ...extraContext };
  const s: GameState = {
    ...state,
    battleState: {
      ...state.battleState!,
      nextStep,
    },
    pendingAction: {
      waitingFor: attacker,
      actionKind: 'battle_hit_assignment',
      context,
    },
  };
  // Emit the full context so clients that rebuild state by replaying events
  // (e.g. during battle animation) see the same pendingAction.context as
  // server-side state. Otherwise the hit-assignment UI loses fields like
  // peasantsAvailable until the player reloads the page.
  log.emit({ type: 'awaiting_action', power: attacker, actionKind: 'battle_hit_assignment', context, description: `${regionId}: ${attacker} must assign ${hitsRemaining} hit(s). Waiting for choice.` });
  return { state: s, log };
}

// ─── Hit assignment helpers ──────────────────────────────────────────────────

/**
 * Effective defense of a figure in a given region against a given attacker.
 * Accounts for the owner's defense upgrade, Rotting Grasp (−1 non-Gormen),
 * Blight Ward (+1 Gormen), War Frenzy partial-hit carry-over, and Changer
 * of Fate cancellation of card effects.
 */
export function effectiveDefense(
  state: GameState,
  regionId: RegionId,
  figure: FollowerInstance,
  attacker: Power,
): number {
  const owner = figure.power as Power;
  const def = FOLLOWERS[owner]![figure.class]!;
  const isUpgraded = state.powers[owner]!.upgradesInPlay.some(u =>
    UPGRADES.find(up => up.id === u)?.upgradeType === figure.class
  );
  let defense = isUpgraded ? def.upgraded.defense : def.base.defense;

  const ctrl = figure.controlledBy ?? figure.power;
  const rottingGraspCopies = countRegionCard(state, regionId, 'gormen_pestilent_touch');
  const blightWardCopies = countRegionCard(state, regionId, 'gormen_rain_of_bile');

  if (blightWardCopies > 0 && ctrl === 'gormen') defense += blightWardCopies;
  if (rottingGraspCopies > 0 && ctrl !== 'gormen') defense = Math.max(1, defense - rottingGraspCopies);
  if (attacker === 'xarm' && figure.warFrenzyHits > 0) defense = Math.max(1, defense - figure.warFrenzyHits);

  return defense;
}

function getEnemyFigures(
  state: GameState,
  regionId: RegionId,
  attacker: Power,
  changerOfFateActive: boolean,
): Array<{ figure: FollowerInstance; defense: number }> {
  const rottingGraspCopies = changerOfFateActive ? 0 : countRegionCard(state, regionId, 'gormen_pestilent_touch');
  const blightWardCopies = changerOfFateActive ? 0 : countRegionCard(state, regionId, 'gormen_rain_of_bile');

  return followersInRegion(state, regionId)
    .filter(f => {
      const ctrl = f.controlledBy ?? f.power;
      return ctrl !== attacker && !f.tipped && !f.protected;
    })
    .map(f => {
      const owner = f.power as Power;
      const ctrl = f.controlledBy ?? f.power;
      const def = FOLLOWERS[owner]![f.class]!;
      const isUpgraded = state.powers[owner]!.upgradesInPlay.some(u =>
        UPGRADES.find(up => up.id === u)?.upgradeType === f.class
      );
      let defense = isUpgraded ? def.upgraded.defense : def.base.defense;

      // Blight Ward: +1 per copy to Gormen-controlled figures' defense
      if (blightWardCopies > 0 && ctrl === 'gormen') defense += blightWardCopies;

      // Rotting Grasp: -1 per copy to non-Gormen-controlled figures' defense (min 1)
      if (rottingGraspCopies > 0 && ctrl !== 'gormen') defense = Math.max(1, defense - rottingGraspCopies);

      // War Frenzy carry-over: partial hits from War Frenzy reduce effective defense for Xarm only
      if (attacker === 'xarm' && f.warFrenzyHits > 0) defense = Math.max(1, defense - f.warFrenzyHits);

      return { figure: f, defense };
    })
    .sort((a, b) => a.defense - b.defense);
}

// ─── Peasant claiming ─────────────────────────────────────────────────────────

function claimPeasant(
  state: GameState,
  regionId: RegionId,
  claimedBy: Power,
  log: GameLog,
): GameState {
  if (!state.regions[regionId]!.tokens.includes('peasant')) return state;
  const total = state.powers[claimedBy]!.claimedPeasants + 1;
  return log.apply(state, { type: 'peasant_claimed', regionId, power: claimedBy, total });
}

// ─── Remove figure from board ─────────────────────────────────────────────────

function removeFigureFromBoard(
  state: GameState,
  regionId: RegionId,
  followerId: string,
  log: GameLog,
): { state: GameState; log: GameLog } {
  let s = state;

  // Detect "The Rapture was killed": release any Lasha-controlled enemies in
  // this region that were enthralled via the Rapture upgrade. Per the upgrade
  // text, control ends "or until The Rapture is killed". Skip enemies still
  // controlled by an active Narcotic Musk card in the same region.
  const removed = (() => {
    for (const power of s.activePowers) {
      const f = s.powers[power]!.followers.find(f => f.id === followerId);
      if (f) return { power, follower: f };
    }
    return null;
  })();
  const lashaHasRaptureUp = s.powers['lasha']?.upgradesInPlay.includes('lasha_rapture_up') ?? false;
  if (removed && removed.power === 'lasha' && removed.follower.class === 'incarnation' && lashaHasRaptureUp) {
    const muskHere = s.regions[regionId]!.chaosCards.some(
      c => c?.cardId === 'lasha_narcotic_musk' && c.playedBy === 'lasha',
    );
    for (const power of s.activePowers) {
      if (power === 'lasha') continue;
      for (const f of s.powers[power]!.followers) {
        if (f.regionId !== regionId) continue;
        if (f.controlledBy !== 'lasha') continue;
        // Release figures enthralled by The Rapture; keep Narcotic Musk-controlled cultists.
        if (f.controlSource === 'musk') continue;
        if (f.controlSource == null && muskHere && f.class === 'cultist') continue;
        s = log.apply(s, { type: 'control_released', followerId: f.id, power: f.power as Power });
      }
    }
  }

  // Find which power owns this figure and mark it in reserve
  for (const power of s.activePowers) {
    const follower = s.powers[power]!.followers.find(f => f.id === followerId);
    if (follower) {
      s = log.apply(s, { type: 'figure_removed', regionId, power, followerId });
      break;
    }
  }

  return { state: s, log };
}

/** Kill a figure immediately (no tipping) — used by Corruption's Harvest. */
function killFollower(
  state: GameState,
  regionId: RegionId,
  followerId: string,
  killedBy: Power,
  log: GameLog,
): { state: GameState; log: GameLog } {
  const figure = followersInRegion(state, regionId).find(f => f.id === followerId);
  if (!figure) return { state, log };
  let s = log.apply(state, { type: 'harvest_kill', regionId, killedBy, targetPower: figure.power as Power, targetClass: figure.class, followerId });
  // figure_removed is emitted for informational purposes; harvest_kill already removed the figure
  log.emit({ type: 'figure_removed', regionId, power: figure.power as Power, followerId });
  return { state: s, log };
}

// ─── Post-all-regions: end-of-battle effects ──────────────────────────────────

function finalizeBattle(
  state: GameState,
  log: GameLog,
): { state: GameState; log: GameLog } {
  // Dark Elf Corsairs end-of-battle: each player removes 1 figure per event-token region
  if (isWorldCardActive(state, 'dark_elf_corsairs')) {
    return pauseForDarkElfCorsairsRemoval(state, darkElfCorsairsRemovals(state), log);
  }

  return finalizeBattleAfterDarkElfCorsairs(state, log);
}

function finalizeBattleAfterDarkElfCorsairs(
  state: GameState,
  log: GameLog,
): { state: GameState; log: GameLog } {
  let s = state;

  // Clear per-round flags: protected (Fate's Aegis).
  // NOTE: Rapture-granted control is NOT released here — per the upgrade text
  // ("until end of round or until The Rapture is killed"), it persists through
  // the corruption phase and is released alongside other end-of-round
  // discards in the End Phase. Rapture death triggers immediate release in
  // `removeFigureFromBoard` instead.
  for (const power of s.activePowers) {
    const p = s.powers[power]!;
    const protectedIds = p.followers.filter(f => f.protected).map(f => f.id);
    if (protectedIds.length > 0) {
      s = log.apply(s, { type: 'protected_cleared', followerIds: protectedIds });
    }
  }

  // Move to corruption phase
  s = {
    ...s,
    phase: 'corruption',
    pendingAction: null,
    battleState: null,
  };

  return { state: s, log };
}

interface DarkElfCorsairsRemoval {
  power: Power;
  regionId: RegionId;
}

function darkElfCorsairsRemovals(state: GameState): DarkElfCorsairsRemoval[] {
  const removals: DarkElfCorsairsRemoval[] = [];
  for (const regionId of REGION_ORDER) {
    if (!state.regions[regionId]!.tokens.includes('event')) continue;
    for (const power of state.activePowers) {
      if (followersInRegion(state, regionId, power).length > 0) {
        removals.push({ power, regionId });
      }
    }
  }
  return removals;
}

function pauseForDarkElfCorsairsRemoval(
  state: GameState,
  removals: DarkElfCorsairsRemoval[],
  log: GameLog,
): { state: GameState; log: GameLog } {
  const [next, ...remaining] = removals;
  if (!next) return finalizeBattleAfterDarkElfCorsairs(state, log);

  const context = {
    cardId: 'dark_elf_corsairs',
    regionId: next.regionId,
    remainingRemovals: remaining,
  };
  const s: GameState = {
    ...state,
    pendingAction: {
      waitingFor: next.power,
      actionKind: 'world_card_effect',
      context,
    },
  };
  log.emit({
    type: 'awaiting_action',
    power: next.power,
    actionKind: 'world_card_effect',
    context,
    description: `${next.power} must remove a figure in ${next.regionId} for Dark Elf Corsairs.`,
  });
  return { state: s, log };
}

export function applyDarkElfCorsairsChoice(
  state: GameState,
  action: WorldCardEffectAction,
): { state: GameState; log: GameLog } {
  const log = new GameLog();
  const ctx = state.pendingAction?.context ?? {};
  if (action.cardId !== 'dark_elf_corsairs' || ctx['cardId'] !== 'dark_elf_corsairs') {
    return { state: { ...state, pendingAction: null }, log };
  }
  if (state.pendingAction?.waitingFor !== action.power) {
    throw new Error(`Dark Elf Corsairs choice from ${action.power} but waiting for ${state.pendingAction?.waitingFor}`);
  }

  const regionId = ctx['regionId'] as RegionId | undefined;
  const followerId = action.choices['followerId'];
  if (!regionId || !state.regions[regionId]) throw new Error('Dark Elf Corsairs requires a valid regionId');
  if (typeof followerId !== 'string') throw new Error('Dark Elf Corsairs requires choices.followerId');

  const figure = followersInRegion(state, regionId, action.power).find(f => f.id === followerId);
  if (!figure) throw new Error(`${action.power} cannot remove ${followerId} from ${regionId}`);

  let s: GameState = { ...state, pendingAction: null };
  s = log.apply(s, {
    type: 'world_card_effect',
    subtype: 'dark_elf_corsairs',
    power: action.power,
    regionId,
    followerClass: figure.class,
    followerId,
  });

  const remaining = ((ctx['remainingRemovals'] as DarkElfCorsairsRemoval[] | undefined) ?? [])
    .filter(removal => followersInRegion(s, removal.regionId, removal.power).length > 0);
  return pauseForDarkElfCorsairsRemoval(s, remaining, log);
}

// ─── Attack value calculation ─────────────────────────────────────────────────

function getTotalAttack(state: GameState, regionId: RegionId, power: Power): number {
  let total = 0;

  for (const f of followersInRegion(state, regionId, power)) {
    const owner = f.power as Power;
    const def = FOLLOWERS[owner]![f.class]!;
    const isUpgraded = state.powers[owner]!.upgradesInPlay.some(u =>
      UPGRADES.find(up => up.id === u)?.upgradeType === f.class
    );
    total += isUpgraded ? def.upgraded.attack : def.base.attack;
  }

  return total;
}

// ─── Card presence helpers ────────────────────────────────────────────────────

/** True if the given chaos card is played in the given region. */
function regionCardActive(state: GameState, regionId: RegionId, cardId: string): boolean {
  return state.regions[regionId]!.chaosCards.some(c => c?.cardId === cardId);
}

// ─── Card draw helper ─────────────────────────────────────────────────────────

function drawCardForPower(state: GameState, power: Power, log: GameLog): GameState {
  const p = state.powers[power]!;
  let { deckIds, discardIds } = p;

  if (deckIds.length === 0 && discardIds.length === 0) return state;

  if (deckIds.length === 0) {
    const rng = makeBattleRng(state);
    deckIds = shuffle([...discardIds], rng);
    discardIds = [];
  }

  const drawn = deckIds[0]!;
  const newDeck = deckIds.slice(1);
  return log.apply(state, { type: 'card_drawn', power, cardId: drawn, source: CARD_BY_ID['xarm_ritual_death']!.name, deckIds: newDeck, discardIds });
}

// ─── RNG ─────────────────────────────────────────────────────────────────────

function makeBattleRng(state: GameState) {
  return makeRng(state.rngSeed ^ (state.actionCount * 2654435761));
}

// ─── Utility ─────────────────────────────────────────────────────────────────

function classRank(cls: 'cultist' | 'warrior' | 'incarnation'): number {
  return cls === 'cultist' ? 0 : cls === 'warrior' ? 1 : 2;
}
