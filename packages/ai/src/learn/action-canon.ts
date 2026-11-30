import type { Action, FollowerClass, GameState, Power, RegionId } from '@ruin/engine';
import { CHAOS_CARDS } from '@ruin/engine';
import { REGION_ORDER } from './features.js';

/**
 * Canonical action enumeration for the policy head.
 *
 * Only `summoning_action` actions are canonicalized — that's where the action
 * space is huge and a policy head matters most. Other ActionKinds (battle hit
 * assignment, dial rewards, etc.) keep using UCB1 with no policy prior.
 *
 * v2 Slot layout (disambiguates reserve summon vs board-region move):
 *
 *   [0 .. 270)        summon_figure: (followerClass × fromSlot × toRegion)
 *                       3 classes × 10 sources (0=reserve, 1..9=REGION_ORDER) × 9 destinations = 270
 *   [270 .. 270+30*9) play_card:     (cardId × toRegion) — 30 × 9 = 270
 *   [last]            pass           — 1
 *
 *   Total: 541 slots (when 30 chaos cards)
 *
 * Legacy v1 layout (298 slots: 27 summon + 270 card + 1 pass) is preserved via
 * `legacyCanonicalActionIndex` and `canonicalActionIndexForDim` so older
 * checkpoints (e.g. iter-4134 anchor) can play side-by-side in H2H benches.
 */

export const FOLLOWER_CLASSES: FollowerClass[] = ['cultist', 'warrior', 'incarnation'];

// Sorted card ids — must match the ordering used in features.ts so models
// stay aligned. CHAOS_CARDS already lives in the engine.
export const CHAOS_CARD_IDS: string[] = CHAOS_CARDS.map(c => c.id).sort();
const CHAOS_CARD_INDEX = new Map(CHAOS_CARD_IDS.map((id, i) => [id, i]));
const REGION_INDEX = new Map(REGION_ORDER.map((id, i) => [id, i]));

const NUM_REGIONS = REGION_ORDER.length;                                  // 9
const FROM_SLOTS = 1 + NUM_REGIONS;                                       // 10 (0=reserve, 1..9=board)
const SUMMON_BLOCK = FOLLOWER_CLASSES.length * FROM_SLOTS * NUM_REGIONS;  // 270
const CARD_BLOCK   = CHAOS_CARD_IDS.length * NUM_REGIONS;                 // 270
const PASS_INDEX   = SUMMON_BLOCK + CARD_BLOCK;                           // 540
export const ACTION_DIM = SUMMON_BLOCK + CARD_BLOCK + 1;                  // 541

const LEGACY_SUMMON_BLOCK = FOLLOWER_CLASSES.length * NUM_REGIONS;        // 27
const LEGACY_PASS_INDEX   = LEGACY_SUMMON_BLOCK + CARD_BLOCK;             // 297
export const LEGACY_ACTION_DIM = LEGACY_SUMMON_BLOCK + CARD_BLOCK + 1;    // 298

function lookupFollower(action: Extract<Action, { kind: 'summoning_summon_figure' }>, state?: GameState) {
  if (!state) return null;
  const own = state.powers[action.power]?.followers.find(x => x.id === action.followerId);
  if (own) return own;
  // Narcotic Musk can move another power's follower under our control.
  for (const p of state.activePowers) {
    if (p === action.power) continue;
    const f = state.powers[p]?.followers.find(x => x.id === action.followerId);
    if (f) return f;
  }
  return null;
}

function followerClassFromAction(action: Extract<Action, { kind: 'summoning_summon_figure' }>, state?: GameState): FollowerClass | null {
  const f = lookupFollower(action, state);
  if (f) return f.class;
  if (action.followerId.includes('_cultist_')) return 'cultist';
  if (action.followerId.includes('_warrior_')) return 'warrior';
  if (action.followerId.includes('_incarnation_')) return 'incarnation';
  return null;
}

/**
 * Legacy 298-slot canonical action index (collapses reserve + all source
 * regions into one slot per (class, toRegion)). Used only when evaluating
 * older checkpoints whose policy head has outDim === LEGACY_ACTION_DIM.
 */
export function legacyCanonicalActionIndex(action: Action, state?: GameState): number {
  if (action.kind === 'summoning_pass') return LEGACY_PASS_INDEX;
  if (action.kind === 'summoning_summon_figure') {
    const regionIdx = REGION_INDEX.get(action.toRegion);
    if (regionIdx === undefined) return -1;
    const cls = followerClassFromAction(action, state);
    if (cls === null) return -1;
    return FOLLOWER_CLASSES.indexOf(cls) * NUM_REGIONS + regionIdx;
  }
  if (action.kind === 'summoning_play_card') {
    const regionIdx = REGION_INDEX.get(action.toRegion);
    if (regionIdx === undefined) return -1;
    const cardIdx = CHAOS_CARD_INDEX.get(action.cardId);
    if (cardIdx === undefined) return -1;
    return LEGACY_SUMMON_BLOCK + cardIdx * NUM_REGIONS + regionIdx;
  }
  return -1;
}

