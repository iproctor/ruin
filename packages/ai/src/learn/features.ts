import type { GameState, Power, RegionId, FollowerClass, TokenType, FollowerInstance } from '@ruin/engine';
import { CHAOS_CARDS, WORLD_CARDS, UPGRADES, UPGRADE_BY_ID, FOLLOWERS, getRegionResistance, getRegionDomination, isWorldCardActive } from '@ruin/engine';

/**
 * Feature extractor — v2 (~450 features).
 *
 * Layout:
 *   [0]                         global (round, world_slot_flags, ruination)
 *   [...]                       per-power stats (4 × PER_POWER)
 *   [...]                       per-region stats (9 × PER_REGION)
 *   [...]                       one-hot for world track cards
 *
 * Changes vs v1:
 *   - Per-power: adds deck/discard sizes, figure class breakdown, upgrade one-hot
 *   - Per-region: adds chaos card slots (one-hot by cardId + playedBy),
 *     token counts (peasant, noble, event, hero, chaos_stone, ratmen),
 *     figure class breakdown per power
 *   - Global: adds ruination card count, world track presence
 *
 * This still doesn't cover everything (no hidden info, no battle state), but
 * it captures the board-level signals a linear/MLP model needs to discriminate
 * mid-game positions.
 */

// ── Canonical orderings ──────────────────────────────────────────────────────

export const POWERS: Power[] = ['xarm', 'gormen', 'tenzen', 'lasha'];

export const REGION_ORDER: RegionId[] = [
  'norrsund',
  'talvimaa',
  'volensk',
  'mittelreich',
  'normagne',
  'almerida',
  'toscavar',
  'pelascos',
  'the_barrens',
];

export const FOLLOWER_CLASSES: FollowerClass[] = ['cultist', 'warrior', 'incarnation'];
export const TOKEN_TYPES: TokenType[] = ['peasant', 'noble', 'event', 'hero', 'ratmen', 'chaos_stone'];

// Sorted card ids for stable indexing
const CHAOS_CARD_IDS = CHAOS_CARDS.map(c => c.id).sort();
const UPGRADE_IDS = UPGRADES.map(u => u.id).sort();

// World card slot list is *legacy-stable*: it contains the IDs that existed
// when the model was first trained. Removing a card would shift every later
// slot index and silently invalidate every trained model. Instead we keep
// removed cards as ghost slots (always zero) and alias renames to their
// previous id so the feature positions are preserved. This is the world-card
// equivalent of the "features are append-only" invariant.
const LEGACY_DELETED_WORLD_CARD_IDS = [
  'heroes_of_order',
  'peasant_prosperity',
  'purchased_title',
  'ratmen_incursion',    // replaced by ratmens_price — aliased below
];
const WORLD_CARD_ALIAS: Record<string, string> = {
  ratmens_price: 'ratmen_incursion',
};
const WORLD_CARD_IDS = [
  ...WORLD_CARDS.map(w => w.id).filter(id => !(id in WORLD_CARD_ALIAS)),
  ...LEGACY_DELETED_WORLD_CARD_IDS,
].sort();

const CHAOS_CARD_INDEX = new Map(CHAOS_CARD_IDS.map((id, i) => [id, i]));
const UPGRADE_INDEX = new Map(UPGRADE_IDS.map((id, i) => [id, i]));
const WORLD_CARD_INDEX = new Map(WORLD_CARD_IDS.map((id, i) => [id, i]));

function worldCardSlot(cardId: string | null): number | undefined {
  if (cardId === null) return undefined;
  const legacy = WORLD_CARD_ALIAS[cardId] ?? cardId;
  return WORLD_CARD_INDEX.get(legacy);
}

// Quick lookup: is a chaos card a magic-symbol card?
const MAGIC_SYMBOL_CARDS = new Set(CHAOS_CARDS.filter(c => c.hasMagicSymbol).map(c => c.id));

// Persistent chaos cards whose region-level effect changes the game enough to
// be worth a dedicated binary feature. Order is fixed (sorted) so the column
// indices are stable across builds.
export const PERSISTENT_EFFECT_IDS: string[] = [
  'gormen_deaths_perfume',
  'gormen_pestilent_aura',
  'lasha_ecstasy',
  'lasha_hollow_pact',
  'tenzen_changer_of_fate',
  'tenzen_persistence_matrix',
  'tenzen_stasis_web',
  'xarm_bloody_rebirth',
  'xarm_carnage_trap',
  'xarm_ritual_death',
  'xarm_the_red_throne',
  'xarm_war_cry',
];

const DIAL_MAX: Record<Power, number> = {
  xarm: 9, gormen: 10, tenzen: 8, lasha: 7,
};

// ── Dim calculations ─────────────────────────────────────────────────────────

const GLOBAL_DIMS = 4;
// round/10, ruination_cards_used/5, world_slot1_filled, world_slot2_filled

// Per-power: basic stats + upgrade one-hot
const PER_POWER_BASIC = 20; // 14 base + 3 affordable summons + 3 PP threshold flags
// vp, dialPos, optimisticDac, ppFrac, basePP, hand, deck, discard,
// figuresOnBoard, figuresReserve, cultistCount, warriorCount, incarnationCount, passedSummoning

const UPGRADE_COUNT = UPGRADE_IDS.length;
const PER_POWER = PER_POWER_BASIC + UPGRADE_COUNT;

// Per-region: region-level + per-power breakdown + card slots + token counts + magic symbols + persistent effects
const REGION_BASIC = 5;
// resistance, conquestValue, populous, ruined, ruinationCardIndex
const PER_REGION_PER_POWER = 5;
// corruption, totalFigures, cultistCount, warriorCount, incarnationCount
const CARD_SLOT_DIMS = 2 * (1 + POWERS.length); // 2 slots × (filled + playedBy_onehot)
const TOKEN_DIMS = TOKEN_TYPES.length;
const MAGIC_SYMBOL_DIMS = 1; // single per-region count of magic-symbol cards
const PERSISTENT_EFFECT_DIMS = PERSISTENT_EFFECT_IDS.length; // 12 binary flags per region
const PER_REGION =
  REGION_BASIC +
  POWERS.length * PER_REGION_PER_POWER +
  CARD_SLOT_DIMS +
  TOKEN_DIMS +
  MAGIC_SYMBOL_DIMS +
  PERSISTENT_EFFECT_DIMS;

