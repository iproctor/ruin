import type { GameState, Power, RegionId, FollowerClass, TokenType, FollowerInstance } from '@ruin/engine';
import { CHAOS_CARDS, CARD_BY_ID, WORLD_CARDS, UPGRADES, UPGRADE_BY_ID, FOLLOWERS, isWorldCardActive } from '@ruin/engine';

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
  'ratmen_incursion',    // replaced by the_rat_gods_due — aliased below
];
// Current id → the legacy id whose feature slot it occupies. The Dec 2026
// rename to the original card titles changed every id (and so the sort
// order); slots stay keyed by the pre-rename ids so trained models still load.
const WORLD_CARD_ALIAS: Record<string, string> = {
  the_rat_gods_due: 'ratmen_incursion',
  normagne_knights: 'normagne_heir',
  dark_elf_corsairs: 'eastern_armistice',
  dwarf_trollslayers: 'northern_heir',
  electors_sue_for_peace: 'mittelreich_diplomacy',
  the_kaisers_decree: 'accelerating_doom',
  orcs_invade: 'the_chokepoint',
  meteor_showers: 'chaos_storm',
  norse_reavers: 'central_overpopulation',
  peasant_uprising: 'raise_the_militia',
  plunged_into_chaos: 'peasant_harvest',
  road_wardens: 'diplomatic_envoy',
  ratmen_scavengers: 'chaos_countermeasures',
  high_mage_aids_mittelreich: 'great_exorcism',
  the_crusade_is_come: 'grand_muster',
  the_grail_is_found: 'cleansing_wave',
  up_from_the_undercity: 'forward_scouts',
  chaos_stone_discovery: 'the_exchange',
  witch_hunters: 'noble_scrutiny',
};
const WORLD_CARD_IDS = [...new Set([
  ...WORLD_CARDS.map(w => WORLD_CARD_ALIAS[w.id] ?? w.id),
  ...LEGACY_DELETED_WORLD_CARD_IDS,
])].sort();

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

// ── Fast lookup tables & reusable scratch buffers (zero-alloc hot path) ──────

const POWER_IDX: Record<string, number> = { xarm: 0, gormen: 1, tenzen: 2, lasha: 3 };
const REGION_IDX: Record<string, number> = Object.fromEntries(REGION_ORDER.map((r, idx) => [r, idx]));
const CLASS_IDX: Record<string, number> = { cultist: 0, warrior: 1, incarnation: 2 };
const TOKEN_IDX: Record<string, number> = {
  peasant: 0, noble: 1, event: 2, hero: 3, ratmen: 4, chaos_stone: 5,
};
const PERSISTENT_EFFECT_IDX = new Map(PERSISTENT_EFFECT_IDS.map((id, idx) => [id, idx]));

// Card-effect bitmasks (post Changer-of-Fate cancellation, except F_CHANGER itself)
const F_CHANGER          = 1 << 0;
const F_WAR_CRY          = 1 << 1;
const F_SHIMMER          = 1 << 2;
const F_ECSTASY          = 1 << 3;
const F_WAR_FRENZY       = 1 << 4;
const F_BLOODY_REBIRTH   = 1 << 5;
const F_PESTILENT_TOUCH  = 1 << 6;
const F_RAIN_OF_BILE     = 1 << 7;
const F_HOLLOW_PACT      = 1 << 8;
const F_ALTAR            = 1 << 9;
const F_VILE_CONSUMPTION = 1 << 10;

// Reusable single-threaded scratch buffers for extractFeaturesInto.
// Safe because extractFeaturesInto is strictly synchronous and non-reentrant.
const _regFigs: FollowerInstance[][] = Array.from({ length: 9 }, () => []);
const _upgraded = new Uint8Array(12);          // [pi * 3 + ci]
const _cardFlags = new Int32Array(9);          // F_* bitmask per region
const _persMask = new Int32Array(9);           // 12-bit PERSISTENT_EFFECT_IDS mask per region
const _magicSym = new Int32Array(9);
const _perfumeCopies = new Int32Array(9);
const _auraCopies = new Int32Array(9);
const _sweetCopies = new Int32Array(9);
const _pandemicCopies = new Int32Array(9);
const _cardCost = new Int32Array(36);          // [ri * 4 + pi]
const _tokCounts = new Int32Array(54);         // [ri * 6 + ti]
const _figClass = new Int32Array(108);         // [(ri * 4 + pi) * 3 + ci]
const _figTotal = new Int32Array(36);          // [ri * 4 + pi]
const _protClass = new Int32Array(27);         // [ri * 3 + ci]
const _protLasha = new Int32Array(9);
const _lashaOwnWar = new Int32Array(9);
const _gormenOwnWar = new Int32Array(9);
const _xarmOwnInc = new Int32Array(9);
const _xarmAtkSum = new Int32Array(9);
const _hasTenzenInc = new Uint8Array(9);
const _hasUnprotNonXarm = new Uint8Array(9);
const _presentMask = new Int32Array(9);        // 4-bit power presence mask for domination
const _domLeader = new Int8Array(9);           // 0..3 power idx, or 4 = tied/none
const _resistance = new Int32Array(9);
const _potentialPerRegion = new Int32Array(9);
const _dacByPower = new Int32Array(4);
const _expDacByPower = new Int32Array(4);
const _oppDice = new Int32Array(4);
const _unprotDefs = new Int32Array(32);