/**
 * Map a legal summoning action to its canonical slot index (v2, 541 slots).
 * Disambiguates reserve summons (fromSlot=0) from board moves (fromSlot=1..9).
 * Returns -1 for non-summoning actions or actions we can't canonicalize.
 */
export function canonicalActionIndex(action: Action, state?: GameState): number {
  if (action.kind === 'summoning_pass') return PASS_INDEX;

  if (action.kind === 'summoning_summon_figure') {
    const toIdx = REGION_INDEX.get(action.toRegion);
    if (toIdx === undefined) return -1;
    const f = lookupFollower(action, state);
    const cls = f ? f.class : followerClassFromAction(action, state);
    if (cls === null) return -1;
    let fromSlot = 0; // 0 = reserve
    if (f && f.regionId !== null) {
      const fromIdx = REGION_INDEX.get(f.regionId);
      if (fromIdx !== undefined) fromSlot = 1 + fromIdx;
    }
    const classIdx = FOLLOWER_CLASSES.indexOf(cls);
    return (classIdx * FROM_SLOTS + fromSlot) * NUM_REGIONS + toIdx;
  }

  if (action.kind === 'summoning_play_card') {
    const regionIdx = REGION_INDEX.get(action.toRegion);
    if (regionIdx === undefined) return -1;
    const cardIdx = CHAOS_CARD_INDEX.get(action.cardId);
    if (cardIdx === undefined) return -1;
    return SUMMON_BLOCK + cardIdx * NUM_REGIONS + regionIdx;
  }

  return -1;
}

/** Dispatch canonical index by model policy output dimension (298 legacy vs 541 v2). */
export function canonicalActionIndexForDim(action: Action, state: GameState | undefined, actionDim: number): number {
  return actionDim === LEGACY_ACTION_DIM
    ? legacyCanonicalActionIndex(action, state)
    : canonicalActionIndex(action, state);
}

/**
 * Build a length-ACTION_DIM legality mask. Iterates the legal action set
 * and marks every reachable canonical slot.
 */
export function buildLegalMask(state: GameState, legalActions: Action[]): Uint8Array {
  const mask = new Uint8Array(ACTION_DIM);
  for (const a of legalActions) {
    const idx = canonicalActionIndex(a, state);
    if (idx >= 0) mask[idx] = 1;
  }
  return mask;
}

/**
 * Given a chosen canonical slot, pick a concrete legal Action that fills it.
 * Returns null if no legal action maps to that slot in the given state.
 *
 * For summon slots (multiple reserve followers of the same class are
 * interchangeable), picks the first matching one. Same for card plays where
 * multiple slots/regions could share the canonical index.
 */
export function inverseCanonicalAction(
  slot: number,
  state: GameState,
  legalActions: Action[],
): Action | null {
  for (const a of legalActions) {
    if (canonicalActionIndex(a, state) === slot) return a;
  }
  return null;
}

/** For diagnostics: human-readable label for a canonical slot. */
export function describeSlot(slot: number): string {
  if (slot === PASS_INDEX) return 'pass';
  if (slot < SUMMON_BLOCK) {
    const classIdx = Math.floor(slot / (FROM_SLOTS * NUM_REGIONS));
    const rem = slot % (FROM_SLOTS * NUM_REGIONS);
    const fromSlot = Math.floor(rem / NUM_REGIONS);
    const toIdx = rem % NUM_REGIONS;
    const fromStr = fromSlot === 0 ? 'reserve' : REGION_ORDER[fromSlot - 1];
    return `summon ${FOLLOWER_CLASSES[classIdx]} ${fromStr} → ${REGION_ORDER[toIdx]}`;
  }
  const cardSlot = slot - SUMMON_BLOCK;
  const cardIdx = Math.floor(cardSlot / NUM_REGIONS);
  const regionIdx = cardSlot % NUM_REGIONS;
  return `play ${CHAOS_CARD_IDS[cardIdx]} → ${REGION_ORDER[regionIdx]}`;
}

/**
 * Convenience: count of legal actions encoded by the canon for one state.
 * Used for sanity checks during data collection.
 */
export function countLegalSlots(state: GameState, legalActions: Action[]): number {
  let n = 0;
  const seen = new Set<number>();
  for (const a of legalActions) {
    const idx = canonicalActionIndex(a, state);
    if (idx >= 0 && !seen.has(idx)) {
      seen.add(idx);
      n++;
    }
  }
  return n;
}