// World track one-hot (both slots concatenated)
const WORLD_TRACK_DIMS = 2 * WORLD_CARD_IDS.length;

// Viewpoint-power's hand contents (multi-hot over chaos cards). Other powers'
// hands are NOT encoded — that would leak hidden information across viewpoints.
// This block sits at the END of the vector so the v2→v3 upgrade is a simple
// right-pad (no mid-vector insertion).
const VIEWPOINT_HAND_DIMS = CHAOS_CARD_IDS.length;

// Fate Shield protected-figure counts per region.
//   - 3 features per region: protected cultist / warrior / incarnation count
//   - 1 feature per region: protected figures currently controlled by lasha
//     (because Narcotic Musk can transfer a protected tenzen cultist to lasha)
// Sits at the end of the vector for clean append-style upgrades.
const PROTECTED_PER_CLASS_DIMS = 3 * REGION_ORDER.length;
const PROTECTED_LASHA_DIMS = REGION_ORDER.length;

// Potential corruption tokens each power would place per region this round.
// Accounts for War Cry (blocks all), Shimmer (-1 per opponent), Changer of Fate
// (cancels both), Lasha Ravers upgrade (warriors count), and controlledBy.
const POTENTIAL_CORRUPTION_DIMS = POWERS.length * REGION_ORDER.length;

// Per-region binary: would this region ruin if corruption is placed now?
const EXPECTED_RUIN_DIMS = REGION_ORDER.length;

// Per-region domination leader one-hot (4 powers + 1 "tied / no leader").
// Captures the output of getRegionDomination's leader field. The handmade
// evaluator uses this directly to decide who earns domination VP per region;
// the model can't easily derive it from features alone because calcDomination
// depends on chaos-card cost sums (not encoded) plus persistent effects
// (only partially encoded). Exposing the answer closes the gap.
const DOMINATION_LEADER_DIMS = (POWERS.length + 1) * REGION_ORDER.length;

// Cumulative non-pass summoning actions per power this game. Tempo signal:
// captures Siphon Power and other zero-cost stalls that don't show up in
// state-of-board features but represent investment. Outcome correlation:
// powers that take more summoning actions usually have more board presence,
// which typically correlates with VP/dial progress. /20 normalisation
// (typical max ~6-12 actions per power per game).
const SUMMONING_TURNS_DIMS = POWERS.length;

// Optimistic double-tick: 1 for the unique power projected to hold the most
// dial counters at end-phase advance time, 0 otherwise. Captures the
// advanceThreatDials rule that the strict-most-counters holder gets an extra
// advance. All-zero if there's a tie or no power has projected any counters.
const DOUBLE_TICK_DIMS = POWERS.length;

// Expected DAC (one per power) and expected double-tick (one-hot over powers)
// variants of the above using 0.6-hits-per-die battle attrition to estimate
// how many cultists actually survive to place corruption / whether xarm has
// enough hits to kill ≥1 enemy. See expectedDac() for the full formula.
const EXPECTED_DAC_DIMS = POWERS.length;
const EXPECTED_DOUBLE_TICK_DIMS = POWERS.length;

// Acting power one-hot (whose turn it is: state.pendingAction?.waitingFor).
// Appended at the end so legacy 866-dim models keep loading via zero-pad.
// Without this, a power's value model evaluated from its own viewpoint on all
// 4 players' turns cannot distinguish its own turn from an opponent's turn.
const ACTING_POWER_DIMS = POWERS.length;

// Offset and width of the viewpoint hand block within the full feature vector.
// The hand encoding is the only viewpoint-dependent slice; everything before
// and after this range is identical across viewpoints. Used by
// extractFeaturesAllPowers to clone one base vector and re-encode just the
// hand for each of the 4 viewpoints, and by train_mlp.py to swap in the target
// power's true hand on every row.
export const HAND_BLOCK_OFFSET =
  GLOBAL_DIMS +
  POWERS.length * PER_POWER +
  REGION_ORDER.length * PER_REGION +
  WORLD_TRACK_DIMS;
export const HAND_BLOCK_DIM = VIEWPOINT_HAND_DIMS;

export const FEATURE_DIM =
  GLOBAL_DIMS +
  POWERS.length * PER_POWER +
  REGION_ORDER.length * PER_REGION +
  WORLD_TRACK_DIMS +
  VIEWPOINT_HAND_DIMS +
  PROTECTED_PER_CLASS_DIMS +
  PROTECTED_LASHA_DIMS +
  POTENTIAL_CORRUPTION_DIMS +
  EXPECTED_RUIN_DIMS +
  DOMINATION_LEADER_DIMS +
  SUMMONING_TURNS_DIMS +
  DOUBLE_TICK_DIMS +
  EXPECTED_DAC_DIMS +
  EXPECTED_DOUBLE_TICK_DIMS +
  ACTING_POWER_DIMS;