function followerStats(owner: Power, cls: FollowerClass, isUp: boolean): { attack: number; defense: number } {
  const fdef = FOLLOWERS[owner]![cls]!;
  return isUp ? fdef.upgraded : fdef.base;
}

// ── Extractor ────────────────────────────────────────────────────────────────

/**
 * Extract the full feature vector directly into a caller-supplied Float32Array
 * (`out.length === FEATURE_DIM`) with zero temporary heap allocations.
 */
export function extractFeaturesInto(state: GameState, viewpoint: Power, out: Float32Array): Float32Array {
  out.fill(0);

  // ── Pre-compute power-level upgrade flags (once per call) ───────────────
  _upgraded.fill(0);
  let activePowersMask = 0;
  for (let ap = 0; ap < state.activePowers.length; ap++) {
    const pi = POWER_IDX[state.activePowers[ap]!];
    if (pi !== undefined && state.powers[POWERS[pi]!]) activePowersMask |= (1 << pi);
  }

  let xarmHasHeartseekers = false;
  let xarmHeartgrinderUp = false;
  let gormenPlaguebringersUp = false;
  let tenzenFatespinnerUp = false;
  let lashaRavers = false;

  for (let pi = 0; pi < 4; pi++) {
    const ps = state.powers[POWERS[pi]!];
    if (!ps) continue;
    const ups = ps.upgradesInPlay;
    for (let u = 0; u < ups.length; u++) {
      const uid = ups[u]!;
      if (uid === 'xarm_heartseekers_up') xarmHasHeartseekers = true;
      else if (uid === 'xarm_heartgrinder_up') xarmHeartgrinderUp = true;
      else if (uid === 'gormen_plaguebringers_up') gormenPlaguebringersUp = true;
      else if (uid === 'tenzen_fatespinner_up') tenzenFatespinnerUp = true;
      else if (uid === 'lasha_ravers_up') lashaRavers = true;
      const ut = UPGRADE_BY_ID[uid]?.upgradeType;
      if (ut !== undefined) {
        const ci = CLASS_IDX[ut];
        if (ci !== undefined) _upgraded[pi * 3 + ci] = 1;
      }
    }
  }

  const orcsInvadeActive = isWorldCardActive(state, 'orcs_invade');
  const electorsPeaceActive = isWorldCardActive(state, 'electors_sue_for_peace');
  const peasantUprisingActive = isWorldCardActive(state, 'peasant_uprising');

  // ── Single pass over active powers' followers into per-region buckets ───
  for (let ri = 0; ri < 9; ri++) _regFigs[ri]!.length = 0;
  _figClass.fill(0);
  _figTotal.fill(0);
  _protClass.fill(0);
  _protLasha.fill(0);
  _lashaOwnWar.fill(0);
  _gormenOwnWar.fill(0);
  _xarmOwnInc.fill(0);
  _xarmAtkSum.fill(0);
  _hasTenzenInc.fill(0);
  _hasUnprotNonXarm.fill(0);
  for (let ri = 0; ri < 9; ri++) _presentMask[ri] = activePowersMask;

  for (let ap = 0; ap < state.activePowers.length; ap++) {
    const pName = state.activePowers[ap]!;
    const followers = state.powers[pName]?.followers;
    if (!followers) continue;
    for (let fi = 0; fi < followers.length; fi++) {
      const f = followers[fi]!;
      const rid = f.regionId;
      if (rid === null) continue;
      const ri = REGION_IDX[rid];
      if (ri === undefined) continue;
      _regFigs[ri]!.push(f);
      if (f.tipped) continue;

      const ctrlName = (f.controlledBy ?? f.power) as Power;
      const ctrlPi = POWER_IDX[ctrlName]!;
      const ownerPi = POWER_IDX[f.power]!;
      const ci = CLASS_IDX[f.class]!;

      if (state.powers[ctrlName]) _presentMask[ri]! |= (1 << ctrlPi);
      _figTotal[ri * 4 + ctrlPi]! += 1;
      _figClass[(ri * 4 + ctrlPi) * 3 + ci]! += 1;

      if (f.protected) {
        _protClass[ri * 3 + ci]! += 1;
        if (ctrlPi === 3) _protLasha[ri]! += 1;
      } else if (ctrlPi !== 0) {
        _hasUnprotNonXarm[ri] = 1;
      }

      if (ctrlPi === 3 && ownerPi === 3 && ci === 1) _lashaOwnWar[ri]! += 1;
      if (ctrlPi === 1 && ownerPi === 1 && ci === 1) _gormenOwnWar[ri]! += 1;
      if (ctrlPi === 0 && ownerPi === 0 && ci === 2) _xarmOwnInc[ri]! += 1;
      if (ownerPi === 2 && ci === 2) _hasTenzenInc[ri] = 1;
      if (ctrlPi === 0) {
        const st = followerStats(f.power as Power, f.class, _upgraded[ownerPi * 3 + ci] === 1);
        _xarmAtkSum[ri]! += st.attack;
      }
    }
  }

  // ── Single pass over regions: cards, tokens, resistance, domination ─────
  _cardFlags.fill(0);
  _persMask.fill(0);
  _magicSym.fill(0);
  _perfumeCopies.fill(0);
  _auraCopies.fill(0);
  _sweetCopies.fill(0);
  _pandemicCopies.fill(0);
  _cardCost.fill(0);
  _tokCounts.fill(0);

  for (let ri = 0; ri < 9; ri++) {
    const r = REGION_ORDER[ri]!;
    const region = state.regions[r];
    if (!region) {
      _domLeader[ri] = 4;
      _resistance[ri] = 0;
      continue;
    }

    // Tokens
    const toks = region.tokens;
    const tBase = ri * 6;
    for (let ti = 0; ti < toks.length; ti++) {
      const idx = TOKEN_IDX[toks[ti]!];
      if (idx !== undefined) _tokCounts[tBase + idx]! += 1;
    }

    // Chaos cards
    const cards = region.chaosCards;
    let changer = false;
    for (let s = 0; s < cards.length; s++) {
      const c = cards[s];
      if (c && c.cardId === 'tenzen_changer_of_fate') { changer = true; break; }
    }
    let flags = changer ? F_CHANGER : 0;
    let pmask = 0;
    let ms = 0;
    for (let s = 0; s < cards.length; s++) {
      const c = cards[s];
      if (!c) continue;
      const cid = c.cardId;
      if (MAGIC_SYMBOL_CARDS.has(cid)) ms++;
      const pbi = POWER_IDX[c.playedBy];
      if (pbi !== undefined) {
        if (state.powers[c.playedBy]) _presentMask[ri]! |= (1 << pbi);
        _cardCost[ri * 4 + pbi]! += CARD_BY_ID[cid]?.cost ?? 0;
      }
      if (!changer || cid === 'tenzen_changer_of_fate') {
        const pei = PERSISTENT_EFFECT_IDX.get(cid);
        if (pei !== undefined) pmask |= (1 << pei);
        if (!changer) {
          if (cid === 'xarm_war_cry') flags |= F_WAR_CRY;
          else if (cid === 'tenzen_shimmer') flags |= F_SHIMMER;
          else if (cid === 'lasha_ecstasy') flags |= F_ECSTASY;
          else if (cid === 'xarm_war_frenzy') flags |= F_WAR_FRENZY;
          else if (cid === 'xarm_bloody_rebirth') flags |= F_BLOODY_REBIRTH;
          else if (cid === 'gormen_pestilent_touch') flags |= F_PESTILENT_TOUCH;
          else if (cid === 'gormen_rain_of_bile') flags |= F_RAIN_OF_BILE;
          else if (cid === 'lasha_hollow_pact') flags |= F_HOLLOW_PACT;
          else if (cid === 'xarm_the_red_throne') flags |= F_ALTAR;
          else if (cid === 'gormen_vile_consumption') flags |= F_VILE_CONSUMPTION;
          else if (cid === 'gormen_deaths_perfume') _perfumeCopies[ri]! += 1;
          else if (cid === 'gormen_pestilent_aura') _auraCopies[ri]! += 1;
          else if (cid === 'lasha_sweet_lies') _sweetCopies[ri]! += 1;
          else if (cid === 'gormen_pandemic') _pandemicCopies[ri]! += 1;
        }
      }
    }
    _cardFlags[ri] = flags;
    _persMask[ri] = pmask;
    _magicSym[ri] = ms;

    // Resistance (matches calcResistance in corruption.ts)
    let res = region.baseValue - _tokCounts[tBase + 4]!;
    if (!changer) res -= 2 * _pandemicCopies[ri]!;
    if (peasantUprisingActive) res += _tokCounts[tBase + 0]!;
    if (res < 0) res = 0;
    _resistance[ri] = res;

    // Domination leader (matches getRegionDomination in corruption.ts)
    if (region.ruinationCardIndex !== null) {
      _domLeader[ri] = 4;
    } else {
      const pmaskDom = _presentMask[ri]!;
      const hollowPact = (flags & F_HOLLOW_PACT) !== 0;
      const altar = (flags & F_ALTAR) !== 0;
      let maxDom = 0;
      let leader = -1;
      let ties = 0;
      for (let pi = 0; pi < 4; pi++) {
        if ((pmaskDom & (1 << pi)) === 0) continue;
        let dom = _cardCost[ri * 4 + pi]!;
        if (!(hollowPact && pi !== 3)) {
          if (altar && pi === 0) {
            dom += _xarmAtkSum[ri]!;
          } else {
            let fv = _figTotal[ri * 4 + pi]!;
            if (pi === 1 && gormenPlaguebringersUp) {
              fv += _gormenOwnWar[ri]!;
            }
            if (pi === 0 && xarmHeartgrinderUp && _xarmOwnInc[ri]! > 0) {
              fv = 4 + (fv - _xarmOwnInc[ri]!);
            }
            dom += fv;
          }
        }
        if (pi === 1 && _auraCopies[ri]! > 0) {
          dom += (region.corruptionTokens['gormen'] ?? 0) * _auraCopies[ri]!;
        }
        if (pi === 3 && _sweetCopies[ri]! > 0) {
          dom += (_tokCounts[tBase + 1]! + _tokCounts[tBase + 3]!) * 2 * _sweetCopies[ri]!;
        }
        if (dom > maxDom) { maxDom = dom; leader = pi; ties = 1; }
        else if (dom === maxDom && dom > 0) { ties++; }
      }
      _domLeader[ri] = (maxDom > res && ties === 1) ? leader : 4;
    }
  }

  // ── Optimistic DAC & Expected DAC (using pre-scanned region summaries) ──
  const HIT_RATE = 0.6;
  const phaseEndOrDone = state.phase === 'end' || state.phase === 'completed';
  const phaseBattle = state.phase === 'battle';
  const phaseCorruption = state.phase === 'corruption';
  const battleIdx = phaseBattle && state.battleState ? state.battleState.currentRegionIndex : -1;

  for (let pi = 0; pi < 4; pi++) {
    const pName = POWERS[pi]!;
    const ps = state.powers[pName];
    if (!ps) { _dacByPower[pi] = 0; _expDacByPower[pi] = 0; continue; }

    let optCount = ps.dialCounters ?? 0;
    let expCount = optCount;
    if (!phaseEndOrDone && !(pi === 0 && phaseCorruption)) {
      const alreadyDac = ps.dacRegionsThisPhase ?? [];
      const hasAlready = alreadyDac.length > 0;
      for (let ri = 0; ri < 9; ri++) {
        const r = REGION_ORDER[ri]!;
        const region = state.regions[r];
        if (!region) continue;
        const flags = _cardFlags[ri]!;
        const tBase = ri * 6;
        const hasEvent = _tokCounts[tBase + 2]! > 0;

        if (pi === 0) {
          if (battleIdx > ri) continue;
          if (phaseBattle && hasAlready && alreadyDac.includes(r)) continue;
          if ((flags & F_ECSTASY) !== 0 || (electorsPeaceActive && hasEvent)) continue;

          // Optimistic xarm DAC
          const fBase = (ri * 4 + 0) * 3;
          let optAtk = _figClass[fBase + 1]! + _figClass[fBase + 2]!;
          if (xarmHasHeartseekers) optAtk += _figClass[fBase + 0]!;
          if ((flags & F_WAR_FRENZY) !== 0) optAtk += 2;
          if (optAtk > 0 && _hasUnprotNonXarm[ri] === 1) optCount++;

          // Expected xarm DAC
          const figs = _regFigs[ri]!;
          if (figs.length > 0 && _hasUnprotNonXarm[ri] === 1) {
            const rainOfBile = (flags & F_RAIN_OF_BILE) !== 0;
            const pestilentTouch = (flags & F_PESTILENT_TOUCH) !== 0;
            let xarmDice = 0;
            let minEnemyDef = Infinity;
            for (let fi = 0; fi < figs.length; fi++) {
              const f = figs[fi]!;
              if (f.tipped) continue;
              const ctrl = (f.controlledBy ?? f.power) as Power;
              const owner = f.power as Power;
              const ownerPi = POWER_IDX[owner]!;
              const ci = CLASS_IDX[f.class]!;
              if (ctrl === 'xarm') {
                if (ci === 0) {
                  if (ownerPi === 0 && xarmHasHeartseekers) xarmDice += FOLLOWERS.xarm.cultist.upgraded.attack;
                } else {
                  xarmDice += followerStats(owner, f.class, _upgraded[ownerPi * 3 + ci] === 1).attack;
                }
              } else if (!f.protected) {
                let d = followerStats(owner, f.class, _upgraded[ownerPi * 3 + ci] === 1).defense;
                if (rainOfBile && ctrl === 'gormen') d += 1;
                if (pestilentTouch && ctrl !== 'gormen') d = d > 1 ? d - 1 : 1;
                if (f.warFrenzyHits > 0) d = d - f.warFrenzyHits > 1 ? d - f.warFrenzyHits : 1;
                if (d < minEnemyDef) minEnemyDef = d;
              }
            }
            if (orcsInvadeActive && hasEvent && xarmDice > 1) xarmDice = 1;
            if ((flags & F_BLOODY_REBIRTH) !== 0) xarmDice *= 2;
            if ((flags & F_WAR_FRENZY) !== 0) xarmDice += 2;
            if (xarmDice > 0 && minEnemyDef !== Infinity && xarmDice * HIT_RATE >= minEnemyDef) {
              expCount++;
            }
          }
        } else {
          if (region.ruinationCardIndex !== null) continue;
          if (phaseCorruption && hasAlready && alreadyDac.includes(r)) continue;
          if ((flags & F_WAR_CRY) !== 0) continue;

          // DAC condition check (shared between optimistic and expected)
          let qualifies = false;
          if (pi === 1) {
            qualifies = region.populous;
          } else if (pi === 2) {
            const fsBonus = (tenzenFatespinnerUp && _hasTenzenInc[ri] === 1) ? 2 : 0;
            qualifies = (_magicSym[ri]! + _tokCounts[tBase + 5]! + fsBonus) >= 2;
          } else {
            qualifies = (_tokCounts[tBase + 1]! + _tokCounts[tBase + 3]!) > 0;
          }
          if (!qualifies) continue;

          const shimmer = (flags & F_SHIMMER) !== 0;
          const reduction = (shimmer && pi !== 2) ? 1 : 0;
          const cultists = _figClass[(ri * 4 + pi) * 3 + 0]!;
          const warriors = (pi === 3 && lashaRavers) ? _lashaOwnWar[ri]! : 0;
          const myCorrFigs = cultists + warriors;
          if (myCorrFigs - reduction < 2) continue;

          // Optimistic DAC passes!
          optCount++;

          // Expected DAC (battle attrition)
          const noBattle = (flags & F_ECSTASY) !== 0 || (electorsPeaceActive && hasEvent);
          const battleDone = phaseCorruption || (battleIdx > ri);
          if (noBattle || battleDone) {
            expCount++;
          } else {
            const figs = _regFigs[ri]!;
            const rainOfBile = (flags & F_RAIN_OF_BILE) !== 0;
            const pestilentTouch = (flags & F_PESTILENT_TOUCH) !== 0;
            _oppDice[0] = 0; _oppDice[1] = 0; _oppDice[2] = 0; _oppDice[3] = 0;
            let nUnprot = 0;
            for (let fi = 0; fi < figs.length; fi++) {
              const f = figs[fi]!;
              if (f.tipped) continue;
              const ctrl = (f.controlledBy ?? f.power) as Power;
              const ctrlPi = POWER_IDX[ctrl]!;
              const owner = f.power as Power;
              const ownerPi = POWER_IDX[owner]!;
              const ci = CLASS_IDX[f.class]!;
              if (ctrlPi === pi) {
                const isCorrLayer = ci === 0 || (pi === 3 && lashaRavers && ci === 1 && ownerPi === 3);
                if (isCorrLayer && !f.protected) {
                  let d = followerStats(owner, f.class, _upgraded[ownerPi * 3 + ci] === 1).defense;
                  if (rainOfBile && ctrlPi === 1) d += 1;
                  if (pestilentTouch && ctrlPi !== 1) d = d > 1 ? d - 1 : 1;
                  // Insertion sort into _unprotDefs
                  let pos = nUnprot++;
                  while (pos > 0 && _unprotDefs[pos - 1]! > d) {
                    _unprotDefs[pos] = _unprotDefs[pos - 1]!;
                    pos--;
                  }
                  _unprotDefs[pos] = d;
                }
              } else {
                _oppDice[ctrlPi]! += followerStats(owner, f.class, _upgraded[ownerPi * 3 + ci] === 1).attack;
              }
            }
            const chokepoint = orcsInvadeActive && hasEvent;
            let oppDice = 0;
            for (let op = 0; op < 4; op++) {
              if (op === pi) continue;
              const od = _oppDice[op]!;
              oppDice += chokepoint && od > 1 ? 1 : od;
            }
            if ((flags & F_BLOODY_REBIRTH) !== 0) oppDice *= 2;
            if ((flags & F_WAR_FRENZY) !== 0) oppDice += 2;

            let remHits = oppDice * HIT_RATE;
            let killsLanding = 0;
            for (let ui = 0; ui < nUnprot; ui++) {
              if (remHits <= 0) break;
              const d = _unprotDefs[ui]!;
              if (remHits >= d) {
                killsLanding += 1;
                remHits -= d;
              } else {
                killsLanding += remHits / d;
                remHits = 0;
              }
            }
            const survivors = myCorrFigs - killsLanding;
            if (survivors - reduction >= 2) expCount++;
          }
        }
      }
    }
    _dacByPower[pi] = optCount;
    _expDacByPower[pi] = expCount;
  }

  // ── Write output feature vector ─────────────────────────────────────────
  let i = 0;

  // Global (4)
  out[i++] = state.round / 10;
  out[i++] = state.ruinationCardsUsed / 5;
  out[i++] = state.worldTrack.slot1 !== null ? 1 : 0;
  out[i++] = state.worldTrack.slot2 !== null ? 1 : 0;

  // Per power (4 × PER_POWER)
  for (let pi = 0; pi < 4; pi++) {
    const p = POWERS[pi]!;
    const ps = state.powers[p];
    if (!ps) { i += PER_POWER; continue; }

    out[i++] = ps.victoryPoints / 60;
    out[i++] = ps.dialPosition / DIAL_MAX[p];
    out[i++] = Math.min(_dacByPower[pi]! / 3, 1);
    out[i++] = ps.basePowerPoints > 0 ? ps.powerPoints / ps.basePowerPoints : 0;
    out[i++] = ps.basePowerPoints / 10;
    out[i++] = Math.min(ps.hand.length / 8, 1);
    out[i++] = Math.min(ps.deckIds.length / 20, 1);
    out[i++] = Math.min(ps.discardIds.length / 20, 1);

    let onBoard = 0, cultist = 0, warrior = 0, incarnation = 0;
    let resCult = 0, resWar = 0, resInc = 0;
    const fls = ps.followers;
    for (let fi = 0; fi < fls.length; fi++) {
      const f = fls[fi]!;
      if (f.regionId === null) {
        if (f.class === 'cultist') resCult++;
        else if (f.class === 'warrior') resWar++;
        else if (f.class === 'incarnation') resInc++;
      } else if (!f.tipped) {
        onBoard++;
        if (f.class === 'cultist') cultist++;
        else if (f.class === 'warrior') warrior++;
        else if (f.class === 'incarnation') incarnation++;
      }
    }
    const inReserve = fls.length - onBoard;
    out[i++] = onBoard / 12;
    out[i++] = inReserve / 12;
    out[i++] = cultist / 8;
    out[i++] = warrior / 6;
    out[i++] = incarnation / 2;
    out[i++] = ps.passedSummoning ? 1 : 0;

    const pDefs = FOLLOWERS[p]!;
    out[i++] = Math.min(ps.powerPoints / pDefs.cultist.base.cost, resCult) / 8;
    out[i++] = Math.min(Math.floor(ps.powerPoints / pDefs.warrior.base.cost), resWar) / 6;
    out[i++] = (ps.powerPoints >= pDefs.incarnation.base.cost && resInc > 0) ? 1 : 0;

    out[i++] = ps.powerPoints >= 1 ? 1 : 0;
    out[i++] = ps.powerPoints >= 2 ? 1 : 0;
    out[i++] = ps.powerPoints >= 3 ? 1 : 0;

    const upStart = i;
    const ups = ps.upgradesInPlay;
    for (let u = 0; u < ups.length; u++) {
      const idx = UPGRADE_INDEX.get(ups[u]!);
      if (idx !== undefined) out[upStart + idx] = 1;
    }
    i += UPGRADE_COUNT;
  }

  // Per region (9 × PER_REGION)
  for (let ri = 0; ri < 9; ri++) {
    const r = REGION_ORDER[ri]!;
    const region = state.regions[r];
    if (!region) { i += PER_REGION; continue; }

    const tBase = ri * 6;
    out[i++] = Math.min(_resistance[ri]! / 10, 1);
    out[i++] = Math.min((region.baseValue + _tokCounts[tBase + 1]!) / 8, 1);
    out[i++] = region.populous ? 1 : 0;
    out[i++] = region.ruinationCardIndex !== null ? 1 : 0;
    out[i++] = region.ruinationCardIndex !== null ? region.ruinationCardIndex / 5 : 0;

    for (let pi = 0; pi < 4; pi++) {
      out[i++] = Math.min((region.corruptionTokens[POWERS[pi]!] ?? 0) / 12, 1);
      out[i++] = Math.min(_figTotal[ri * 4 + pi]! / 6, 1);
      const cBase = (ri * 4 + pi) * 3;
      out[i++] = _figClass[cBase + 0]! / 4;
      out[i++] = _figClass[cBase + 1]! / 3;
      out[i++] = _figClass[cBase + 2]! / 2;
    }

    out[i++] = _magicSym[ri]! / 2;

    const pm = _persMask[ri]!;
    for (let pe = 0; pe < PERSISTENT_EFFECT_DIMS; pe++) {
      out[i++] = (pm & (1 << pe)) !== 0 ? 1 : 0;
    }

    for (let slot = 0; slot < 2; slot++) {
      const card = region.chaosCards[slot] ?? null;
      if (card !== null) {
        out[i++] = 1;
        const pbi = POWER_IDX[card.playedBy];
        if (pbi !== undefined) out[i + pbi] = 1;
        i += 4;
      } else {
        i += 5;
      }
    }

    for (let ti = 0; ti < 6; ti++) {
      let cnt = _tokCounts[tBase + ti]!;
      if (ti === 5 && tenzenFatespinnerUp && _hasTenzenInc[ri] === 1) cnt += 2;
      out[i++] = Math.min(cnt / 3, 1);
    }
  }

  // World track (2 × WORLD_CARD_IDS.length)
  {
    const idx1 = worldCardSlot(state.worldTrack.slot1);
    if (idx1 !== undefined) out[i + idx1] = 1;
    i += WORLD_CARD_IDS.length;
    const idx2 = worldCardSlot(state.worldTrack.slot2);
    if (idx2 !== undefined) out[i + idx2] = 1;
    i += WORLD_CARD_IDS.length;
  }

  // Viewpoint power's hand
  {
    const viewpointState = state.powers[viewpoint];
    if (viewpointState) {
      const hand = viewpointState.hand;
      for (let h = 0; h < hand.length; h++) {
        const idx = CHAOS_CARD_INDEX.get(hand[h]!);
        if (idx !== undefined) out[i + idx] = 1;
      }
    }
    i += CHAOS_CARD_IDS.length;
  }

  // Protected figure counts per class per region (27)
  for (let ri = 0; ri < 9; ri++) {
    const pBase = ri * 3;
    out[i++] = Math.min(_protClass[pBase + 0]! / 2, 1);
    out[i++] = Math.min(_protClass[pBase + 1]! / 2, 1);
    out[i++] = Math.min(_protClass[pBase + 2]! / 2, 1);
  }

  // Protected figures controlled by lasha per region (9)
  for (let ri = 0; ri < 9; ri++) {
    out[i++] = Math.min(_protLasha[ri]! / 2, 1);
  }

  // Potential corruption per power per region (36) + accumulate per-region total
  _potentialPerRegion.fill(0);
  for (let pi = 0; pi < 4; pi++) {
    for (let ri = 0; ri < 9; ri++) {
      const region = state.regions[REGION_ORDER[ri]!];
      if (!region || region.ruinationCardIndex !== null) { i++; continue; }
      const flags = _cardFlags[ri]!;
      if ((flags & F_WAR_CRY) !== 0) { i++; continue; }

      const cultists = _figClass[(ri * 4 + pi) * 3 + 0]!;
      const warriors = (pi === 3 && lashaRavers) ? _lashaOwnWar[ri]! : 0;
      const reduction = ((flags & F_SHIMMER) !== 0 && pi !== 2) ? 1 : 0;
      let tokens = cultists + warriors - reduction;
      if (tokens < 0) tokens = 0;
      _potentialPerRegion[ri]! += tokens;
      out[i++] = Math.min(tokens / 6, 1);
    }
  }

  // Expected ruin per region (9)
  for (let ri = 0; ri < 9; ri++) {
    const region = state.regions[REGION_ORDER[ri]!];
    if (!region || region.ruinationCardIndex !== null) { i++; continue; }
    const flags = _cardFlags[ri]!;
    let cardBonusCorr = 0;
    if ((flags & (F_CHANGER | F_WAR_CRY)) === 0) {
      if (_perfumeCopies[ri]! > 0 && _domLeader[ri] === 1) {
        cardBonusCorr += 2 * _perfumeCopies[ri]!;
      }
      if ((flags & F_VILE_CONSUMPTION) !== 0) {
        cardBonusCorr += _figTotal[ri * 4 + 1]! >> 1;
      }
    }
    const ct = region.corruptionTokens;
    const corrTokens = (ct.xarm ?? 0) + (ct.gormen ?? 0) + (ct.tenzen ?? 0) + (ct.lasha ?? 0);
    const chaosStones = _tokCounts[ri * 6 + 5]!;
    const fatespinnerBonus = (tenzenFatespinnerUp && _hasTenzenInc[ri] === 1) ? 2 : 0;
    out[i++] = (corrTokens + chaosStones + fatespinnerBonus + _potentialPerRegion[ri]! + cardBonusCorr) >= 12 ? 1 : 0;
  }

  // Per-region domination leader one-hot (45)
  for (let ri = 0; ri < 9; ri++) {
    out[i + _domLeader[ri]!] = 1;
    i += 5;
  }

  // Summoning turns taken per power (4)
  for (let pi = 0; pi < 4; pi++) {
    out[i++] = Math.min((state.powers[POWERS[pi]!]?.summoningTurnsTaken ?? 0) / 20, 1);
  }

  // Optimistic double-tick leader (4)
  {
    let dacMax = 0, dacTies = 0, dacLeader = -1;
    for (let pi = 0; pi < 4; pi++) {
      const v = _dacByPower[pi]!;
      if (v > dacMax) { dacMax = v; dacTies = 1; dacLeader = pi; }
      else if (v === dacMax) { dacTies++; }
    }
    if (dacMax > 0 && dacTies === 1) out[i + dacLeader] = 1;
    i += 4;
  }

  // Expected DAC per power (4)
  for (let pi = 0; pi < 4; pi++) {
    out[i++] = Math.min(_expDacByPower[pi]! / 3, 1);
  }

  // Expected double-tick leader (4)
  {
    let expMax = 0, expTies = 0, expLeader = -1;
    for (let pi = 0; pi < 4; pi++) {
      const v = _expDacByPower[pi]!;
      if (v > expMax) { expMax = v; expTies = 1; expLeader = pi; }
      else if (v === expMax) { expTies++; }
    }
    if (expMax > 0 && expTies === 1) out[i + expLeader] = 1;
    i += 4;
  }

  // Acting power one-hot (4)
  {
    const wf = state.pendingAction?.waitingFor;
    if (wf !== undefined) {
      const wpi = POWER_IDX[wf];
      if (wpi !== undefined) out[i + wpi] = 1;
    }
    i += 4;
  }

  if (i !== FEATURE_DIM) {
    throw new Error(`feature dim mismatch: wrote ${i}, expected ${FEATURE_DIM}`);
  }
  return out;
}

export function extractFeatures(state: GameState, viewpoint: Power): Float32Array {
  return extractFeaturesInto(state, viewpoint, new Float32Array(FEATURE_DIM));
}

/**
 * Zero-allocation hand-card-index pack for all 4 powers into caller-provided
 * Int32Arrays (cardsOut length >= 64, offsetsOut length === 5). Used by the
 * batched native GraphRegionNet evaluator.
 */
export function fillAllHandCardIndices(
  state: GameState,
  cardsOut: Int32Array,
  offsetsOut: Int32Array,
): void {
  let cursor = 0;
  for (let pi = 0; pi < 4; pi++) {
    offsetsOut[pi] = cursor;
    const hand = state.powers[POWERS[pi]!]?.hand;
    if (hand) {
      for (let h = 0; h < hand.length; h++) {
        const idx = CHAOS_CARD_INDEX.get(hand[h]!);
        if (idx !== undefined && cursor < cardsOut.length) {
          cardsOut[cursor++] = idx;
        }
      }
    }
  }
  offsetsOut[4] = cursor;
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