export const ACTING_POWER_OFFSET = FEATURE_DIM - ACTING_POWER_DIMS;

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Optimistic estimate of total dial counters `power` will hold at end-phase
 * advance time. Sum of:
 *   1. counters already earned this round (e.g. Plaguefather summon during
 *      summoning, xarm battle DAC) — read straight from `dialCounters`,
 *   2. counters predicted to be earned in still-pending phases under
 *      optimistic outcomes (xarm kills, others' cultists survive).
 * Per-region follower lists are passed in so callers can share one scan of
 * state.powers[*].followers across all 4 powers.
 */
function optimisticDac(
  state: GameState,
  power: Power,
  regionFigs: Record<string, FollowerInstance[]>,
): number {
  let count = state.powers[power]?.dialCounters ?? 0;
  // Once in end/completed phase, all DACs for this round are already tallied.
  if (state.phase === 'end' || state.phase === 'completed') return count;
  // Xarm earns DACs only during battle; once in corruption phase battle is over.
  if (power === 'xarm' && state.phase === 'corruption') return count;

  const xarmHasHeartseekers = state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false;
  const lashaRavers = state.powers['lasha']?.upgradesInPlay.includes('lasha_ravers_up') ?? false;
  const diplomacyActive = isWorldCardActive(state, 'mittelreich_diplomacy');
  const battleIdx = state.phase === 'battle' && state.battleState ? state.battleState.currentRegionIndex : -1;
  const alreadyDac = state.powers[power]?.dacRegionsThisPhase ?? [];

  for (let ri = 0; ri < REGION_ORDER.length; ri++) {
    const r = REGION_ORDER[ri]!;
    const region = state.regions[r];
    if (!region) continue;
    const changer = region.chaosCards.some(c => c?.cardId === 'tenzen_changer_of_fate');

    if (power === 'xarm') {
      // Battle DOES happen in ruined regions, so do not skip ruined regions for Xarm.
      if (battleIdx > ri) continue;
      if (state.phase === 'battle' && alreadyDac.includes(r)) continue;
      if (diplomacyActive && region.tokens.includes('event')) continue;
      // Xarm: has attack dice AND killable (unprotected) enemies → assume a kill
      const ecstasy = !changer && region.chaosCards.some(c => c?.cardId === 'lasha_ecstasy');
      if (ecstasy) continue;
      const hasWarFrenzy = !changer && region.chaosCards.some(c => c?.cardId === 'xarm_war_frenzy');
      let attack = 0;
      const figs = regionFigs[r]!;
      for (const f of figs) {
        if (f.tipped || (f.controlledBy ?? f.power) !== 'xarm') continue;
        if (f.class === 'warrior' || f.class === 'incarnation') attack++;
        else if (f.class === 'cultist' && xarmHasHeartseekers) attack++;
      }
      if (hasWarFrenzy) attack += 2;
      if (attack > 0 && figs.some(f => !f.tipped && !f.protected && (f.controlledBy ?? f.power) !== 'xarm')) count++;
    } else {
      if (region.ruinationCardIndex !== null) continue;
      if (state.phase === 'corruption' && alreadyDac.includes(r)) continue;
      // Gormen/Tenzen/Lasha: ≥2 corruption tokens placed (assume cultists survive)
      const warCry = region.chaosCards.some(c => c?.cardId === 'xarm_war_cry');
      if (warCry && !changer) continue;

      const rFigs = regionFigs[r]!;
      const cultists = rFigs.filter(f => !f.tipped && (f.controlledBy ?? f.power) === power && f.class === 'cultist').length;
      let warriors = 0;
      if (power === 'lasha' && lashaRavers) {
        warriors = rFigs.filter(f => !f.tipped && (f.controlledBy ?? f.power) === 'lasha' && f.class === 'warrior' && f.power === 'lasha').length;
      }
      const shimmer = !changer && region.chaosCards.some(c => c?.cardId === 'tenzen_shimmer');
      const reduction = (shimmer && power !== 'tenzen') ? 1 : 0;
      const tokens = Math.max(0, cultists + warriors - reduction);
      if (tokens < 2) continue;

      if (power === 'gormen' && region.populous) count++;
      else if (power === 'tenzen') {
        const ms = region.chaosCards.filter(c => c !== null && MAGIC_SYMBOL_CARDS.has(c.cardId)).length;
        const cs = region.tokens.filter(t => t === 'chaos_stone').length;
        const fatespinner = (state.powers['tenzen']?.upgradesInPlay.includes('tenzen_fatespinner_up') ?? false) &&
          rFigs.some(f => f.class === 'incarnation' && f.power === 'tenzen' && !f.tipped) ? 2 : 0;
        if (ms + cs + fatespinner >= 2) count++;
      } else if (power === 'lasha' && region.tokens.some(t => t === 'noble' || t === 'hero')) count++;
    }
  }
  return count;
}

/**
 * Realistic estimate of total dial counters `power` will hold at advance time,
 * using a 0.6-hit-per-die expectation to model battle attrition. 0.6 =
 * expected hits per exploding d6 (3/6 hit on 4+, with explosions on 6).
 *
 * Battle-dice modifiers accounted for:
 *   - Ecstasy (lasha_ecstasy): zero battle dice in region.
 *   - The Chokepoint (world card) + Event token: each attacker capped at 1 die.
 *   - War Frenzy (xarm_war_frenzy): adds 2 dice to xarm (not chokepoint-capped).
 *   - Pestilent Touch (gormen_pestilent_touch): non-gormen defense −1 (min 1).
 *   - Rain of Bile (gormen_rain_of_bile): gormen defense +1.
 *   - Changer of Fate: cancels region card text (including those above).
 *   - Fate Shield (`f.protected`): protected figures cannot be killed —
 *     for xarm, protected enemies are excluded from kill targets;
 *     for others, protected own cultists always survive (absorb no hits).
 *
 * For xarm: counts a region if expected hits ≥ min enemy effective defense
 * (likely ≥1 kill).
 *
 * For gormen/tenzen/lasha: opponent expected kills only land on
 * *unprotected* own corruption-laying figures; the survivor count then
 * needs to clear shimmer reduction and the power-specific DAC condition.
 *
 * Always includes `dialCounters` already earned this round (Plaguefather,
 * xarm battle DAC, etc.) just like optimisticDac.
 */
function expectedDac(
  state: GameState,
  power: Power,
  regionFigs: Record<string, FollowerInstance[]>,
): number {
  const HIT_RATE = 0.6;
  let count = state.powers[power]?.dialCounters ?? 0;
  if (state.phase === 'end' || state.phase === 'completed') return count;
  if (power === 'xarm' && state.phase === 'corruption') return count;

  const xarmHasHeartseekers = state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false;
  const lashaRavers = state.powers['lasha']?.upgradesInPlay.includes('lasha_ravers_up') ?? false;
  const chokepointActive = isWorldCardActive(state, 'the_chokepoint');
  const diplomacyActive = isWorldCardActive(state, 'mittelreich_diplomacy');
  const battleIdx = state.phase === 'battle' && state.battleState ? state.battleState.currentRegionIndex : -1;
  const alreadyDac = state.powers[power]?.dacRegionsThisPhase ?? [];

  for (let ri = 0; ri < REGION_ORDER.length; ri++) {
    const r = REGION_ORDER[ri]!;
    const region = state.regions[r];
    if (!region) continue;
    const changer = region.chaosCards.some(c => c?.cardId === 'tenzen_changer_of_fate');
    const ecstasy = !changer && region.chaosCards.some(c => c?.cardId === 'lasha_ecstasy');
    const noBattle = ecstasy || (diplomacyActive && region.tokens.includes('event'));
    const figs = regionFigs[r]!;
    const chokepoint = chokepointActive && region.tokens.includes('event');
    const pestilentTouch = !changer && region.chaosCards.some(c => c?.cardId === 'gormen_pestilent_touch');
    const rainOfBile = !changer && region.chaosCards.some(c => c?.cardId === 'gormen_rain_of_bile');
    const hasWarFrenzy = !changer && region.chaosCards.some(c => c?.cardId === 'xarm_war_frenzy');
    const hasBloodyRebirth = !changer && region.chaosCards.some(c => c?.cardId === 'xarm_bloody_rebirth');

    if (power === 'xarm') {
      // Battle DOES happen in ruined regions, so do not skip ruined regions for Xarm.
      if (battleIdx > ri) continue;
      if (state.phase === 'battle' && alreadyDac.includes(r)) continue;
      if (noBattle) continue;
      let xarmDice = 0;
      let minEnemyDef = Infinity;
      for (const f of figs) {
        if (f.tipped) continue;
        const controller = f.controlledBy ?? f.power;
        if (controller === 'xarm') {
          const owner = f.power as Power;
          const fdef = FOLLOWERS[owner]![f.class]!;
          if (f.class === 'cultist') {
            if (owner === 'xarm' && xarmHasHeartseekers) xarmDice += fdef.upgraded.attack;
          } else {
            const isUpgraded = state.powers[owner]!.upgradesInPlay.some(u =>
              UPGRADE_BY_ID[u]?.upgradeType === f.class
            );
            xarmDice += isUpgraded ? fdef.upgraded.attack : fdef.base.attack;
          }
        } else if (!f.protected) {
          const owner = f.power as Power;
          const fdef = FOLLOWERS[owner]![f.class]!;
          const isUpgraded = state.powers[owner]!.upgradesInPlay.some(u =>
            UPGRADE_BY_ID[u]?.upgradeType === f.class
          );
          let d = isUpgraded ? fdef.upgraded.defense : fdef.base.defense;
          if (rainOfBile && controller === 'gormen') d += 1;
          if (pestilentTouch && controller !== 'gormen') d = Math.max(1, d - 1);
          if (f.warFrenzyHits > 0) d = Math.max(1, d - f.warFrenzyHits);
          if (d < minEnemyDef) minEnemyDef = d;
        }
      }
      // Chokepoint caps the normal-battle die count at 1 per power.
      if (chokepoint) xarmDice = Math.min(xarmDice, 1);
      // Bloody Rebirth grants a second normal battle round.
      if (hasBloodyRebirth) xarmDice *= 2;
      // War Frenzy adds 2 dice on top — not gated by chokepoint per engine.
      if (hasWarFrenzy) xarmDice += 2;
      if (xarmDice === 0 || minEnemyDef === Infinity) continue;
      if (xarmDice * HIT_RATE >= minEnemyDef) count++;
    } else {
      if (region.ruinationCardIndex !== null) continue;
      if (state.phase === 'corruption' && alreadyDac.includes(r)) continue;
      const warCry = !changer && region.chaosCards.some(c => c?.cardId === 'xarm_war_cry');
      if (warCry) continue;

      let myCorruptionFigs = 0;
      const unprotectedDefs: number[] = [];
      // Per-opponent dice are capped at 1 each under Chokepoint, so accumulate
      // per-opp totals and apply Math.min(opp, 1) before summing.
      const oppDicePerPower: Record<Power, number> = { xarm: 0, gormen: 0, tenzen: 0, lasha: 0 };
      const battleAlreadyDoneHere = state.phase === 'corruption' || (battleIdx > ri);
      for (const f of figs) {
        if (f.tipped) continue;
        const controller = f.controlledBy ?? f.power;
        if (controller === power) {
          const isCorruptionLayer = f.class === 'cultist' ||
            (power === 'lasha' && lashaRavers && f.class === 'warrior' && f.power === 'lasha');
          if (isCorruptionLayer) {
            myCorruptionFigs++;
            if (!f.protected) {
              const owner = f.power as Power;
              const fdef = FOLLOWERS[owner]![f.class]!;
              const isUpgraded = state.powers[owner]!.upgradesInPlay.some(u =>
                UPGRADE_BY_ID[u]?.upgradeType === f.class
              );
              let d = isUpgraded ? fdef.upgraded.defense : fdef.base.defense;
              if (rainOfBile && controller === 'gormen') d += 1;
              if (pestilentTouch && controller !== 'gormen') d = Math.max(1, d - 1);
              unprotectedDefs.push(d);
            }
          }
        } else if (!noBattle && !battleAlreadyDoneHere) {
          const owner = f.power as Power;
          const fdef = FOLLOWERS[owner]![f.class]!;
          const isUpgraded = state.powers[owner]!.upgradesInPlay.some(u =>
            UPGRADE_BY_ID[u]?.upgradeType === f.class
          );
          oppDicePerPower[controller as Power] += isUpgraded ? fdef.upgraded.attack : fdef.base.attack;
        }
      }
      if (myCorruptionFigs === 0) continue;

      let oppDice = 0;
      if (!noBattle && !battleAlreadyDoneHere) {
        for (const opp of POWERS) {
          if (opp === power) continue;
          const d = oppDicePerPower[opp];
          oppDice += chokepoint ? Math.min(d, 1) : d;
        }
        if (hasBloodyRebirth) oppDice *= 2;
        if (hasWarFrenzy) oppDice += 2;
      }

      // Spend expected opponent hits against unprotected figures' actual effective
      // defense (cheapest first) rather than assuming every cultist has def = 1.
      unprotectedDefs.sort((a, b) => a - b);
      let remHits = oppDice * HIT_RATE;
      let killsLanding = 0;
      for (const d of unprotectedDefs) {
        if (remHits <= 0) break;
        if (remHits >= d) {
          killsLanding += 1;
          remHits -= d;
        } else {
          killsLanding += remHits / d;
          remHits = 0;
        }
      }
      const survivors = myCorruptionFigs - killsLanding;

      const shimmer = !changer && region.chaosCards.some(c => c?.cardId === 'tenzen_shimmer');
      const reduction = (shimmer && power !== 'tenzen') ? 1 : 0;
      const tokens = Math.max(0, survivors - reduction);
      if (tokens < 2) continue;

      if (power === 'gormen' && region.populous) count++;
      else if (power === 'tenzen') {
        const ms = region.chaosCards.filter(c => c !== null && MAGIC_SYMBOL_CARDS.has(c.cardId)).length;
        const cs = region.tokens.filter(t => t === 'chaos_stone').length;
        const fatespinner = (state.powers['tenzen']?.upgradesInPlay.includes('tenzen_fatespinner_up') ?? false) &&
          figs.some(f => f.class === 'incarnation' && f.power === 'tenzen' && !f.tipped) ? 2 : 0;
        if (ms + cs + fatespinner >= 2) count++;
      } else if (power === 'lasha' && region.tokens.some(t => t === 'noble' || t === 'hero')) count++;
    }
  }
  return count;
}

/**
 * Build a per-region follower list in one pass over state.powers[*].followers.
 * Same ordering as the engine's followersInRegion (active-powers iteration
 * order). Used to share the scan across the many follower-by-region lookups
 * inside extractFeatures (per-region per-power, fate shield, lasha protected,
 * potential corruption, expected ruin, optimisticDac).
 */
function buildRegionFollowers(state: GameState): Record<string, FollowerInstance[]> {
  const out: Record<string, FollowerInstance[]> = Object.create(null);
  for (const r of REGION_ORDER) out[r] = [];
  for (const p of state.activePowers) {
    const followers = state.powers[p]?.followers;
    if (!followers) continue;
    for (const f of followers) {
      const rid = f.regionId;
      if (rid !== null && out[rid] !== undefined) out[rid]!.push(f);
    }
  }
  return out;
}

// ── Extractor ────────────────────────────────────────────────────────────────

export function extractFeatures(state: GameState, viewpoint: Power): Float32Array {
  const out = new Float32Array(FEATURE_DIM);
  let i = 0;

  // Single scan of state.powers[*].followers, bucketed by region. Shared
  // across the per-region/per-power loops, fate-shield/lasha-protected loops,
  // potential-corruption + expected-ruin loops, and optimisticDac. Replaces
  // ~140 individual followersInRegion calls.
  const regionFigs = buildRegionFollowers(state);

  // Pre-compute optimisticDac per power once. Reused below for the per-power
  // column (PER_POWER block) and for the end-of-vector double-tick block,
  // which needs all four values to identify the strict-max holder.
  const dacByPower: Record<Power, number> = { xarm: 0, gormen: 0, tenzen: 0, lasha: 0 };
  for (const p of POWERS) {
    if (state.powers[p]) dacByPower[p] = optimisticDac(state, p, regionFigs);
  }

  // ── Global ──────────────────────────────────────────────────────────────
  out[i++] = state.round / 10;
  out[i++] = state.ruinationCardsUsed / 5;
  out[i++] = state.worldTrack.slot1 !== null ? 1 : 0;
  out[i++] = state.worldTrack.slot2 !== null ? 1 : 0;

  // ── Per power ───────────────────────────────────────────────────────────
  for (const p of POWERS) {
    const ps = state.powers[p];
    if (!ps) { i += PER_POWER; continue; }

    out[i++] = ps.victoryPoints / 60;
    out[i++] = ps.dialPosition / DIAL_MAX[p];
    // Optimistic expected DAC: dialCounters already earned this round plus
    // regions where this power would still earn a dial counter under
    // optimistic outcomes (xarm kills, others' cultists survive).
    out[i++] = Math.min(dacByPower[p] / 3, 1);
    // PP as fraction of base (1.0 = full budget, 0 = spent). A +1 PP change
    // on a base-6 power is a 0.17 shift — much more visible than the old /10.
    out[i++] = ps.basePowerPoints > 0 ? ps.powerPoints / ps.basePowerPoints : 0;
    out[i++] = ps.basePowerPoints / 10;
    out[i++] = Math.min(ps.hand.length / 8, 1);
    out[i++] = Math.min(ps.deckIds.length / 20, 1);
    out[i++] = Math.min(ps.discardIds.length / 20, 1);

    // Tipped figures are dead but not yet cleared from the board (cleanup
    // happens at end of battle round). Don't count them — they don't
    // contribute to combat or domination.
    const onBoard = ps.followers.filter(f => f.regionId !== null && !f.tipped);
    const inReserve = ps.followers.length - onBoard.length;
    out[i++] = onBoard.length / 12;
    out[i++] = inReserve / 12;

    let cultist = 0, warrior = 0, incarnation = 0;
    for (const f of onBoard) {
      if (f.class === 'cultist') cultist++;
      else if (f.class === 'warrior') warrior++;
      else if (f.class === 'incarnation') incarnation++;
    }
    out[i++] = cultist / 8;
    out[i++] = warrior / 6;
    out[i++] = incarnation / 2;
    out[i++] = ps.passedSummoning ? 1 : 0;

    // Affordable summons: how many figures this power could still place.
    // This is the strategic threat number — "xarm can still drop 2 warriors."
    const reserveCultists = ps.followers.filter(f => f.class === 'cultist' && f.regionId === null).length;
    const reserveWarriors = ps.followers.filter(f => f.class === 'warrior' && f.regionId === null).length;
    const reserveIncarnation = ps.followers.filter(f => f.class === 'incarnation' && f.regionId === null).length;
    const cultistCost = FOLLOWERS[p]!.cultist.base.cost;
    const warriorCost = FOLLOWERS[p]!.warrior.base.cost;
    const incarnationCost = FOLLOWERS[p]!.incarnation.base.cost;
    out[i++] = Math.min(ps.powerPoints / cultistCost, reserveCultists) / 8;   // affordable cultists
    out[i++] = Math.min(Math.floor(ps.powerPoints / warriorCost), reserveWarriors) / 6; // affordable warriors
    out[i++] = (ps.powerPoints >= incarnationCost && reserveIncarnation > 0) ? 1 : 0;   // can afford incarnation

    // PP threshold flags: can this power afford 1/2/3-cost actions?
    // Human-readable: "xarm has 4 PP so can play a 3-cost card or summon an incarnation."
    out[i++] = ps.powerPoints >= 1 ? 1 : 0;
    out[i++] = ps.powerPoints >= 2 ? 1 : 0;
    out[i++] = ps.powerPoints >= 3 ? 1 : 0;

    // Upgrade one-hot
    const upStart = i;
    for (let u = 0; u < UPGRADE_COUNT; u++) out[upStart + u] = 0;
    for (const upId of ps.upgradesInPlay) {
      const idx = UPGRADE_INDEX.get(upId);
      if (idx !== undefined) out[upStart + idx] = 1;
    }
    i += UPGRADE_COUNT;
  }

  // ── Per region ──────────────────────────────────────────────────────────
  for (const r of REGION_ORDER) {
    const region = state.regions[r];
    if (!region) { i += PER_REGION; continue; }

    // Use the LIVE resistance and LIVE conquestValue (baseValue + noble count),
    // not the stale static fields.
    out[i++] = Math.min(getRegionResistance(state, r) / 10, 1);
    const liveConquestValue = region.baseValue + region.tokens.filter(t => t === 'noble').length;
    out[i++] = Math.min(liveConquestValue / 8, 1);
    out[i++] = region.populous ? 1 : 0;
    out[i++] = region.ruinationCardIndex !== null ? 1 : 0;
    out[i++] = region.ruinationCardIndex !== null ? region.ruinationCardIndex / 5 : 0;

    // Per-power breakdown
    for (const p of POWERS) {
      out[i++] = Math.min((region.corruptionTokens[p] ?? 0) / 12, 1);
      // Skip tipped (dead-but-not-cleared) figures — they no longer contribute
      // to combat or domination this round.
      const figs = regionFigs[r]!.filter(
        f => !f.tipped && (f.controlledBy ?? f.power) === p,
      );
      out[i++] = Math.min(figs.length / 6, 1);
      let c = 0, w = 0, inc = 0;
      for (const f of figs) {
        if (f.class === 'cultist') c++;
        else if (f.class === 'warrior') w++;
        else if (f.class === 'incarnation') inc++;
      }
      out[i++] = c / 4;
      out[i++] = w / 3;
      out[i++] = inc / 2;
    }

    // Magic-symbol cards in this region (any power) — fuels tenzen's engine.
    // Max 2 since each region has 2 chaos card slots.
    let magicSymbols = 0;
    for (const card of region.chaosCards) {
      if (card && MAGIC_SYMBOL_CARDS.has(card.cardId)) magicSymbols++;
    }
    out[i++] = magicSymbols / 2;

    // Persistent strategically-significant effect flags. Each is 1 if any
    // chaos card in this region matches the cardId, else 0. Order is fixed
    // by PERSISTENT_EFFECT_IDS.
    // Changer of Fate cancels all other card text in the region,
    // so zero out everything except the changer flag itself when it's present.
    const changerActive = region.chaosCards.some(c => c?.cardId === 'tenzen_changer_of_fate');
    for (const effectId of PERSISTENT_EFFECT_IDS) {
      let active = 0;
      if (!changerActive || effectId === 'tenzen_changer_of_fate') {
        for (const card of region.chaosCards) {
          if (card && card.cardId === effectId) { active = 1; break; }
        }
      }
      out[i++] = active;
    }

    // Chaos card slots: filled flag + playedBy one-hot
    for (let slot = 0; slot < 2; slot++) {
      const card = region.chaosCards[slot] ?? null;
      out[i++] = card !== null ? 1 : 0;
      for (const p of POWERS) {
        out[i++] = card?.playedBy === p ? 1 : 0;
      }
    }

    // Token counts. Chaos stones get a +2 bump if Tenzen has the Fatespinner
    // upgrade and Fatespinner is in this region — per the upgrade rules text
    // ("counts as two Chaos Stone tokens for ruination and dial advancement
    // purposes"). This way the model sees the *effective* chaos stone count
    // directly instead of having to learn the conjunction.
    for (const t of TOKEN_TYPES) {
      let count = region.tokens.filter(x => x === t).length;
      if (t === 'chaos_stone' &&
          (state.powers['tenzen']?.upgradesInPlay.includes('tenzen_fatespinner_up') ?? false) &&
          regionFigs[r]!.some(f => f.class === 'incarnation' && f.power === 'tenzen' && !f.tipped)) {
        count += 2;
      }
      out[i++] = Math.min(count / 3, 1);
    }
  }

  // ── World track (one-hot per slot) ──────────────────────────────────────
  const slot1Start = i;
  for (let k = 0; k < WORLD_CARD_IDS.length; k++) out[slot1Start + k] = 0;
  {
    const idx = worldCardSlot(state.worldTrack.slot1);
    if (idx !== undefined) out[slot1Start + idx] = 1;
  }
  i += WORLD_CARD_IDS.length;

  const slot2Start = i;
  for (let k = 0; k < WORLD_CARD_IDS.length; k++) out[slot2Start + k] = 0;
  {
    const idx = worldCardSlot(state.worldTrack.slot2);
    if (idx !== undefined) out[slot2Start + idx] = 1;
  }
  i += WORLD_CARD_IDS.length;

  // ── Viewpoint power's hand (multi-hot over chaos cards) ──────────────────
  // Only the viewpoint sees its own hand. Other powers' hands are hidden info
  // and are NOT encoded.
  const handStart = i;
  for (let k = 0; k < CHAOS_CARD_IDS.length; k++) out[handStart + k] = 0;
  const viewpointState = state.powers[viewpoint];
  if (viewpointState) {
    for (const cardId of viewpointState.hand) {
      const idx = CHAOS_CARD_INDEX.get(cardId);
      if (idx !== undefined) out[handStart + idx] = 1;
    }
  }
  i += CHAOS_CARD_IDS.length;

  // ── Fate Shield (protected) figure counts per region ────────────────────
  // 3 counts per region (cultist / warrior / incarnation), regardless of
  // controller. Skipped figures: tipped (already filtered out everywhere).
  // Normalized to a /2 cap because in practice 1 protected figure of a class
  // is the realistic max (Fate Shield protects exactly one per cast); the /2
  // gives the model headroom to encode a rare double without saturating.
  for (const r of REGION_ORDER) {
    const region = state.regions[r];
    let pCult = 0, pWar = 0, pInc = 0;
    if (region) {
      for (const f of regionFigs[r]!) {
        if (!f.protected || f.tipped) continue;
        if (f.class === 'cultist') pCult++;
        else if (f.class === 'warrior') pWar++;
        else if (f.class === 'incarnation') pInc++;
      }
    }
    out[i++] = Math.min(pCult / 2, 1);
    out[i++] = Math.min(pWar / 2, 1);
    out[i++] = Math.min(pInc / 2, 1);
  }

  // ── Per-region count of protected figures controlled by lasha ───────────
  // Tracks the specific case where Narcotic Musk transfers a protected
  // tenzen cultist into lasha's control.
  for (const r of REGION_ORDER) {
    const region = state.regions[r];
    let n = 0;
    if (region) {
      for (const f of regionFigs[r]!) {
        if (!f.protected || f.tipped) continue;
        if ((f.controlledBy ?? f.power) === 'lasha') n++;
      }
    }
    out[i++] = Math.min(n / 2, 1);
  }

  // ── Potential corruption per power per region ──────────────────────────
  // Also accumulate totals per region for the expected-ruin feature.
  const lashaRavers = state.powers['lasha']?.upgradesInPlay.includes('lasha_ravers_up') ?? false;
  const potentialPerRegion = new Array<number>(REGION_ORDER.length).fill(0);
  for (const p of POWERS) {
    for (let ri = 0; ri < REGION_ORDER.length; ri++) {
      const r = REGION_ORDER[ri]!;
      const region = state.regions[r];
      if (!region || region.ruinationCardIndex !== null) { out[i++] = 0; continue; }

      const changer = region.chaosCards.some(c => c?.cardId === 'tenzen_changer_of_fate');
      const warCry = region.chaosCards.some(c => c?.cardId === 'xarm_war_cry');
      if (warCry && !changer) { out[i++] = 0; continue; }

      const rFigs = regionFigs[r]!;
      const cultists = rFigs.filter(f =>
        !f.tipped && (f.controlledBy ?? f.power) === p && f.class === 'cultist'
      ).length;

      let warriors = 0;
      if (p === 'lasha' && lashaRavers) {
        warriors = rFigs.filter(f =>
          !f.tipped && (f.controlledBy ?? f.power) === 'lasha' && f.class === 'warrior' && f.power === 'lasha'
        ).length;
      }

      const shimmer = !changer && region.chaosCards.some(c => c?.cardId === 'tenzen_shimmer');
      const reduction = (shimmer && p !== 'tenzen') ? 1 : 0;
      const tokens = Math.max(0, cultists + warriors - reduction);

      potentialPerRegion[ri]! += tokens;
      out[i++] = Math.min(tokens / 6, 1);
    }
  }

  // ── Expected ruin: would this region ruin after corruption placement? ──
  for (let ri = 0; ri < REGION_ORDER.length; ri++) {
    const r = REGION_ORDER[ri]!;
    const region = state.regions[r];
    if (!region || region.ruinationCardIndex !== null) { out[i++] = 0; continue; }
    const changer = region.chaosCards.some(c => c?.cardId === 'tenzen_changer_of_fate');
    const warCry = !changer && region.chaosCards.some(c => c?.cardId === 'xarm_war_cry');
    // Note: War Cry blocks NEW corruption placement (potentialPerRegion[ri] is
    // already 0), NOT ruination itself if existing tokens + stones >= 12.
    let cardBonusCorr = 0;
    if (!changer && !warCry) {
      const perfumeCopies = region.chaosCards.filter(c => c?.cardId === 'gormen_deaths_perfume').length;
      if (perfumeCopies > 0 && getRegionDomination(state, r).leader === 'gormen') {
        cardBonusCorr += 2 * perfumeCopies;
      }
      if (region.chaosCards.some(c => c?.cardId === 'gormen_vile_consumption')) {
        const gormenFigs = regionFigs[r]!.filter(f => !f.tipped && (f.controlledBy ?? f.power) === 'gormen').length;
        cardBonusCorr += Math.floor(gormenFigs / 2);
      }
    }
    const corrTokens = Object.values(region.corruptionTokens).reduce((a, b) => a + b, 0);
    const chaosStones = region.tokens.filter(t => t === 'chaos_stone').length;
    const fatespinnerBonus =
      (state.powers['tenzen']?.upgradesInPlay.includes('tenzen_fatespinner_up') ?? false) &&
      regionFigs[r]!.some(f => f.class === 'incarnation' && f.power === 'tenzen' && !f.tipped) ? 2 : 0;
    out[i++] = (corrTokens + chaosStones + fatespinnerBonus + potentialPerRegion[ri]! + cardBonusCorr) >= 12 ? 1 : 0;
  }

  // ── Per-region domination leader (one-hot: 4 powers + 1 "tied/none") ────
  // Appended at the end to preserve the append-only features invariant.
  for (const r of REGION_ORDER) {
    const region = state.regions[r];
    // One-hot slot: [xarm, gormen, tenzen, lasha, none]
    // Ruined regions or no-leader states emit the "none" slot.
    const start = i;
    for (let k = 0; k < POWERS.length + 1; k++) out[start + k] = 0;
    if (region && region.ruinationCardIndex === null) {
      const { leader } = getRegionDomination(state, r);
      if (leader !== null) {
        const idx = POWERS.indexOf(leader);
        if (idx >= 0) out[start + idx] = 1;
        else out[start + POWERS.length] = 1;
      } else {
        out[start + POWERS.length] = 1;
      }
    } else {
      out[start + POWERS.length] = 1;
    }
    i += POWERS.length + 1;
  }

  // ── Summoning turns taken per power (cumulative this game) ─────────────
  // Tempo signal — captures Siphon plays and other tempo-investment actions
  // that current state-of-board features can't represent.
  for (const p of POWERS) {
    const turns = state.powers[p]?.summoningTurnsTaken ?? 0;
    out[i++] = Math.min(turns / 20, 1);
  }

  // ── Optimistic double-tick leader (one-hot over POWERS) ────────────────
  // Set the bit for the unique power with the strict-max optimisticDac
  // (must also be > 0, matching the engine's mostCounters filter). All-zero
  // on ties or when no power has any projected counters.
  let dacMax = 0;
  let dacTies = 0;
  let dacLeader: Power | null = null;
  for (const p of POWERS) {
    const v = dacByPower[p];
    if (v > dacMax) { dacMax = v; dacTies = 1; dacLeader = p; }
    else if (v === dacMax) { dacTies++; }
  }
  const uniqueLeader: Power | null = (dacMax > 0 && dacTies === 1) ? dacLeader : null;
  for (const p of POWERS) {
    out[i++] = p === uniqueLeader ? 1 : 0;
  }

  // ── Expected DAC per power (battle-attrition aware) ────────────────────
  // Same /3 cap as optimisticDac so the two columns are directly comparable
  // ("how many DAC do I think I'll have? optimistic vs expected").
  const expDacByPower: Record<Power, number> = { xarm: 0, gormen: 0, tenzen: 0, lasha: 0 };
  for (const p of POWERS) {
    if (state.powers[p]) expDacByPower[p] = expectedDac(state, p, regionFigs);
  }
  for (const p of POWERS) {
    out[i++] = Math.min(expDacByPower[p] / 3, 1);
  }

  // ── Expected double-tick leader (one-hot over POWERS) ──────────────────
  let expMax = 0;
  let expTies = 0;
  let expLeader: Power | null = null;
  for (const p of POWERS) {
    const v = expDacByPower[p];
    if (v > expMax) { expMax = v; expTies = 1; expLeader = p; }
    else if (v === expMax) { expTies++; }
  }
  const expUniqueLeader: Power | null = (expMax > 0 && expTies === 1) ? expLeader : null;
  for (const p of POWERS) {
    out[i++] = p === expUniqueLeader ? 1 : 0;
  }

  // ── Acting power one-hot (whose turn it is) ────────────────────────────
  const waitingFor = state.pendingAction?.waitingFor ?? null;
  for (const p of POWERS) {
    out[i++] = p === waitingFor ? 1 : 0;
  }

  if (i !== FEATURE_DIM) {
    throw new Error(`feature dim mismatch: wrote ${i}, expected ${FEATURE_DIM}`);
  }
  return out;
}

/**
 * Sorted unique chaos-card indices (in [0, HAND_BLOCK_DIM)) currently in
 * `power`'s hand. Stored compactly during self-play collection so each power's
 * value trainer can populate its own viewpoint hand on every row, matching
 * inference 100% without leaking opponent hands.
 */
export function handCardIndices(state: GameState, power: Power): number[] {
  const ps = state.powers[power];
  if (!ps || ps.hand.length === 0) return [];
  const seen = new Set<number>();
  for (const cardId of ps.hand) {
    const idx = CHAOS_CARD_INDEX.get(cardId);
    if (idx !== undefined) seen.add(idx);
  }
  return [...seen].sort((a, b) => a - b);
}

export function powerIndex(power: Power): number {
  return POWERS.indexOf(power);
}

/**
 * Extract features for all four viewpoints in one shot. The bulk of the
 * vector is viewpoint-independent — only the hand block (CHAOS_CARD_IDS.length
 * slots starting at HAND_BLOCK_OFFSET) varies by viewpoint. We compute the
 * full vector once with viewpoint='xarm', then for each other power copy that
 * buffer and rewrite the hand block.
 *
 * Used by `evaluateAllPowersLearned` to skip 3 of the 4 redundant feature
 * extractions per leaf evaluation.
 */
export function extractFeaturesAllPowers(state: GameState): Record<Power, Float32Array> {
  const base = extractFeatures(state, 'xarm');
  const result = { xarm: base } as Record<Power, Float32Array>;
  for (const p of POWERS) {
    if (p === 'xarm') continue;
    const view = base.slice();
    for (let k = 0; k < CHAOS_CARD_IDS.length; k++) view[HAND_BLOCK_OFFSET + k] = 0;
    const ps = state.powers[p];
    if (ps) {
      for (const cardId of ps.hand) {
        const idx = CHAOS_CARD_INDEX.get(cardId);
        if (idx !== undefined) view[HAND_BLOCK_OFFSET + idx] = 1;
      }
    }
    result[p] = view;
  }
  return result;
}

// Debug helper — ensures our dim math is right.
export function validateFeatureDim(): void {
  const s: GameState = {} as GameState;
  void s;
  // Actual check: extract from a real state and compare length.
  // Call this from scripts after createInitialState.
}
