import type { GameState, Action, Power } from '@ruin/engine';
import {
  applyAction, getLegalActions, enumerateBattleHitStrategies, makeRng,
  sampleLegalSummoningAction, CORRUPTION_RUIN_THRESHOLD,
} from '@ruin/engine';
import { appendFileSync, statSync } from 'node:fs';
import { type MctsNode, type QBounds, createNode, ucb1, puct, puctForUntriedAction, childQBounds, childEffectiveQ } from './node.js';
import { filterPointlessActions, isZeroCostCardPlay, isUrgentRetreatFromXarm } from './filter-actions.js';
import { enumerateKillActions } from './hit-allocation.js';
import {
  policyForState, modelForPowerLoaded, evaluateAllPowersLearned, evaluateAllPowersAndPolicyLearned, hasModel,
} from '../learn/evaluator.js';
import { canonicalActionIndex, canonicalActionIndexForDim } from '../learn/action-canon.js';

// ─── Canonical MCTS ActionKind sets (shared across collect, bench, server) ───

export const MCTS_SUBACTION_KINDS: ReadonlySet<string> = new Set([
  'battle_hit_assignment',
  'tenzen_discard',
  'tenzen_apprentice_choice',
  'rapture_choice',
  'dial_place_token',
  'dial_remove_corruption',
  'dial_remove_world_token',
  'upgrade_choice',
  'world_choice',
  'world_card_effect',
  'hero_removal',
  'corruption_harvest_choice',
  'card_on_play_choice',
  'forced_discard',
]);

export const MCTS_ACTION_KINDS: ReadonlySet<string> = new Set([
  'summoning_action',
  ...MCTS_SUBACTION_KINDS,
]);

// ─── Configuration ────────────────────────────────────────────────────────────

export interface MctsOptions {
  /** Maximum number of MCTS iterations (default 500). */
  iterations?: number;
  /** Maximum wall-clock time in milliseconds (default 1000). */
  timeMs?: number;
  /** UCB1 exploration constant (default √2 ≈ 1.414). */
  explorationC?: number;
  /**
   * Node-local min-max Q normalization for PUCT (MuZero-style). When set,
   * each AZ-style selection rescales the acting power's child Qs to [0,1]
   * using the min/max over visited siblings (span floored at this value), so
   * the exploration constant is independent of how compressed a power's
   * value head is. Defaults to DEFAULT_Q_NORM_MIN_SPAN; 0 = off (raw Q).
   */
  normalizeQMinSpan?: number;
  /**
   * Determinized search (hidden information + chance). 0 = search the true
   * state (sees every hand, deck order and the real future dice). K >= 1 =
   * run K independent trees, each on its own determinization of what
   * `forPower` cannot know (fresh dice seed, opponents' hands re-dealt from
   * hand+deck, every deck and the world deck shuffled), splitting the
   * iteration/time budget evenly, then merge root statistics.
   */
  determinizations?: number;
  /**
   * Single-Observer Information Set MCTS (SO-IS-MCTS). When true, runs ONE
   * shared tree for the full `iterations` budget instead of splitting into K
   * separate trees; each iteration samples a fresh determinization of hidden
   * hands/decks/dice, descends only through actions legal in that world, and
   * uses per-child availability counts in PUCT. Same fairness as K-way
   * determinization with K× deeper search.
   */
  sharedTreeDeterminize?: boolean;
  /**
   * Round-end leaf evaluation. When > 0, a leaf reached during the summoning
   * phase is fast-forwarded: every remaining player passes, the engine
   * resolves battle / corruption / end phase (and the next world + draw
   * phase), and the value head scores the next round's first summoning
   * decision. Leaf value = (1 - blend) * value-now + blend * value-after.
   * Card and figure effects then reach the search through the rules engine
   * instead of having to be predicted by the value head. 0 = off.
   */
  roundEndBlend?: number;
  /**
   * With roundEndBlend: how many summoning actions the fast-forward plays
   * (each acting power's top policy choice) before everyone passes. 0 =
   * pure pass-out.
   */
  roundEndPolicyActions?: number;
  /** Override rollout depth. 0 = pure value head at leaf (no rollout). */
  rolloutDepth?: number;
  /**
   * Whether rollouts should sample summoning actions from the policy head
   * instead of biased-random. Modes:
   *   'off' (default): biased-random via sampleLegalSummoningAction
   *   'all': every acting power uses its policy head
   *   'tenzen': only when tenzen is acting
   *   'except-tenzen': only when non-tenzen powers are acting
   * Falls back to biased-random if the policy head isn't loaded.
   */
  rolloutPolicy?: 'off' | 'all' | 'tenzen' | 'except-tenzen';
  /**
   * Dirichlet noise on root priors (AlphaZero-style training exploration).
   * Blends (1-weight)·P(a) + weight·Dir(alpha) per root, so MCTS still picks
   * sensible actions but is encouraged to explore non-top-prior lines.
   * Omit at inference; enable only in collection.
   */
  dirichletNoise?: { alpha: number; weight: number };
  /**
   * Root-only forced playouts for Dirichlet-noised actions. Enabled by
   * default when dirichletNoise is present; set false to restore plain PUCT.
   *
   * Quotas are derived from the sampled Dirichlet mass, so only actions that
   * the root noise actually highlighted receive forced visits. These visits
   * are used for search, then subtracted from non-best moves in the policy
   * target returned by runMctsWithStats.
   */
  forcedPlayouts?: false | {
    /** Multiplier on sqrt(iterations) * noisePrior. Default 2.0. */
    factor?: number;
    /** Hard cap per root action. Default 16. */
    maxVisits?: number;
    /** Ignore tiny noise draws below this action-level mass. Default 0.002. */
    minNoisePrior?: number;
  };
  /**
   * Auxiliary "suppress xarm" reward shaping at MCTS selection. When > 0 and
   * the acting power is non-xarm, the exploitation term becomes
   *   Q = own_avg_progress - xarmSuppression * xarm_avg_progress
   * instead of the pure own-progress MaxN value. Biases non-xarm play toward
   * lines that retard xarm's dial in addition to advancing the actor's own
   * VP, breaking the xarm-clock attractor that pure MaxN converges to. Value
   * head training is unaffected (still trains on true per-power progress) —
   * the shaped policy comes purely from biased visit distributions. Anneal
   * to 0 once non-xarm powers have learned defensive play.
   */
  xarmSuppression?: number;
  /**
   * Optional collection-time leaf shaping that rewards building regions toward
   * ruination before they are already urgent. This is intentionally small and
   * relative across powers: it nudges round-2/3 setup toward concentrated
   * corruption without changing terminal scores.
   */
  ruinPressureLambda?: number;
  /** Apply ruinPressureLambda only through this round. Default: all rounds. */
  ruinPressureMaxRound?: number;
  /** Probe-only: record the root child backed up for the first N iterations. */
  traceIterations?: number;
}

// Iteration cap is effectively only a safety net — time cap governs in
// practice. Set high enough that fast searches (shallow trees, no rollout)
// don't artificially bottleneck.
const DEFAULT_ITERATIONS = 100000;
const DEFAULT_TIME_MS = 400;
const DEFAULT_EXPLORATION_C = Math.SQRT2;
// Node-local min-max Q normalization (see MctsOptions.normalizeQMinSpan).
// Sep 25 2026 paired-seed bench (~100 games/arm, one power switched on,
// others off): positive for all four powers — xarm +9.6pp win, gormen +5.2 VP
// (3.3 sigma), tenzen +1.5 VP, lasha +0.8 VP. Raw g/t/l value spreads (~0.06-0.08)
// under relative targets produce sibling Q spans of ~0.01-0.025, which a 0.05
// floor still crushes by 2-3x; lowering to 0.015 restores full PUCT exploitation.
const DEFAULT_Q_NORM_MIN_SPAN = 0.015;
// Determinized search by default. Until Sep 25 2026 search ran on the true
// state: it saw every opponent's hand, all deck orders and the real future
// dice (dice are f(rngSeed, actionCount)), so move values for anything
// touching battle were single clairvoyant samples — and the browser bot saw
// the human's hand. Paired-seed bench, one power fair vs 3 clairvoyant:
// K=1 worst (xarm -15pp, lasha -19pp), K=4 best of the fair variants
// (xarm -3.5pp, lasha -14pp), K=8 ~K=4. Set 0 for the legacy true-state search.
const DEFAULT_DETERMINIZATIONS = 4;
// Round-end leaf evaluation (MctsOptions.roundEndBlend). Sep 26 2026 paired
// bench, 152 games/arm, one power switched on: blend 0.5 won for all four —
// xarm +5.9pp/+1.8VP, gormen +5.9pp/+3.0VP, tenzen +2.6pp/+3.1VP, lasha
// +7.9pp/+2.6VP — and cut no-payoff fighter summons (xarm 43->39%, gormen
// 21->16%, tenzen 27->20%). Blend 1.0 was weaker. Costs ~1.6x time per move.
const DEFAULT_ROUND_END_BLEND = 0.5;
const DEFAULT_ROUND_END_POLICY_ACTIONS = 0;
const DEFAULT_FORCED_PLAYOUT_FACTOR = 2.0;
const DEFAULT_FORCED_PLAYOUT_MAX = 16;
const DEFAULT_FORCED_PLAYOUT_MIN_NOISE = 0.002;

interface RootPriorInfo {
  priors: (action: Action) => number;
  /** Priors before Dirichlet noise (what the policy head actually said). */
  cleanPriors: (action: Action) => number;
  noisePriors: ((action: Action) => number) | null;
}

/**
 * Build a "lookup the policy prior for this child action" function from the
 * model's policy head output. Returns null if there's no policy head loaded.
 *
 * The priors are normalized so the sum over LEGAL children equals 1.0 (we
 * renormalize over the actions actually in the pruned root set, not the full
 * 298-slot output, so the priors sum cleanly within the search space).
 */
function makeRootPriors(
  state: GameState,
  forPower: Power,
  rootActions: Action[],
): ((action: Action) => number) | null {
  const raw = policyForState(state, forPower);
  if (raw === null) return null;
  return makeRootPriorInfoFromRaw(raw, state, rootActions, forPower)?.priors ?? null;
}

// Reusable scratch buffers for makeRootPriorInfoFromRaw / makeChildPriors.
const _priorSlotCount = new Int16Array(541);
const _priorUsedSlots = new Int16Array(541);
let _priorActSlots = new Int16Array(256);

function makePriorMapFromRaw(
  raw: Float32Array,
  state: GameState,
  actions: Action[],
): ((action: Action) => number) | null {
  const N = actions.length;
  if (N === 0) return null;
  const actionDim = raw.length;
  if (_priorActSlots.length < N) _priorActSlots = new Int16Array(N * 2);

  let usedLen = 0;
  let totalForLegal = 0;
  for (let i = 0; i < N; i++) {
    const idx = canonicalActionIndexForDim(actions[i]!, state, actionDim);
    if (idx >= 0 && idx < actionDim) {
      _priorActSlots[i] = idx;
      const prev = _priorSlotCount[idx]!;
      if (prev === 0) {
        _priorUsedSlots[usedLen++] = idx;
        totalForLegal += raw[idx]!;
      }
      _priorSlotCount[idx] = prev + 1;
    } else {
      _priorActSlots[i] = -1;
    }
  }
  if (totalForLegal <= 0) {
    for (let u = 0; u < usedLen; u++) _priorSlotCount[_priorUsedSlots[u]!] = 0;
    return null;
  }

  const invTotal = 1 / totalForLegal;
  const invN = 1 / N;
  let finalTotal = 0;
  const actionPriors = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const idx = _priorActSlots[i]!;
    const p = idx >= 0 ? (raw[idx]! * invTotal) / _priorSlotCount[idx]! : invN;
    actionPriors[i] = p;
    finalTotal += p;
  }
  for (let u = 0; u < usedLen; u++) _priorSlotCount[_priorUsedSlots[u]!] = 0;

  const invFinal = finalTotal > 0 ? 1 / finalTotal : 1;
  const priorByAction = new Map<Action, number>();
  for (let i = 0; i < N; i++) {
    priorByAction.set(actions[i]!, actionPriors[i]! * invFinal);
  }
  return (action: Action) => priorByAction.get(action) ?? invN;
}

function makeRootPriorInfoFromRaw(
  raw: Float32Array,
  state: GameState,
  rootActions: Action[],
  _forPower?: Power,
  dirichlet?: { alpha: number; weight: number },
): RootPriorInfo | null {
  // 1. Per-slot raw policy mass. Dispatch canonical indexing by raw.length so
  // legacy 298-slot models and v2 541-slot models can coexist in the same game.
  const N = rootActions.length;
  const actionDim = raw.length;
  if (_priorActSlots.length < N) _priorActSlots = new Int16Array(Math.max(N * 2, 256));

  let usedLen = 0;
  let totalForLegal = 0;
  for (let i = 0; i < N; i++) {
    const idx = canonicalActionIndexForDim(rootActions[i]!, state, actionDim);
    if (idx >= 0 && idx < actionDim) {
      _priorActSlots[i] = idx;
      const prev = _priorSlotCount[idx]!;
      if (prev === 0) {
        _priorUsedSlots[usedLen++] = idx;
        totalForLegal += raw[idx]!;
      }
      _priorSlotCount[idx] = prev + 1;
    } else {
      _priorActSlots[i] = -1;
    }
  }
  if (totalForLegal <= 0) {
    for (let u = 0; u < usedLen; u++) _priorSlotCount[_priorUsedSlots[u]!] = 0;
    return null;
  }

  // 2. Per-action raw prior.
  const invTotal = 1 / totalForLegal;
  const invN = N > 0 ? 1 / N : 0;
  const actionPriors = new Array<number>(N);
  const noisePriors = dirichlet && N > 0 ? new Array<number>(N).fill(0) : null;
  for (let i = 0; i < N; i++) {
    const idx = _priorActSlots[i]!;
    actionPriors[i] = idx >= 0 ? (raw[idx]! * invTotal) / _priorSlotCount[idx]! : invN;
  }
  for (let u = 0; u < usedLen; u++) _priorSlotCount[_priorUsedSlots[u]!] = 0;

  const cleanPriors = actionPriors.slice();
  // 3. Dirichlet noise per legal action
  if (dirichlet && N > 0) {
    const gammas = new Array<number>(N);
    let gtotal = 0;
    for (let i = 0; i < N; i++) { gammas[i] = sampleGamma(dirichlet.alpha); gtotal += gammas[i]!; }
    if (gtotal <= 0) gtotal = 1;
    const w = dirichlet.weight;
    for (let i = 0; i < N; i++) {
      const noisePrior = gammas[i]! / gtotal;
      noisePriors![i] = noisePrior;
      actionPriors[i] = (1 - w) * actionPriors[i]! + w * noisePrior;
    }
  }

  // 5. Renormalise so total mass = 1.
  let finalTotal = 0;
  for (let i = 0; i < N; i++) finalTotal += actionPriors[i]!;
  if (finalTotal > 0) {
    const invFinal = 1 / finalTotal;
    for (let i = 0; i < N; i++) actionPriors[i] = actionPriors[i]! * invFinal;
  }

  // 6. Build per-action lookup.
  const priorByAction = new Map<Action, number>();
  for (let i = 0; i < N; i++) priorByAction.set(rootActions[i]!, actionPriors[i]!);
  const noiseByAction = new Map<Action, number>();
  if (noisePriors) {
    for (let i = 0; i < N; i++) noiseByAction.set(rootActions[i]!, noisePriors[i]!);
  }

  const cleanByAction = new Map<Action, number>();
  for (let i = 0; i < N; i++) cleanByAction.set(rootActions[i]!, cleanPriors[i]!);
  return {
    priors: (action: Action) => priorByAction.get(action) ?? invN,
    cleanPriors: (action: Action) => cleanByAction.get(action) ?? invN,
    noisePriors: noisePriors
      ? (action: Action) => noiseByAction.get(action) ?? 0
      : null,
  };
}

function makeChildPriors(
  state: GameState,
  actions: Action[],
  rawPolicy?: Float32Array | null,
): ((action: Action) => number) | null {
  if (state.pendingAction === null || actions.length === 0) return null;
  const actingPower = state.pendingAction.waitingFor;
  const raw = rawPolicy !== undefined ? rawPolicy : policyForState(state, actingPower);
  if (raw === null) return null;
  return makePriorMapFromRaw(raw, state, actions);
}

function makeForcedRootVisits(
  noisePriors: ((action: Action) => number) | null,
  maxIterations: number,
  options?: MctsOptions,
  treeDivisor: number = 1,
): ((action: Action) => number) | null {
  if (!noisePriors || options?.forcedPlayouts === false) return null;

  const cfg = options?.forcedPlayouts && typeof options.forcedPlayouts === 'object'
    ? options.forcedPlayouts
    : {};
  const factor = cfg.factor ?? DEFAULT_FORCED_PLAYOUT_FACTOR;
  const maxVisits = cfg.maxVisits ?? DEFAULT_FORCED_PLAYOUT_MAX;
  const minNoisePrior = cfg.minNoisePrior ?? DEFAULT_FORCED_PLAYOUT_MIN_NOISE;
  const budgetScale = Math.sqrt(Math.max(1, maxIterations));
  const div = Math.max(1, treeDivisor);

  return (action: Action): number => {
    const noisePrior = noisePriors(action);
    if (!(noisePrior >= minNoisePrior) || factor <= 0 || maxVisits <= 0) return 0;
    const totalQuota = Math.min(maxVisits, Math.floor(factor * budgetScale * noisePrior));
    if (totalQuota < 2) return 0;
    const perTreeQuota = Math.floor(totalQuota / div);
    return perTreeQuota >= 1 ? perTreeQuota : 0;
  };
}

// Standard normal via Box-Muller. Accepts Math.random() as a source.
function sampleStandardNormal(): number {
  const u1 = Math.max(1e-10, Math.random());
  const u2 = Math.random();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

// Gamma(alpha, 1). Marsaglia-Tsang for alpha >= 1; recursion for alpha < 1.
// Used only at root priors in collection, so Math.random is fine — no need
// for a seeded RNG (training noise, not replay-critical).
function sampleGamma(alpha: number): number {
  if (alpha < 1) {
    return sampleGamma(alpha + 1) * Math.pow(Math.max(1e-10, Math.random()), 1 / alpha);
  }
  const d = alpha - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  while (true) {
    let x: number;
    let v: number;
    do {
      x = sampleStandardNormal();
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = Math.random();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

/**
 * Adaptive minimum rollout depth (passed as `minDepth` to rollout()).
 *
 * The rollout exits as soon as the round number changes AND minDepth has
 * been reached. So minDepth is a *floor*: rollouts won't bail before this
 * many plies even if something causes early exit conditions.
 *
 * In normal play, a round takes ~40-60 plies to traverse (summoning + battle
 * + corruption + end), so the round-change exit fires well after the floor.
 * The floor matters mainly when the game ends mid-round.
 */
function rolloutDepthForRound(round: number): number {
  if (round <= 1) return 35;
  if (round <= 2) return 28;
  if (round <= 3) return 20;
  if (round <= 5) return 14;
  return 10;
}

// Probability of picking a non-pass action when one is available in rollouts.
// 1.0 = never voluntarily pass. Previously 0.92 (~8% random pass per turn).
// Random passing cut card-play rollouts short: Siphon +1 PP would never get
// spent because rollouts passed before converting PP → figures. This made
// the value head score card plays artificially low — probe-card-value.ts
// showed Siphon: post-card rollout had 1.82 avg figures vs 2.40 for summon,
// because random-pass kept ending the Siphon trajectory before its PP was
// used. Skilled play never passes with resources available.
const ROLLOUT_AGGRESSION = 1.0;
const ALL_POWERS: Power[] = ['xarm', 'gormen', 'tenzen', 'lasha'];

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Internal: run Paranoid MCTS and return the root tree node + meta. Shared by
 * runMcts / runMctsWithStats / probeMctsSearch — the wrappers extract whatever
 * subset they need.
 *
 * Paranoid strategy: the AI maximises its own score; every other player is
 * treated as a single adversary minimising the AI's score.
 *
 * Two return shapes:
 *   - `forced: true` when filterPointlessActions reduces the root to one legal
 *     action — no search runs, the wrapper returns that action directly.
 *   - `forced: false` when the search executed; `root` is the populated tree.
 */
type MctsRunResult =
  | { forced: true; action: Action }
  | {
      forced: false;
      root: MctsNode;
      legalRoot: Action[];
      priors: ((a: Action) => number) | null;
      cleanPriors: ((a: Action) => number) | null;
      forcedRootVisits: ((a: Action) => number) | null;
      forcedVisitsSpent: Map<Action, number>;
      usePuct: boolean;
      iteration: number;
      elapsed: number;
      hitTimeCap: boolean;
      hitIterCap: boolean;
      sumLeafDepth: number;
      leafCount: number;
      maxDepth: number;
      rootTrace: Array<{ iteration: number; action: Action; leafDepth: number; score: number; path: Action[] }>;
    };

function runMctsCore(
  state: GameState,
  forPower: Power,
  options?: MctsOptions,
): MctsRunResult {
  const maxIterations = options?.iterations ?? DEFAULT_ITERATIONS;
  const maxTimeMs = options?.timeMs ?? DEFAULT_TIME_MS;
  const explorationC = options?.explorationC ?? DEFAULT_EXPLORATION_C;

  // For battle_hit_assignment, use a richer per-(power, class) enumeration
  // instead of the engine's 3 hand-picked strategies. This gives MCTS the
  // ability to discriminate between "kill 2 cultists" vs "kill 1 warrior"
  // vs "kill mixed" — the granularity the value model needs to compare.
  let legalRootRaw: Action[];
  if (state.pendingAction?.actionKind === 'battle_hit_assignment') {
    legalRootRaw = enumerateKillActions(state, forPower);
  } else {
    legalRootRaw = getLegalActions(state, forPower);
  }
  if (legalRootRaw.length === 0) {
    throw new Error(`runMcts: no legal actions for ${forPower}`);
  }

  // Strip card plays whose preconditions can't fire (Hollow Pact in empty
  // region, Ritual Death without own figures, etc). Always keeps at least pass
  // and any non-card actions.
  const legalRoot = filterPointlessActions(state, legalRootRaw);

  if (legalRoot.length === 1) {
    return { forced: true, action: legalRoot[0]! };
  }

  // Policy head guides PUCT to focus search across the full legal-action space.
  const rawPolicy = policyForState(state, forPower);
  const rootPriorInfo = rawPolicy !== null
    ? makeRootPriorInfoFromRaw(rawPolicy, state, legalRoot, forPower, options?.dirichletNoise)
    : null;
  const priors = rootPriorInfo?.priors ?? null;
  const cleanPriors = rootPriorInfo?.cleanPriors ?? null;
  const usePuct = priors !== null;

  // Default to r0 (-1, skip rollout) when a per-power model is loaded —
  // matches the all-r0 training regime that produced the tenzen breakout.
  // Without a model, fall back to biased-random rollout with the adaptive
  // min-depth floor. Caller can override via options.rolloutDepth.
  const rolloutDepth = options?.rolloutDepth ?? (
    modelForPowerLoaded(forPower) ? -1 : rolloutDepthForRound(state.round)
  );
  const t0 = Date.now();
  if (options?.sharedTreeDeterminize) {
    const forcedRootVisits = makeForcedRootVisits(rootPriorInfo?.noisePriors ?? null, maxIterations, options, 1);
    const root = createNode(state, null, null, null, forPower, [...legalRoot]);
    root.childPriors = priors;
    const r = searchSharedIsMcts(root, state, forPower, legalRoot, maxIterations, t0 + maxTimeMs, explorationC, usePuct, forcedRootVisits, rolloutDepth, options);
    return {
      forced: false, root, legalRoot, priors, cleanPriors, forcedRootVisits, forcedVisitsSpent: r.forcedVisitsSpent, usePuct,
      iteration: r.iteration, elapsed: Date.now() - t0,
      hitTimeCap: r.iteration < maxIterations, hitIterCap: r.iteration >= maxIterations,
      sumLeafDepth: r.sumLeafDepth, leafCount: r.leafCount, maxDepth: r.maxDepth, rootTrace: r.rootTrace,
    };
  }
  const K = Math.max(0, Math.floor(options?.determinizations ?? DEFAULT_DETERMINIZATIONS));
  if (K === 0) {
    const forcedRootVisits = makeForcedRootVisits(rootPriorInfo?.noisePriors ?? null, maxIterations, options, 1);
    const root = createNode(state, null, null, null, forPower, [...legalRoot]);
    root.childPriors = priors;
    const r = searchTree(root, forPower, maxIterations, t0 + maxTimeMs, explorationC, usePuct, forcedRootVisits, rolloutDepth, options);
    return {
      forced: false, root, legalRoot, priors, cleanPriors, forcedRootVisits, forcedVisitsSpent: r.forcedVisitsSpent, usePuct,
      iteration: r.iteration, elapsed: Date.now() - t0,
      hitTimeCap: r.iteration < maxIterations, hitIterCap: r.iteration >= maxIterations,
      sumLeafDepth: r.sumLeafDepth, leafCount: r.leafCount, maxDepth: r.maxDepth, rootTrace: r.rootTrace,
    };
  }

  // Determinized: K trees over sampled hidden info + dice, same root actions
  // (the mover's own options don't depend on anything hidden from it).
  const perTree = Math.max(1, Math.floor(maxIterations / K));
  const perTreeForced = makeForcedRootVisits(rootPriorInfo?.noisePriors ?? null, maxIterations, options, K);
  const detSeed = ((state.rngSeed ^ Math.imul(state.actionCount + 1, 2654435761)) >>> 0) || 1;
  const rng = makeRng(detSeed);
  const trees: MctsNode[] = [];
  const totalForcedSpent = new Map<Action, number>();
  let iteration = 0, sumLeafDepth = 0, leafCount = 0, maxDepth = 0;
  let rootTrace: Array<{ iteration: number; action: Action; leafDepth: number; score: number; path: Action[] }> = [];
  for (let k = 0; k < K; k++) {
    const det = determinizeForViewer(state, forPower, rng);
    const tree = createNode(det, null, null, null, forPower, [...legalRoot]);
    tree.childPriors = priors;
    const r = searchTree(tree, forPower, perTree, t0 + (maxTimeMs * (k + 1)) / K, explorationC, usePuct, perTreeForced, rolloutDepth, options);
    trees.push(tree);
    for (const [act, cnt] of r.forcedVisitsSpent.entries()) {
      totalForcedSpent.set(act, (totalForcedSpent.get(act) ?? 0) + cnt);
    }
    iteration += r.iteration; sumLeafDepth += r.sumLeafDepth; leafCount += r.leafCount;
    if (r.maxDepth > maxDepth) maxDepth = r.maxDepth;
    if (k === 0) rootTrace = r.rootTrace;
  }
  const root = mergeRoots(state, forPower, legalRoot, trees, priors);
  const forcedRootVisits = perTreeForced ? (a: Action) => K * perTreeForced(a) : null;
  return {
    forced: false, root, legalRoot, priors, cleanPriors, forcedRootVisits, forcedVisitsSpent: totalForcedSpent, usePuct,
    iteration, elapsed: Date.now() - t0,
    hitTimeCap: iteration < perTree * K, hitIterCap: iteration >= perTree * K,
    sumLeafDepth, leafCount, maxDepth, rootTrace,
  };
}

interface TreeSearchResult {
  iteration: number;
  sumLeafDepth: number;
  leafCount: number;
  maxDepth: number;
  rootTrace: Array<{ iteration: number; action: Action; leafDepth: number; score: number; path: Action[] }>;
  forcedVisitsSpent: Map<Action, number>;
}

/** Run MCTS iterations on one tree until the iteration or time cap. */
function searchTree(
  root: MctsNode,
  forPower: Power,
  maxIterations: number,
  deadline: number,
  explorationC: number,
  usePuct: boolean,
  forcedRootVisits: ((a: Action) => number) | null,
  rolloutDepth: number,
  options?: MctsOptions,
): TreeSearchResult {
  const state = root.state;
  let iteration = 0;
  let sumLeafDepth = 0;
  let leafCount = 0;
  let maxDepth = 0;
  const rootTrace: Array<{ iteration: number; action: Action; leafDepth: number; score: number; path: Action[] }> = [];
  const forcedVisitsSpent = new Map<Action, number>();

  while (iteration < maxIterations && Date.now() < deadline) {
    const forcedActionOut: { action: Action | null } = { action: null };
    const selected = select(
      root,
      explorationC,
      usePuct,
      options?.xarmSuppression ?? 0,
      forcedRootVisits,
      options?.normalizeQMinSpan ?? DEFAULT_Q_NORM_MIN_SPAN,
      forcedActionOut,
    );
    const expanded = expand(selected, forPower, rolloutDepth < 0);
    if (forcedActionOut.action !== null) {
      forcedVisitsSpent.set(forcedActionOut.action, (forcedVisitsSpent.get(forcedActionOut.action) ?? 0) + 1);
    }
    // Track depth so probeMctsSearch can report tree shape. Cheap (one
    // pointer walk per iter); always-on rather than conditional.
    let depth = 0;
    let n: MctsNode | null = expanded;
    while (n && n.parent !== null) { depth += 1; n = n.parent; }
    sumLeafDepth += depth;
    leafCount += 1;
    if (depth > maxDepth) maxDepth = depth;
    const blend = options?.roundEndBlend ?? DEFAULT_ROUND_END_BLEND;
    if (blend > 0 && expanded.leafScores !== null && !expanded.roundEndApplied) {
      expanded.roundEndApplied = true;
      const effBlend = effectiveRoundEndBlend(expanded.state, blend);
      if (effBlend > 0) {
        const resolved = fastForwardRound(expanded.state, options?.roundEndPolicyActions ?? DEFAULT_ROUND_END_POLICY_ACTIONS);
        if (resolved !== null) {
          const after = isTerminal(resolved) ? terminalScores(resolved) : evaluateAllPowers(resolved);
          for (const p of ALL_POWERS) {
            expanded.leafScores[p] = (1 - effBlend) * expanded.leafScores[p] + effBlend * after[p];
          }
        }
      }
    }
    const baseScore = expanded.leafScores
      ?? rollout(expanded.state, forPower, state.rngSeed + iteration, rolloutDepth, options?.rolloutPolicy ?? 'off');
    const score = shapeScoresWithRuinPressure(expanded.state, baseScore, options);
    if (iteration < (options?.traceIterations ?? 0)) {
      let rootChild: MctsNode | null = expanded;
      while (rootChild.parent !== null && rootChild.parent.parent !== null) rootChild = rootChild.parent;
      if (rootChild.parent === root && rootChild.action !== null) {
        const path: Action[] = [];
        let cursor: MctsNode | null = expanded;
        while (cursor !== null && cursor.parent !== null) {
          if (cursor.action !== null) path.push(cursor.action);
          cursor = cursor.parent;
        }
        path.reverse();
        rootTrace.push({ iteration: iteration + 1, action: rootChild.action, leafDepth: depth, score: score[forPower], path });
      }
    }
    backpropagate(expanded, score);
    iteration += 1;
  }
  return { iteration, sumLeafDepth, leafCount, maxDepth, rootTrace, forcedVisitsSpent };
}

function isMctsActionKey(a: Action): string {
  if (a.kind === 'summoning_pass') return `P:${a.power}`;
  if (a.kind === 'summoning_summon_figure') return `S:${a.power}:${a.followerId}:${a.toRegion}:${a.carry ?? ''}`;
  if (a.kind === 'summoning_play_card') {
    const ch = a.onPlayChoice ? `:${JSON.stringify(a.onPlayChoice)}` : '';
    return `C:${a.power}:${a.cardId}:${a.toRegion}:${a.slotIndex}${ch}`;
  }
  return JSON.stringify(a);
}

/**
 * Single-Observer IS-MCTS: one shared tree for the full iteration budget.
 * Each simulation samples a fresh determinization of hidden info + dice,
 * descends through actions legal in that determinization using availability-
 * weighted PUCT, expands one untried legal action, evaluates the leaf (with
 * roundEndBlend under that determinization's dice), and backpropagates.
 */
function searchSharedIsMcts(
  root: MctsNode,
  rootState: GameState,
  forPower: Power,
  legalRoot: Action[],
  maxIterations: number,
  deadline: number,
  explorationC: number,
  usePuct: boolean,
  forcedRootVisits: ((a: Action) => number) | null,
  rolloutDepth: number,
  options?: MctsOptions,
): TreeSearchResult {
  const detSeed = ((rootState.rngSeed ^ Math.imul(rootState.actionCount + 1, 2654435761)) >>> 0) || 1;
  const rng = makeRng(detSeed);
  const xarmSup = options?.xarmSuppression ?? 0;
  const normMinSpan = options?.normalizeQMinSpan ?? DEFAULT_Q_NORM_MIN_SPAN;
  const blend = options?.roundEndBlend ?? DEFAULT_ROUND_END_BLEND;
  const repActions = options?.roundEndPolicyActions ?? DEFAULT_ROUND_END_POLICY_ACTIONS;

  const childrenByKey = new WeakMap<MctsNode, Map<string, MctsNode>>();
  const availCount = new WeakMap<MctsNode, number>();
  const cachedRawPolicy = new WeakMap<MctsNode, Map<string, Float32Array | null>>();
  const forcedVisitsSpent = new Map<Action, number>();
  childrenByKey.set(root, new Map());

  const rootByKey = new Map<string, Action>();
  for (const a of legalRoot) rootByKey.set(isMctsActionKey(a), a);

  let iteration = 0;
  let sumLeafDepth = 0;
  let leafCount = 0;
  let maxDepth = 0;
  const rootTrace: Array<{ iteration: number; action: Action; leafDepth: number; score: number; path: Action[] }> = [];

  while (iteration < maxIterations && Date.now() < deadline) {
    let curState = determinizeForViewer(rootState, forPower, rng);
    let curNode = root;
    let depth = 0;
    let expandedNode: MctsNode | null = null;
    let leafScores: Record<Power, number> | null = null;

    while (!isTerminal(curState)) {
      if (curState.pendingAction === null) break;
      const legal = curNode === root ? legalRoot : getChildUntriedActions(curState);
      if (legal.length === 0) break;

      let childMap = childrenByKey.get(curNode);
      if (!childMap) {
        childMap = new Map();
        childrenByKey.set(curNode, childMap);
      }

      // Compute normalized priors over legal actions in THIS determinization (per-node!).
      let priorFn: ((a: Action) => number) | null = null;
      if (curNode === root) {
        priorFn = root.childPriors;
      } else if (curState.pendingAction.actionKind === 'summoning_action') {
        const waiting = curState.pendingAction.waitingFor;
        const handKey = `${waiting}|${curState.powers[waiting]?.hand.join(',') ?? ''}`;
        let nodeCache = cachedRawPolicy.get(curNode);
        if (!nodeCache) {
          nodeCache = new Map();
          cachedRawPolicy.set(curNode, nodeCache);
        }
        let rawPol = nodeCache.get(handKey);
        if (rawPol === undefined) {
          rawPol = policyForState(curState, waiting);
          nodeCache.set(handKey, rawPol);
        }
        if (rawPol !== null) {
          priorFn = makePriorMapFromRaw(rawPol, curState, legal);
        }
      }
      const nodeUsePuct = priorFn !== null;

      // Forced root playouts (same as standard search, incrementing availCount fairly).
      if (curNode === root && forcedRootVisits && modelForPowerLoaded(forPower)) {
        let forcedChild: MctsNode | null = null;
        let forcedUntried: Action | null = null;
        let bestDef = 0;
        let bestQuota = 0;
        for (const a of legal) {
          const q = forcedRootVisits(a);
          if (q <= 0) continue;
          const existing = childMap.get(isMctsActionKey(a));
          const def = existing ? q - existing.visits : q;
          if (def > bestDef || (def === bestDef && q > bestQuota)) {
            bestDef = def; bestQuota = q;
            forcedChild = existing ?? null;
            forcedUntried = existing ? null : a;
          }
        }
        if (bestDef > 0) {
          // Increment availability for all existing legal root children so forced
          // probes don't skew relative availCount after quotas finish.
          for (const a of legal) {
            const ex = childMap.get(isMctsActionKey(a));
            if (ex) availCount.set(ex, (availCount.get(ex) ?? 0) + 1);
          }
          if (forcedUntried !== null) {
            try {
              const nextState = applyAction(curState, forcedUntried).state;
              const childPrior = priorFn ? priorFn(forcedUntried) : 1 / legal.length;
              const child = createNode(nextState, forcedUntried, forcedUntried.power, curNode, forPower, [], childPrior);
              curNode.children.push(child);
              childMap.set(isMctsActionKey(forcedUntried), child);
              availCount.set(child, 1);
              forcedVisitsSpent.set(forcedUntried, (forcedVisitsSpent.get(forcedUntried) ?? 0) + 1);
              curState = nextState;
              expandedNode = child;
              depth += 1;
            } catch {
              expandedNode = curNode;
            }
            break;
          } else if (forcedChild !== null && forcedChild.action !== null) {
            try {
              curState = applyAction(curState, forcedChild.action).state;
              forcedVisitsSpent.set(forcedChild.action, (forcedVisitsSpent.get(forcedChild.action) ?? 0) + 1);
              curNode = forcedChild;
              depth += 1;
              continue;
            } catch {
              expandedNode = curNode;
              break;
            }
          }
        }
      }

      // Partition legal actions into available children vs untried actions.
      const availPairs: Array<{ child: MctsNode; action: Action }> = [];
      const untried: Action[] = [];
      for (const a of legal) {
        const existing = childMap.get(isMctsActionKey(a));
        if (existing) {
          availCount.set(existing, (availCount.get(existing) ?? 0) + 1);
          availPairs.push({ child: existing, action: a });
        } else {
          untried.push(a);
        }
      }

      // Min-max Q bounds across available visited children (used by both PUCT and UCB1).
      let bounds: QBounds = null;
      if (normMinSpan > 0 && availPairs.length >= 2) {
        let lo = Infinity, hi = -Infinity, nv = 0;
        for (const { child } of availPairs) {
          if (child.visits === 0) continue;
          const acting = (child.action?.power ?? child.forPower) as Power;
          const own = child.totalScores[acting] / child.visits;
          const q = (xarmSup > 0 && acting !== 'xarm') ? own - xarmSup * (child.totalScores.xarm / child.visits) : own;
          if (q < lo) lo = q;
          if (q > hi) hi = q;
          nv++;
        }
        if (nv >= 2) {
          const span = Math.max(hi - lo, normMinSpan);
          bounds = { lo: lo - (span - (hi - lo)) / 2, span };
        }
      }

      const fallbackPrior = 1 / legal.length;
      const ucb1C = explorationC * 0.5;
      let bestChildPair: { child: MctsNode; action: Action } | null = null;
      let bestChildScore = -Infinity;
      let totalAvailVisits = 0;
      for (const pair of availPairs) totalAvailVisits += Math.max(1, availCount.get(pair.child) ?? 1);
      const meanAvail = availPairs.length > 0 ? totalAvailVisits / availPairs.length : Math.max(1, curNode.visits);
      for (const pair of availPairs) {
        const child = pair.child;
        const p = priorFn ? priorFn(pair.action) : fallbackPrior;
        const av = Math.max(1, availCount.get(child) ?? curNode.visits);
        let s: number;
        if (nodeUsePuct) {
          const acting = (child.action?.power ?? child.forPower) as Power;
          const rawQ = child.visits > 0
            ? ((xarmSup > 0 && acting !== 'xarm')
              ? (child.totalScores[acting] - xarmSup * child.totalScores.xarm) / child.visits
              : child.totalScores[acting] / child.visits)
            : 0.5;
          const expQ = bounds === null ? rawQ : Math.min(1, Math.max(0, (rawQ - bounds.lo) / bounds.span));
          s = expQ + explorationC * p * Math.sqrt(av) / (1 + child.visits);
        } else {
          s = ucb1(child, ucb1C, xarmSup, bounds, av);
        }
        if (s > bestChildScore) { bestChildScore = s; bestChildPair = pair; }
      }

      let bestUntried: Action | null = null;
      let bestUntriedScore = -Infinity;
      for (const a of untried) {
        const p = priorFn ? priorFn(a) : fallbackPrior;
        const s = nodeUsePuct
          ? puctForUntriedAction(curNode, a, p, explorationC, xarmSup, bounds, normMinSpan, meanAvail)
          : Infinity;
        if (s > bestUntriedScore) { bestUntriedScore = s; bestUntried = a; }
      }

      if (bestUntried !== null && bestUntriedScore >= bestChildScore) {
        try {
          const nextState = applyAction(curState, bestUntried).state;
          const childPrior = priorFn ? priorFn(bestUntried) : fallbackPrior;
          const canonicalAction = curNode === root ? (rootByKey.get(isMctsActionKey(bestUntried)) ?? bestUntried) : bestUntried;
          const child = createNode(nextState, canonicalAction, canonicalAction.power, curNode, forPower, [], childPrior);
          curNode.children.push(child);
          childMap.set(isMctsActionKey(bestUntried), child);
          availCount.set(child, 1);
          curState = nextState;
          expandedNode = child;
          depth += 1;
        } catch {
          expandedNode = curNode;
        }
        break;
      }

      if (bestChildPair === null) break;
      try {
        curState = applyAction(curState, bestChildPair.action).state;
        curNode = bestChildPair.child;
        depth += 1;
      } catch {
        expandedNode = curNode;
        break;
      }
    }

    const leafNode = expandedNode ?? curNode;
    if (isTerminal(curState)) {
      leafScores = terminalScores(curState);
    } else if (rolloutDepth < 0) {
      const policyPower = curState.pendingAction?.actionKind === 'summoning_action'
        ? curState.pendingAction.waitingFor
        : undefined;
      if (policyPower !== undefined) {
        const handKey = `${policyPower}|${curState.powers[policyPower]?.hand.join(',') ?? ''}`;
        let nodeCache = cachedRawPolicy.get(leafNode);
        if (!nodeCache) {
          nodeCache = new Map();
          cachedRawPolicy.set(leafNode, nodeCache);
        }
        if (!nodeCache.has(handKey)) {
          const ev = evaluateAllPowersAndPolicyLearned(curState, policyPower);
          leafScores = ev.values;
          nodeCache.set(handKey, ev.policy);
        } else {
          leafScores = evaluateAllPowers(curState);
        }
      } else {
        leafScores = evaluateAllPowers(curState);
      }
      const effBlend = effectiveRoundEndBlend(curState, blend);
      if (effBlend > 0) {
        const resolved = fastForwardRound(curState, repActions);
        if (resolved !== null) {
          const after = isTerminal(resolved) ? terminalScores(resolved) : evaluateAllPowers(resolved);
          for (const p of ALL_POWERS) {
            leafScores[p] = (1 - effBlend) * leafScores[p] + effBlend * after[p];
          }
        }
      }
    } else {
      leafScores = rollout(curState, forPower, curState.rngSeed + iteration, rolloutDepth, options?.rolloutPolicy ?? 'off');
    }

    const score = shapeScoresWithRuinPressure(curState, leafScores, options);
    backpropagate(leafNode, score);
    sumLeafDepth += depth;
    leafCount += 1;
    if (depth > maxDepth) maxDepth = depth;
    iteration += 1;
  }

  // Keep root.untriedActions accurate for callers inspecting unexpanded root moves.
  const rootMap = childrenByKey.get(root)!;
  root.untriedActions = legalRoot.filter(a => !rootMap.has(isMctsActionKey(a)));
  return { iteration, sumLeafDepth, leafCount, maxDepth, rootTrace, forcedVisitsSpent };
}

/**
 * Sample one world consistent with what `viewer` can see: a fresh dice/draw
 * seed, every other power's hand re-dealt from its hand+deck pool (hand size
 * is public, contents are not), and all deck orders plus the world deck
 * shuffled. Discards, board and the viewer's own hand are public/known.
 */
export function determinizeForViewer(state: GameState, viewer: Power, rng: () => number): GameState {
  const shuffled = <T>(arr: readonly T[]): T[] => {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = a[i]!; a[i] = a[j]!; a[j] = t;
    }
    return a;
  };
  const powers = { ...state.powers };
  for (const p of state.activePowers) {
    const ps = state.powers[p];
    if (p === viewer) {
      powers[p] = { ...ps, deckIds: shuffled(ps.deckIds) };
    } else {
      const pool = shuffled([...ps.hand, ...ps.deckIds]);
      powers[p] = { ...ps, hand: pool.slice(0, ps.hand.length), deckIds: pool.slice(ps.hand.length) };
    }
  }
  return {
    ...state,
    powers,
    worldDeck: shuffled(state.worldDeck),
    rngSeed: Math.floor(rng() * 0x100000000) >>> 0,
  };
}

/** Sum K determinized trees' root statistics into one synthetic root. */
function mergeRoots(
  state: GameState,
  forPower: Power,
  legalRoot: Action[],
  trees: MctsNode[],
  priors: ((a: Action) => number) | null,
): MctsNode {
  const root = createNode(state, null, null, null, forPower, []);
  root.childPriors = priors;
  const byAction = new Map<Action, MctsNode>();
  for (const tree of trees) {
    root.visits += tree.visits;
    for (const p of ALL_POWERS) root.totalScores[p] += tree.totalScores[p];
    for (const child of tree.children) {
      if (child.action === null) continue;
      let m = byAction.get(child.action);
      if (!m) {
        m = createNode(child.state, child.action, child.power, root, forPower, [], child.prior);
        byAction.set(child.action, m);
      }
      m.visits += child.visits;
      for (const p of ALL_POWERS) m.totalScores[p] += child.totalScores[p];
    }
  }
  // Keep legal-root order so ties in bestAction resolve deterministically.
  for (const a of legalRoot) {
    const m = byAction.get(a);
    if (m) root.children.push(m);
    else root.untriedActions.push(a);
  }
  return root;
}

/**
 * Run Paranoid MCTS and return the best action for `forPower`.
 *
 * @throws if the state has no pending action for `forPower`.
 */
export function runMcts(
  state: GameState,
  forPower: Power,
  options?: MctsOptions,
): Action {
  const res = runMctsCore(state, forPower, options);
  if (res.forced) return res.action;

  recordMctsStats(res);

  // Visit margin: how decisive was this search?
  const sorted = [...res.root.children].sort((a, b) => b.visits - a.visits);
  if (sorted.length >= 2) {
    const margin = sorted[0]!.visits / Math.max(sorted[1]!.visits, 1);
    _mctsStats.margins.push(margin);
  }

  return bestAction(res.root, options?.xarmSuppression ?? 0, res.forcedVisitsSpent);
}

// Temporary instrumentation — call reportMctsStats() to print
export const _mctsStats = { total: 0, timeCapped: 0, iters: 0, margins: [] as number[] };
function recordMctsStats(res: Extract<MctsRunResult, { forced: false }>): void {
  _mctsStats.total++;
  _mctsStats.iters += res.iteration;
  if (res.hitTimeCap) _mctsStats.timeCapped++;
}
export function reportMctsStats(): void {
  const { total, timeCapped, iters, margins } = _mctsStats;
  if (total === 0) return;
  const avgMargin = margins.length > 0 ? margins.reduce((a, b) => a + b, 0) / margins.length : 0;
  const closeCount = margins.filter(m => m < 1.5).length;
  const decisiveCount = margins.filter(m => m >= 3).length;
  console.log(`[mcts] ${total} searches: ${timeCapped} time-capped (${(timeCapped/total*100).toFixed(0)}%), avg ${(iters/total).toFixed(0)} iters`);
  console.log(`[mcts] visit margin: avg ${avgMargin.toFixed(1)}x, close (<1.5x) ${closeCount}/${margins.length} (${(closeCount/margins.length*100).toFixed(0)}%), decisive (>3x) ${decisiveCount}/${margins.length} (${(decisiveCount/margins.length*100).toFixed(0)}%)`);
}

/**
 * Same as runMcts but also returns the visit count for each root child,
 * keyed by the child's action. This is the training signal for a policy
 * head — the policy is trained to mimic MCTS's visit distribution.
 */
export interface MctsStats {
  action: Action;
  /** Policy-supervision visit counts, with artificial forced playouts pruned. */
  visitCounts: Array<{ action: Action; visits: number }>;
  /** Raw root visit counts from search, including forced exploration. */
  searchVisitCounts: Array<{ action: Action; visits: number }>;
  /** Diagnostic root rows: raw visits plus action prior and root-child Q. */
  searchDebugRows: Array<{ action: Action; visits: number; prior: number; q: number }>;
  /**
   * Visit-weighted mean backed-up value at the root, per power (the search's
   * own estimate of each power's outcome from this state). Absent for forced
   * single-action roots. Recorded in self-play so training can blend the
   * noisy game-outcome value target with this lower-variance estimate.
   */
  rootQ?: Record<Power, number>;
  /** Probe-only root child backed up per early iteration. */
  rootTrace?: Array<{ iteration: number; action: Action; leafDepth: number; score: number; path: Action[] }>;
}

export function runMctsWithStats(
  state: GameState,
  forPower: Power,
  options?: MctsOptions,
): MctsStats {
  const res = runMctsCore(state, forPower, options);
  if (res.forced) {
    const visitCounts = [{ action: res.action, visits: 1 }];
    const searchDebugRows = [{ action: res.action, visits: 1, prior: NaN, q: NaN }];
    return { action: res.action, visitCounts, searchVisitCounts: visitCounts, searchDebugRows, rootTrace: [] };
  }
  recordMctsStats(res);
  const searchVisitCounts: Array<{ action: Action; visits: number }> = [];
  const searchDebugRows: Array<{ action: Action; visits: number; prior: number; q: number }> = [];
  for (const child of res.root.children) {
    if (child.action !== null) {
      searchVisitCounts.push({ action: child.action, visits: child.visits });
      searchDebugRows.push({
        action: child.action,
        visits: child.visits,
        prior: res.cleanPriors ? res.cleanPriors(child.action) : child.prior,
        q: child.visits > 0 ? child.totalScores[child.action.power] / child.visits : NaN,
      });
    }
  }
  // Unexpanded root actions (visits 0) so consumers building targets from
  // priors + Q see every legal move, not only the ones search reached.
  for (const a of res.root.untriedActions) {
    searchDebugRows.push({ action: a, visits: 0, prior: res.cleanPriors ? res.cleanPriors(a) : NaN, q: NaN });
  }
  const xarmSup = options?.xarmSuppression ?? 0;
  const action = bestAction(res.root, xarmSup, res.forcedVisitsSpent);
  const visitCounts = pruneForcedPolicyTarget(res.root, res.forcedVisitsSpent, xarmSup);
  const rv = Math.max(1, res.root.visits);
  const rootQ = Object.fromEntries(
    (Object.keys(res.root.totalScores) as Power[]).map(p => [p, res.root.totalScores[p] / rv]),
  ) as Record<Power, number>;
  return { action, visitCounts, searchVisitCounts, searchDebugRows, rootQ, rootTrace: res.rootTrace };
}

function pruneForcedPolicyTarget(
  root: MctsNode,
  forcedVisitsSpent: Map<Action, number>,
  xarmSuppression: number = 0,
): Array<{ action: Action; visits: number }> {
  const raw: Array<{ child: MctsNode; action: Action; visits: number; forced: number }> = [];
  for (const child of root.children) {
    if (child.action !== null) {
      raw.push({
        child,
        action: child.action,
        visits: child.visits,
        forced: forcedVisitsSpent.get(child.action) ?? 0,
      });
    }
  }
  if (forcedVisitsSpent.size === 0 || raw.length === 0) {
    return raw.map(r => ({ action: r.action, visits: r.visits }));
  }

  // Pick best by unforced visits (tie-break by Q) so noisy forced probes
  // cannot become the exempt "best" action in the policy training target.
  let best = raw[0]!;
  let bestEff = Math.max(0, best.visits - best.forced);
  let bestQ = childEffectiveQ(best.child, xarmSuppression);
  for (const row of raw) {
    const eff = Math.max(0, row.visits - row.forced);
    const q = childEffectiveQ(row.child, xarmSuppression);
    if (eff > bestEff || (eff === bestEff && q > bestQ)) {
      best = row;
      bestEff = eff;
      bestQ = q;
    }
  }

  const pruned: Array<{ action: Action; visits: number }> = [];
  for (const row of raw) {
    if (row.action === best.action) {
      pruned.push({ action: row.action, visits: Math.max(1, row.visits - row.forced) });
      continue;
    }
    const adjusted = row.visits - row.forced;
    const minKeep = row.forced > 0 ? 2 : 1;
    if (adjusted >= minKeep) pruned.push({ action: row.action, visits: adjusted });
  }

  return pruned.length > 0 ? pruned : [{ action: best.action, visits: Math.max(1, best.visits) }];
}

// ─── Diagnostic probe ────────────────────────────────────────────────────────

export interface TreeProbeStats {
  /** The action that would have been chosen (highest-visit root child). */
  action: Action;
  iterations: number;
  timeMs: number;
  hitTimeCap: boolean;
  hitIterCap: boolean;
  /** Deepest path from root (edges traversed). */
  maxDepth: number;
  /** Average depth at which a rollout was launched (= node expanded from). */
  avgLeafDepth: number;
  /** Legal actions considered at root (post-filter). */
  rootLegalActions: number;
  /** Root children that were expanded at least once. */
  rootChildrenExpanded: number;
  /** Root actions never expanded (ran out of budget). */
  rootUntriedRemaining: number;
  /** Whether PUCT was used (policy priors available). */
  usedPuct: boolean;
  /** True if AZ-style select was active (per-power model loaded). */
  azStyle: boolean;
  /** Per-root-action (visits, prior) entries. `slotIdx` is the canonical
   *  action slot (used to align distributions across independent MCTS runs on
   *  the same state where child-list order can differ). -1 if the action
   *  doesn't map to a canonical slot. */
  rootActions: Array<{ actionKind: string; slotIdx: number; visits: number; prior: number; q: number }>;
  /** Top action by visits. */
  topVisitKind: string;
  /** Top action by prior (null if no policy head). */
  topPriorKind: string | null;
  priorVisitAgree: boolean;
  /** Shannon entropy (bits) of normalized visit distribution. */
  visitEntropy: number;
  /** Shannon entropy (bits) of prior distribution. NaN if no priors. */
  priorEntropy: number;
  /** KL( visits || prior ) in bits — how much search moved away from policy. NaN if no priors. */
  klVisitToPrior: number;
}

/**
 * Run MCTS and return detailed tree statistics for diagnosis.
 */
export function probeMctsSearch(
  state: GameState,
  forPower: Power,
  options?: MctsOptions,
): TreeProbeStats {
  const res = runMctsCore(state, forPower, options);

  // Short-circuit: forced single action, return minimal stats.
  if (res.forced) {
    return {
      action: res.action,
      iterations: 0,
      timeMs: 0,
      hitTimeCap: false,
      hitIterCap: false,
      maxDepth: 0,
      avgLeafDepth: 0,
      rootLegalActions: 1,
      rootChildrenExpanded: 0,
      rootUntriedRemaining: 1,
      usedPuct: false,
      azStyle: modelForPowerLoaded(forPower),
      rootActions: [{ actionKind: res.action.kind, slotIdx: canonicalActionIndex(res.action, state), visits: 0, prior: NaN, q: NaN }],
      topVisitKind: res.action.kind,
      topPriorKind: null,
      priorVisitAgree: false,
      visitEntropy: 0,
      priorEntropy: NaN,
      klVisitToPrior: NaN,
    };
  }

  const { root, legalRoot, priors, usePuct, iteration, elapsed, hitTimeCap, hitIterCap, sumLeafDepth, leafCount, maxDepth } = res;

  const rootActions: Array<{ actionKind: string; slotIdx: number; visits: number; prior: number; q: number }> = [];
  let totalVisits = 0;
  for (const child of root.children) {
    const kind = child.action?.kind ?? 'null';
    const p = priors && child.action ? priors(child.action) : NaN;
    const slotIdx = child.action ? canonicalActionIndex(child.action, state) : -1;
    // Q at root children = AI's avg value from this action. forPower's slot
    // since root children represent forPower's moves.
    const q = child.visits > 0 ? child.totalScores[forPower] / child.visits : NaN;
    rootActions.push({ actionKind: kind, slotIdx, visits: child.visits, prior: p, q });
    totalVisits += child.visits;
  }

  const visitEntropy = (() => {
    if (totalVisits === 0) return 0;
    let h = 0;
    for (const r of rootActions) {
      if (r.visits === 0) continue;
      const p = r.visits / totalVisits;
      h -= p * Math.log2(p);
    }
    return h;
  })();

  const priorEntropy = (() => {
    if (!priors) return NaN;
    let h = 0;
    for (const a of legalRoot) {
      const p = priors(a);
      if (p > 0) h -= p * Math.log2(p);
    }
    return h;
  })();

  const klVisitToPrior = (() => {
    if (!priors || totalVisits === 0) return NaN;
    let kl = 0;
    for (const r of rootActions) {
      if (r.visits === 0) continue;
      const q = r.visits / totalVisits;
      const p = r.prior;
      if (!(p > 0)) continue;
      kl += q * Math.log2(q / p);
    }
    return kl;
  })();

  let topVisitKind = 'null';
  let topVisits = -1;
  let topQ = -Infinity;
  let topVisitChild: MctsNode | null = null;
  const xarmSupProbe = options?.xarmSuppression ?? 0;
  for (const child of root.children) {
    const q = childEffectiveQ(child, xarmSupProbe);
    if (child.visits > topVisits || (child.visits === topVisits && q > topQ)) {
      topVisits = child.visits;
      topQ = q;
      topVisitKind = child.action?.kind ?? 'null';
      topVisitChild = child;
    }
  }
  const chosenAction = topVisitChild?.action ?? legalRoot[0]!;

  let topPriorKind: string | null = null;
  if (priors) {
    let topPrior = -Infinity;
    for (const a of legalRoot) {
      const p = priors(a);
      if (p > topPrior) { topPrior = p; topPriorKind = a.kind; }
    }
  }

  return {
    action: chosenAction,
    iterations: iteration,
    timeMs: elapsed,
    hitTimeCap,
    hitIterCap,
    maxDepth,
    avgLeafDepth: leafCount > 0 ? sumLeafDepth / leafCount : 0,
    rootLegalActions: legalRoot.length,
    rootChildrenExpanded: root.children.length,
    rootUntriedRemaining: root.untriedActions.length,
    usedPuct: usePuct,
    azStyle: modelForPowerLoaded(forPower),
    rootActions,
    topVisitKind,
    topPriorKind,
    priorVisitAgree: topPriorKind !== null && topPriorKind === topVisitKind,
    visitEntropy,
    priorEntropy,
    klVisitToPrior,
  };
}

// ─── MCTS phases ─────────────────────────────────────────────────────────────

/**
 * Selection: descend the tree following UCB1 until we reach a node that has
 * untried actions (expandable) or is terminal.
 */
/**
 * Selection: walk from root down until we hit a node to expand or rollout from.
 *
 * Two modes, toggled by whether forPower has a dedicated per-power model
 * loaded (= it's currently being focus-trained, or previously was):
 *   - **AZ-style**: PUCT compares existing children and untried actions
 *     (FPU-scored) jointly at each node. Lets promising lines deepen earlier.
 *     When an untried wins, it's swapped to the end so expand() pops the
 *     chosen action via its O(1) pop.
 *   - **Classic**: stop at any node with untried actions (let expand() pop
 *     one); only descend when a node is fully expanded. Broadens before
 *     deepening. Used for powers without per-power models.
 */
function select(
  node: MctsNode,
  explorationC: number,
  _rootUsePuct: boolean,
  xarmSup: number,
  forcedRootVisits: ((action: Action) => number) | null = null,
  normMinSpan: number = 0,
  forcedActionOut?: { action: Action | null },
): MctsNode {
  const useAzStyle = modelForPowerLoaded(node.forPower);
  let current = node;

  while (!isTerminal(current.state)) {
    const hasChildren = current.children.length > 0;
    const hasUntried = current.untriedActions.length > 0;
    if (!hasChildren && !hasUntried) break;

    if (current.parent === null && useAzStyle && forcedRootVisits) {
      const forced = pickForcedRootChild(current, forcedRootVisits);
      if (forced === 'expand-root') {
        if (forcedActionOut) {
          forcedActionOut.action = current.untriedActions[current.untriedActions.length - 1] ?? null;
        }
        return current;
      }
      if (forced !== null) {
        if (forcedActionOut) forcedActionOut.action = forced.action;
        current = forced;
        continue;
      }
    }

    // Per-node PUCT vs UCB1: only nodes with actual policy priors use PUCT+FPU;
    // internal non-summoning choice nodes (childPriors === null) use Q-normalized
    // UCB1 so they don't freeze expansion after 2 children, while summoning subtrees
    // under non-summoning roots still leverage their policy priors.
    const nodeUsePuct = current.childPriors !== null;
    const bounds: QBounds = normMinSpan > 0
      ? childQBounds(current, xarmSup, normMinSpan)
      : null;
    const ucb1C = explorationC * 0.5;

    if (!useAzStyle) {
      // Classic: expand every untried before descending.
      if (hasUntried) break;
      let bestChild: MctsNode | null = null;
      let bestScore = -Infinity;
      for (const child of current.children) {
        const s = nodeUsePuct
          ? puct(child, explorationC, xarmSup, bounds, normMinSpan)
          : ucb1(child, ucb1C, xarmSup, bounds);
        if (s > bestScore) { bestScore = s; bestChild = child; }
      }
      if (bestChild === null) break;
      current = bestChild;
      continue;
    }

    // AZ-style: score children + untried jointly.
    let bestChildScore = -Infinity;
    let bestChild: MctsNode | null = null;
    for (const child of current.children) {
      const s = nodeUsePuct
        ? puct(child, explorationC, xarmSup, bounds, normMinSpan)
        : ucb1(child, ucb1C, xarmSup, bounds);
      if (s > bestChildScore) { bestChildScore = s; bestChild = child; }
    }

    let bestUntriedScore = -Infinity;
    let bestUntriedIdx = -1;
    if (hasUntried) {
      if (nodeUsePuct) {
        for (let i = 0; i < current.untriedActions.length; i++) {
          const action = current.untriedActions[i]!;
          const prior = current.childPriors!(action);
          const s = puctForUntriedAction(current, action, prior, explorationC, xarmSup, bounds, normMinSpan);
          if (s > bestUntriedScore) { bestUntriedScore = s; bestUntriedIdx = i; }
        }
      } else {
        bestUntriedScore = Infinity;
        bestUntriedIdx = current.untriedActions.length - 1;
      }
    }

    if (bestUntriedIdx >= 0 && bestUntriedScore >= bestChildScore) {
      const lastIdx = current.untriedActions.length - 1;
      if (bestUntriedIdx !== lastIdx) {
        const tmp = current.untriedActions[lastIdx]!;
        current.untriedActions[lastIdx] = current.untriedActions[bestUntriedIdx]!;
        current.untriedActions[bestUntriedIdx] = tmp;
      }
      return current;
    }

    if (bestChild === null) break;
    current = bestChild;
  }
  return current;
}

function pickForcedRootChild(
  root: MctsNode,
  forcedRootVisits: (action: Action) => number,
): MctsNode | 'expand-root' | null {
  let bestChild: MctsNode | null = null;
  let bestUntriedIdx = -1;
  let bestDeficit = 0;
  let bestQuota = 0;

  for (const child of root.children) {
    if (child.action === null) continue;
    const quota = forcedRootVisits(child.action);
    const deficit = quota - child.visits;
    if (deficit > bestDeficit || (deficit === bestDeficit && quota > bestQuota)) {
      bestChild = child;
      bestUntriedIdx = -1;
      bestDeficit = deficit;
      bestQuota = quota;
    }
  }

  for (let i = 0; i < root.untriedActions.length; i++) {
    const action = root.untriedActions[i]!;
    const quota = forcedRootVisits(action);
    if (quota > bestDeficit || (quota === bestDeficit && quota > bestQuota)) {
      bestChild = null;
      bestUntriedIdx = i;
      bestDeficit = quota;
      bestQuota = quota;
    }
  }

  if (bestDeficit <= 0) return null;
  if (bestUntriedIdx >= 0) {
    const lastIdx = root.untriedActions.length - 1;
    if (bestUntriedIdx !== lastIdx) {
      const tmp = root.untriedActions[lastIdx]!;
      root.untriedActions[lastIdx] = root.untriedActions[bestUntriedIdx]!;
      root.untriedActions[bestUntriedIdx] = tmp;
    }
    return 'expand-root';
  }
  return bestChild;
}

/**
 * Expansion: pick one untried action from the node and create a child.
 * If the node is terminal or fully expanded, return the node itself.
 */
function expand(node: MctsNode, forPower: Power, cacheLeafScores: boolean): MctsNode {
  if (isTerminal(node.state) || node.untriedActions.length === 0) {
    return node;
  }

  // Pop an untried action (last element for O(1) removal).
  const action = node.untriedActions.pop()!;
  const actingPower = action.power;

  let newState: GameState;
  try {
    const result = applyAction(node.state, action);
    newState = result.state;
  } catch (err) {
    // If the action throws (shouldn't happen with legal actions), log and
    // return parent. Logging here so we can find the root cause: an action
    // that getLegalActions reports as legal but applyAction rejects.
    const e = err as Error;
    try {
      // Cap the log: it records the full game state per throw, and on the
      // RAM-backed rescue boxes it once grew to 23GB (May 2026) and ate half
      // of each worker's memory. A few hundred MB of repros is plenty.
      let size = 0;
      try { size = statSync(EXPAND_THROW_LOG).size; } catch { /* no file yet */ }
      if (size < EXPAND_THROW_LOG_MAX_BYTES) {
        // Full serialized state so a tiny repro script can do:
        //   const r = JSON.parse(fs.readFileSync('record.json', 'utf-8'));
        //   applyAction(r.state, r.action);
        // …without needing to replay from a seed.
        appendFileSync(EXPAND_THROW_LOG, JSON.stringify({
          ts: new Date().toISOString(),
          round: node.state.round,
          phase: node.state.phase,
          actingPower,
          action,
          pendingAction: node.state.pendingAction,
          message: e.message,
          stack: e.stack,
          state: node.state, // entire game state — enables direct repro
        }) + '\n');
      }
    } catch { /* logging best-effort */ }
    return node;
  }

  // Determine legal actions for whoever is now waiting.
  const childUntriedActions = getChildUntriedActions(newState);

  // Look up the prior for this child if the parent has a priors function.
  // If no network prior exists for this node/action kind, fall back to uniform
  // 1/N over the parent's legal actions so PUCT exploration scales correctly.
  const totalLegalHere = node.children.length + node.untriedActions.length + 1;
  const fallbackPrior = 1 / totalLegalHere;
  const childPrior = node.childPriors ? node.childPriors(action) : fallbackPrior;

  const child = createNode(
    newState, action, actingPower, node, forPower, childUntriedActions, childPrior,
  );
  if (cacheLeafScores && !isTerminal(newState)) {
    const policyPower = newState.pendingAction?.waitingFor;
    if (policyPower !== undefined) {
      const evalResult = evaluateAllPowersAndPolicyLearned(newState, policyPower);
      child.leafScores = evalResult.values;
      child.childPriors = makeChildPriors(newState, childUntriedActions, evalResult.policy);
    }
  } else {
    child.childPriors = makeChildPriors(newState, childUntriedActions);
  }
  node.children.push(child);
  return child;
}

/**
 * Simulation (rollout): from `state`, play biased-random actions until either
 *   - the round number changes (we've finished the current round, including
 *     the corruption phase where most card effects pay off), AND we've gone
 *     at least `minDepth` plies, OR
 *   - the hard cap of HARD_ROLLOUT_CAP plies is hit (safety brake), OR
 *   - the game ends.
 *
 * The "until end of round" guarantee is what gives MCTS visibility into
 * delayed card effects (War Cry blocking corruption, Bloody Rebirth firing
 * an extra battle, Ritual Death stacking draws). Without it, the rollout
 * leaf state often sits mid-summoning and the value head can't see whether
 * the action paid off.
 *
 * The `minDepth` floor (passed in by the caller via rolloutDepthForRound)
 * ensures rollouts never bail too early. The hard cap prevents pathological
 * very-long rollouts in busy late-game states.
 */
const HARD_ROLLOUT_CAP = 120;
const EXPAND_THROW_LOG = '/tmp/mcts-expand-throws.log';
const EXPAND_THROW_LOG_MAX_BYTES = 200 * 1024 * 1024;

/** Per-power leaf evaluation: each power's value-head score for the state.
 *  Used for MaxN backup so each tree node tracks values for all four powers
 *  independently, letting opponent nodes pick actions that maximise the
 *  acting opponent's own value (not the AI's negated value).
 *
 *  Shares one feature-extraction across the four viewpoints — only the
 *  hand-encoding block differs per viewpoint — instead of running the full
 *  854-dim extractor four times. */
function evaluateAllPowers(state: GameState): Record<Power, number> {
  if (!hasModel()) {
    throw new Error('evaluateAllPowers called with no model loaded');
  }
  return evaluateAllPowersLearned(state);
}

function shapeScoresWithRuinPressure(
  state: GameState,
  scores: Record<Power, number>,
  options?: MctsOptions,
): Record<Power, number> {
  if (isTerminal(state)) return scores;
  const lambda = options?.ruinPressureLambda ?? 0;
  if (lambda <= 0) return scores;
  const maxRound = options?.ruinPressureMaxRound;
  if (maxRound !== undefined && state.round > maxRound) return scores;

  const pressure = computeRuinPressure(state);
  const shaped = { ...scores };
  const ruinPowers = ALL_POWERS.filter(p => p !== 'xarm');
  for (const p of ruinPowers) {
    let other = 0;
    for (const q of ruinPowers) {
      if (q !== p) other += pressure[q];
    }
    const relativePressure = pressure[p] - other / Math.max(1, ruinPowers.length - 1);
    shaped[p] = Math.min(Math.max(scores[p] + lambda * relativePressure, 0), 1);
  }
  return shaped;
}

function computeRuinPressure(state: GameState): Record<Power, number> {
  const pressure: Record<Power, number> = { xarm: 0, gormen: 0, tenzen: 0, lasha: 0 };
  let totalWeight = 0;

  for (const region of Object.values(state.regions)) {
    if (!region || region.ruinationCardIndex !== null) continue;
    const ruinThreshold = CORRUPTION_RUIN_THRESHOLD;
    const tokens = region.corruptionTokens;
    const total = ALL_POWERS.reduce((sum, p) => sum + Math.max(0, tokens[p] ?? 0), 0);
    if (total <= 0) continue;

    // Starts nudging once a region is a real ruination project (3+ of 12),
    // ramping smoothly up to the true CORRUPTION_RUIN_THRESHOLD (12).
    const chaosStones = region.tokens.filter(t => t === 'chaos_stone').length;
    const fill = (total + chaosStones) / ruinThreshold;
    const ramp = Math.min(Math.max((fill - 0.25) / 0.75, 0), 1);
    if (ramp <= 0) continue;
    const curve = ramp * ramp * (3 - 2 * ramp);
    const valueWeight = 0.75 + Math.min(Math.max(region.conquestValue, 1), 5) / 5;
    totalWeight += valueWeight;

    for (const p of ALL_POWERS) {
      const own = Math.max(0, tokens[p] ?? 0);
      if (own <= 0) continue;
      const share = own / total;
      const concentration = Math.min(own / ruinThreshold, 1);
      pressure[p] += valueWeight * curve * (0.6 * share + 0.4 * concentration);
    }
  }

  if (totalWeight > 0) {
    for (const p of ALL_POWERS) pressure[p] = Math.min(Math.max(pressure[p] / totalWeight, 0), 1);
  }
  return pressure;
}

/**
 * Sample a summoning action from the policy head's distribution. Returns
 * null if no policy head is loaded for the acting power (caller falls back
 * to biased-random). Skips filterPointlessActions per AI CLAUDE.md invariant.
 */
/** Highest-prior legal summoning action from the actor's policy head. */
function greedyPolicyAction(state: GameState, waitingFor: Power): Action | undefined {
  const raw = policyForState(state, waitingFor);
  if (raw === null) return undefined;
  const legal = getLegalActions(state, waitingFor);
  let best: Action | undefined;
  let bestP = -1;
  for (const a of legal) {
    const idx = canonicalActionIndexForDim(a, state, raw.length);
    const p = idx >= 0 && idx < raw.length ? raw[idx]! : 0;
    if (p > bestP) { bestP = p; best = a; }
  }
  return best;
}

function samplePolicyAction(state: GameState, waitingFor: Power, rng: () => number): Action | undefined {
  const raw = policyForState(state, waitingFor);
  if (raw === null) return undefined;
  const legal = getLegalActions(state, waitingFor);
  if (legal.length === 0) return undefined;
  const slotCount = new Map<number, number>();
  const indices: number[] = new Array(legal.length);
  for (let i = 0; i < legal.length; i++) {
    const idx = canonicalActionIndexForDim(legal[i]!, state, raw.length);
    indices[i] = idx;
    if (idx >= 0 && idx < raw.length) {
      slotCount.set(idx, (slotCount.get(idx) ?? 0) + 1);
    }
  }
  const probs: number[] = new Array(legal.length);
  let total = 0;
  for (let i = 0; i < legal.length; i++) {
    const idx = indices[i]!;
    const p = idx >= 0 && idx < raw.length ? raw[idx]! / (slotCount.get(idx) ?? 1) : 0;
    probs[i] = p;
    total += p;
  }
  if (total <= 0) return legal[Math.floor(rng() * legal.length)];
  const r = rng() * total;
  let cum = 0;
  for (let i = 0; i < legal.length; i++) {
    cum += probs[i]!;
    if (r <= cum) return legal[i];
  }
  return legal[legal.length - 1];
}

function rollout(
  state: GameState,
  _forPower: Power,
  seed: number,
  minDepth: number,
  rolloutPolicy: 'off' | 'all' | 'tenzen' | 'except-tenzen' = 'off',
): Record<Power, number> {
  // NOTE: a minDepth===0 short-circuit was retried on Apr 20 at 10k iters
  // (the hypothesis: more leaves backprop'd to root would wash out mid-round
  // value-head noise). It didn't — tenzen freq halved 0.205 → 0.109 at the
  // same seeds, and xarm shot to 0.842. Rollout-to-round-change is load-
  // bearing for correctness even at high iter budgets.
  // minDepth < 0 = skip rollout entirely. Pure value-head leaf eval.
  if (minDepth < 0) return evaluateAllPowers(state);

  const rng = makeRng(seed);
  let current = state;
  let depth = 0;
  const startRound = state.round;

  while (!isTerminal(current) && depth < HARD_ROLLOUT_CAP) {
    if (depth >= minDepth && current.round !== startRound) break;
    if (current.pendingAction === null) break;

    const waitingFor = current.pendingAction.waitingFor;
    let action: Action | undefined;
    if (current.pendingAction.actionKind === 'summoning_action') {
      const usePolicy =
        rolloutPolicy === 'all' ||
        (rolloutPolicy === 'tenzen' && waitingFor === 'tenzen') ||
        (rolloutPolicy === 'except-tenzen' && waitingFor !== 'tenzen');
      action = usePolicy
        ? samplePolicyAction(current, waitingFor, rng) ?? sampleLegalSummoningAction(current, waitingFor, rng, ROLLOUT_AGGRESSION)
        : sampleLegalSummoningAction(current, waitingFor, rng, ROLLOUT_AGGRESSION);
    } else {
      const actions = current.pendingAction.actionKind === 'battle_hit_assignment'
        ? enumerateBattleHitStrategies(current, waitingFor)
        : getLegalActions(current, waitingFor);
      if (actions.length === 0) break;
      action = actions[Math.floor(rng() * actions.length)];
    }

    if (action === undefined) break;

    try {
      const result = applyAction(current, action);
      current = result.state;
    } catch {
      break;
    }

    depth += 1;
  }

  return evaluateAllPowers(current);
}

/**
 * Compute effective round-end leaf blend weight for `state`.
 *
 * - Skips fast-forward on unresolved mid-card choices (`card_on_play_choice`,
 *   `tenzen_apprentice_choice`) where `fastForwardRound` would otherwise pick
 *   `getLegalActions()[0]` (e.g. teleporting follower[0] -> norrsund).
 * - Scales blend smoothly by remaining unpassed PP so early-round turns
 *   (any power >= 5 PP, or total unpassed PP >= 16) don't pass out unspent PP
 *   and penalize Siphon Power / setup cards / multi-step combos, while
 *   late-round turns keep full round-end battle/corruption/ruination lookahead.
 */
function effectiveRoundEndBlend(state: GameState, baseBlend: number): number {
  if (baseBlend <= 0 || state.phase !== 'summoning') return 0;
  const kind = state.pendingAction?.actionKind;
  if (kind === 'card_on_play_choice' || kind === 'tenzen_apprentice_choice' || kind === 'forced_discard') return 0;
  let totalRemainingPP = 0;
  let maxRemainingPP = 0;
  for (const p of state.activePowers) {
    const ps = state.powers[p];
    if (!ps || ps.passedSummoning) continue;
    totalRemainingPP += ps.powerPoints;
    if (ps.powerPoints > maxRemainingPP) maxRemainingPP = ps.powerPoints;
  }
  const totalFactor = Math.max(0, Math.min(1, 1 - totalRemainingPP / 16));
  const maxFactor = Math.max(0, Math.min(1, 1 - maxRemainingPP / 5));
  return baseBlend * Math.min(totalFactor, maxFactor);
}

const FAST_FORWARD_UPGRADE_PRIORITY: Record<Power, readonly string[]> = {
  xarm: ['xarm_power_of_war', 'xarm_heartseekers_up', 'xarm_flood_of_ferocity', 'xarm_heartgrinder_up', 'xarm_heartrippers_up'],
  gormen: ['gormen_provender_of_rot', 'gormen_power_of_decay', 'gormen_plaguecarriers_up', 'gormen_plaguefather_up', 'gormen_plaguebringers_up'],
  tenzen: ['tenzen_power_of_fate', 'tenzen_apprentices_up', 'tenzen_fatespinner_up', 'tenzen_fractals_up', 'tenzen_flood_of_magic'],
  lasha: ['lasha_addicts_up', 'lasha_power_of_pain', 'lasha_power_of_pleasure', 'lasha_rapture_up', 'lasha_ravers_up'],
};

/**
 * Fast, zero-NN ordering for non-summoning subactions inside `fastForwardRound`.
 * Avoids systematic bias from `getLegalActions()[0]` (e.g. placing Tenzen's
 * tick-1 Chaos Stone in empty `norrsund` or picking `tenzen_flood_of_magic`
 * instead of `tenzen_power_of_fate` / `tenzen_apprentices_up`).
 */
function orderFastForwardSubactions(state: GameState, who: Power, candidates: Action[]): Action[] {
  if (candidates.length <= 1) return candidates;
  const kind = candidates[0]!.kind;

  if (kind === 'upgrade_choice') {
    const prio = FAST_FORWARD_UPGRADE_PRIORITY[who];
    return [...candidates].sort((a, b) => {
      const ia = prio.indexOf((a as Extract<Action, { kind: 'upgrade_choice' }>).upgradeCardId);
      const ib = prio.indexOf((b as Extract<Action, { kind: 'upgrade_choice' }>).upgradeCardId);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
  }

  if (kind === 'dial_place_token') {
    // Place Chaos Stones (Tenzen) or Nobles (Lasha) where this power already has
    // presence & corruption/stone progress instead of arbitrary REGION_ORDER[0].
    const scoreRegion = (a: Action): number => {
      const r = (a as Extract<Action, { kind: 'dial_place_token' }>).regionId;
      const reg = state.regions[r];
      if (!reg) return -1e9;
      let ownFigs = 0;
      for (const f of state.powers[who]?.followers ?? []) {
        if (f.regionId === r && !f.tipped && (!f.controlledBy || f.controlledBy === who)) ownFigs++;
      }
      const ownCorr = reg.corruptionTokens[who] ?? 0;
      const totCorr = Object.values(reg.corruptionTokens).reduce((s, v) => s + v, 0);
      if (who === 'tenzen') {
        const stones = reg.tokens.filter(t => t === 'chaos_stone').length;
        // Prefer regions where Tenzen already has cultists + stones/corruption
        // (feeds both immediate DAC and fast ruination chaining).
        return ownFigs * 10 + stones * 6 + ownCorr * 3 + totCorr;
      }
      const nobles = reg.tokens.filter(t => t === 'noble' || t === 'hero').length;
      const xarmHasHeartseekers = state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false;
      const hasXarmAttacker = (state.powers['xarm']?.followers ?? []).some(f =>
        f.regionId === r && !f.tipped && (!f.controlledBy || f.controlledBy === 'xarm') &&
        (f.class === 'warrior' || f.class === 'incarnation' || (f.class === 'cultist' && xarmHasHeartseekers)),
      );
      // For Lasha, prioritize opening a NEW, Xarm-free Noble/Hero region (enables
      // safe double-ticking) over stacking a redundant Noble or feeding Xarm.
      return (nobles === 0 ? 15 : 0) + ownFigs * 6 + ownCorr * 2 - (hasXarmAttacker ? 8 : 0);
    };
    return [...candidates].sort((a, b) => scoreRegion(b) - scoreRegion(a));
  }

  if (kind === 'rapture_choice') {
    // Steal the highest-attack enemy figure (especially Xarm warriors) to swing
    // battle dice both away from Xarm and onto Lasha's side; break ties toward
    // enemy cultists that help Lasha hit 2+ corruption figures in the region.
    const xarmHasHeartseekers = state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false;
    const scoreTarget = (a: Action): number => {
      const act = a as Extract<Action, { kind: 'rapture_choice' }>;
      for (const p of state.activePowers) {
        const f = state.powers[p]?.followers.find(x => x.id === act.targetFollowerId);
        if (!f) continue;
        let atk = 0;
        if (f.class === 'warrior') atk = p === 'xarm' ? 2 : 1;
        else if (f.class === 'cultist' && p === 'xarm' && xarmHasHeartseekers) atk = 1;
        const xarmBonus = p === 'xarm' ? 5 : 0;
        return atk * 10 + xarmBonus + (f.class === 'cultist' ? 2 : 0);
      }
      return 0;
    };
    return [...candidates].sort((a, b) => scoreTarget(b) - scoreTarget(a));
  }

  if (kind === 'dial_remove_world_token') {
    // Lasha's tick-6 reward removes 2 world tokens: strip Tenzen's Chaos Stones
    // first, never delete Lasha's own Nobles.
    const scoreRemove = (a: Action): number => {
      const act = a as Extract<Action, { kind: 'dial_remove_world_token' }>;
      const reg = state.regions[act.regionId];
      if (!reg) return -1e9;
      if (act.tokenType === 'chaos_stone') {
        const tenzenHere = (state.powers['tenzen']?.followers ?? []).filter(f => f.regionId === act.regionId && !f.tipped).length;
        return 30 + tenzenHere * 5 + (reg.corruptionTokens['tenzen'] ?? 0) * 2;
      }
      if (act.tokenType === 'noble') return -50;
      if (act.tokenType === 'hero') {
        const nobleHeroCount = reg.tokens.filter(t => t === 'noble' || t === 'hero').length;
        const lashaHere = (state.powers['lasha']?.followers ?? []).some(f => f.regionId === act.regionId && !f.tipped);
        // Removing a Hero when another Noble/Hero keeps Lasha's DAC protects Addicts;
        // removing a sole Hero in Lasha's region kills her DAC.
        return lashaHere && nobleHeroCount >= 2 ? 20 : -25;
      }
      return 5; // ratmen / event / peasant
    };
    return [...candidates].sort((a, b) => scoreRemove(b) - scoreRemove(a));
  }

  if (kind === 'card_on_play_choice') {
    const first = candidates[0] as Extract<Action, { kind: 'card_on_play_choice' }>;
    if (first.cardId === 'lasha_hidden_influence') {
      const lashaRavers = state.powers['lasha']?.upgradesInPlay.includes('lasha_ravers_up') ?? false;
      const xarmHeartseekers = state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false;
      const countCorrFigs = (r: import('@ruin/engine').RegionId): number => {
        let n = 0;
        for (const p of state.activePowers) {
          for (const f of state.powers[p]?.followers ?? []) {
            if (f.regionId !== r || f.tipped) continue;
            if ((f.controlledBy ?? f.power) !== 'lasha') continue;
            if (f.class === 'cultist' || (lashaRavers && f.class === 'warrior' && f.power === 'lasha')) n++;
          }
        }
        return n;
      };
      const hasXarmAtk = (r: import('@ruin/engine').RegionId): boolean =>
        (state.powers['xarm']?.followers ?? []).some(f =>
          f.regionId === r && !f.tipped && (!f.controlledBy || f.controlledBy === 'xarm') &&
          (f.class === 'warrior' || f.class === 'incarnation' || (f.class === 'cultist' && xarmHeartseekers)),
        );
      const fromReg = state.regions[first.regionId];
      const fromNH = fromReg?.tokens.filter(t => t === 'noble' || t === 'hero').length ?? 0;
      const fromLashaCorr = countCorrFigs(first.regionId);
      const scoreMove = (a: Action): number => {
        const act = a as Extract<Action, { kind: 'card_on_play_choice' }>;
        const { token, toRegion } = (act.choices as { token?: string; toRegion?: import('@ruin/engine').RegionId }) ?? {};
        if (!toRegion) return -1e6;
        const dest = state.regions[toRegion];
        if (!dest || dest.ruinationCardIndex !== null) return -1e6;
        const ch = dest.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
        const warCry = !ch && dest.chaosCards.some(c => c !== null && c.cardId === 'xarm_war_cry');
        const destHasNH = dest.tokens.some(t => t === 'noble' || t === 'hero');
        const destLashaCorr = countCorrFigs(toRegion);
        if (token === 'noble') {
          let score = 0;
          if (!destHasNH && !warCry) {
            if (destLashaCorr >= 2) score += 50;
            else if (destLashaCorr === 1) score += 25;
            else score += 5;
          } else if (dest.chaosCards.some(c => c !== null && c.cardId === 'lasha_sweet_lies')) {
            score += 12;
          } else {
            score -= 20;
          }
          if (fromNH === 1 && fromLashaCorr >= 1) score -= 35;
          if (hasXarmAtk(toRegion)) score -= 12;
          return score;
        }
        if (token === 'hero') {
          let enemyCount = 0;
          for (const p of state.activePowers) {
            for (const f of state.powers[p]?.followers ?? []) {
              if (f.regionId === toRegion && (f.controlledBy ?? f.power) !== 'lasha') enemyCount++;
            }
          }
          return enemyCount * 10 - (destLashaCorr > 0 ? 15 : 0);
        }
        return -10; // peasant
      };
      return [...candidates].sort((a, b) => scoreMove(b) - scoreMove(a));
    }
    if (first.cardId === 'lasha_narcotic_musk') {
      const scoreMusk = (a: Action): number => {
        const act = a as Extract<Action, { kind: 'card_on_play_choice' }>;
        const fid = (act.choices as { followerId?: string })?.followerId;
        for (const p of state.activePowers) {
          const f = state.powers[p]?.followers.find(x => x.id === fid);
          if (!f) continue;
          return (f.tipped ? 0 : 20) + (f.protected ? 10 : 0) + (p === 'tenzen' || p === 'gormen' ? 5 : 0);
        }
        return 0;
      };
      return [...candidates].sort((a, b) => scoreMusk(b) - scoreMusk(a));
    }
    if (first.cardId === 'tenzen_teleport') {
      const xarmHeartseekers = state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false;
      const hasXarmAtk = (r: import('@ruin/engine').RegionId): boolean =>
        (state.powers['xarm']?.followers ?? []).some(f =>
          f.regionId === r && !f.tipped && (!f.controlledBy || f.controlledBy === 'xarm') &&
          (f.class === 'warrior' || f.class === 'incarnation' || (f.class === 'cultist' && xarmHeartseekers)),
        );
      const countTenzen = (r: import('@ruin/engine').RegionId): number =>
        (state.powers['tenzen']?.followers ?? []).filter(f =>
          f.regionId === r && !f.tipped && (!f.controlledBy || f.controlledBy === 'tenzen'),
        ).length;
      const srcHasTenzen = countTenzen(first.regionId) > 0;
      const srcHasXarm = hasXarmAtk(first.regionId);
      const scoreTp = (a: Action): number => {
        const act = a as Extract<Action, { kind: 'card_on_play_choice' }>;
        const { followerId, toRegion } = (act.choices as { followerId?: string; toRegion?: import('@ruin/engine').RegionId }) ?? {};
        if (!followerId || !toRegion) return -1e6;
        const dest = state.regions[toRegion];
        if (!dest) return -1e6;
        let fig: import('@ruin/engine').FollowerInstance | undefined;
        for (const p of state.activePowers) {
          fig = state.powers[p]?.followers.find(x => x.id === followerId);
          if (fig) break;
        }
        if (!fig) return 0;
        const ctrl = fig.controlledBy ?? fig.power;
        const dstTenzen = countTenzen(toRegion);
        const dstXarm = hasXarmAtk(toRegion);
        if (ctrl === 'tenzen') {
          if (dest.ruinationCardIndex !== null) return -40;
          const stones = dest.tokens.filter(t => t === 'chaos_stone').length;
          return (srcHasXarm && !dstXarm ? 35 : 0) + stones * 8 + dstTenzen * 4 - (dstXarm ? 25 : 0);
        }
        const isAttacker = fig.class === 'warrior' || fig.class === 'incarnation' ||
          (ctrl === 'xarm' && fig.class === 'cultist' && xarmHeartseekers);
        if (isAttacker) {
          // Kick enemy attackers (especially Xarm) away from Tenzen figures into empty/ruined regions.
          return (srcHasTenzen ? 40 : 10) + (ctrl === 'xarm' ? 12 : 0) - dstTenzen * 25 +
            (dest.ruinationCardIndex !== null ? 8 : 0);
        }
        // Enemy cultist: pull away from high-value regions, avoid feeding Xarm battle DACs.
        return 10 - (dstXarm ? 25 : 0) + (dest.ruinationCardIndex !== null ? 10 : 0);
      };
      return [...candidates].sort((a, b) => scoreTp(b) - scoreTp(a));
    }
    if (first.cardId === 'tenzen_fate_shield') {
      const scoreShield = (a: Action): number => {
        const act = a as Extract<Action, { kind: 'card_on_play_choice' }>;
        const fid = (act.choices as { followerId?: string })?.followerId;
        const f = state.powers['tenzen']?.followers.find(x => x.id === fid);
        if (!f) return 0;
        if (f.class === 'incarnation') return 30;
        if (f.class === 'cultist') return 20;
        return 10;
      };
      return [...candidates].sort((a, b) => scoreShield(b) - scoreShield(a));
    }
    if (first.cardId === 'tenzen_the_meddling_of_rats') {
      const scoreMeddle = (a: Action): number => {
        const act = a as Extract<Action, { kind: 'card_on_play_choice' }>;
        const tp = (act.choices as { targetPower?: Power })?.targetPower;
        if (!tp) return 0;
        const handLen = state.powers[tp]?.hand.length ?? 0;
        return handLen * 10 + (tp === 'gormen' || tp === 'xarm' ? 2 : 0);
      };
      return [...candidates].sort((a, b) => scoreMeddle(b) - scoreMeddle(a));
    }
  }

  if (kind === 'tenzen_apprentice_choice') {
    const scoreCarry = (a: Action): number => {
      const act = a as Extract<Action, { kind: 'tenzen_apprentice_choice' }>;
      const fromReg = state.regions[act.fromRegion];
      const toReg = state.regions[act.toRegion];
      if (!fromReg || !toReg) return 0;
      const fromRuined = fromReg.ruinationCardIndex !== null;
      const toRuined = toReg.ruinationCardIndex !== null;
      const fromCorr = Object.values(fromReg.corruptionTokens).reduce((s, v) => s + v, 0);
      const fromStones = fromReg.tokens.filter(t => t === 'chaos_stone').length;
      const toCorr = Object.values(toReg.corruptionTokens).reduce((s, v) => s + v, 0);
      const toStones = toReg.tokens.filter(t => t === 'chaos_stone').length;
      // Always carry out of ruined regions into non-ruined regions; carry into
      // active/stone-stacking regions unless leaving a region already at >=6 near-ruin.
      let wantCarry = !toRuined && (fromRuined || (fromCorr + fromStones < 6) || (toCorr + toStones >= 3));
      return act.carry === wantCarry ? 10 : 0;
    };
    return [...candidates].sort((a, b) => scoreCarry(b) - scoreCarry(a));
  }

  if (kind === 'tenzen_discard') {
    // Prefer discarding Shimmer or a duplicate card over keeping a clogged hand.
    const hand = state.powers['tenzen']?.hand ?? [];
    const counts = new Map<string, number>();
    for (const c of hand) counts.set(c, (counts.get(c) ?? 0) + 1);
    const scoreDiscard = (a: Action): number => {
      const cid = (a as Extract<Action, { kind: 'tenzen_discard' }>).cardId;
      if (cid === null) return 0;
      if (cid === 'tenzen_shimmer') return 30;
      if ((counts.get(cid) ?? 0) >= 2) return 20;
      if (cid === 'tenzen_the_meddling_of_rats') return 5;
      return -5;
    };
    return [...candidates].sort((a, b) => scoreDiscard(b) - scoreDiscard(a));
  }

  return candidates;
}

/**
 * Pass-out fast-forward for round-end leaf evaluation (MctsOptions.roundEndBlend).
 * Everyone passes the rest of the summoning phase; other decisions (hit
 * assignment, hero removal, dial rewards, world choices) take a fast
 * heuristic-ordered legal option. Stops at the next round's first summoning
 * decision, or at game end. Returns null if the engine rejects an action or
 * the cap is hit.
 */
function fastForwardRound(state: GameState, policyActions: number = 0): GameState | null {
  const startRound = state.round;
  let current = state;
  let policyLeft = policyActions;
  for (let steps = 0; steps < 600; steps++) {
    if (isTerminal(current)) return current;
    const pending = current.pendingAction;
    if (pending === null) return null;
    if (current.round !== startRound && pending.actionKind === 'summoning_action') return current;
    const who = pending.waitingFor;
    let candidates: Action[];
    if (pending.actionKind === 'summoning_action') {
      const pick = current.round === startRound && policyLeft > 0 ? greedyPolicyAction(current, who) : undefined;
      if (pick !== undefined) policyLeft -= 1;
      candidates = pick !== undefined
        ? [pick, { kind: 'summoning_pass', power: who } as Action]
        : [{ kind: 'summoning_pass', power: who } as Action];
    } else if (pending.actionKind === 'battle_hit_assignment') {
      // Some enumerated strategies under-allocate hits for the current board;
      // take the first one the engine accepts.
      candidates = [...enumerateBattleHitStrategies(current, who), ...enumerateKillActions(current, who)];
    } else {
      candidates = orderFastForwardSubactions(current, who, getLegalActions(current, who));
    }
    let next: GameState | null = null;
    for (const action of candidates) {
      try {
        next = applyAction(current, action).state;
        break;
      } catch {
        // try the next candidate
      }
    }
    if (next === null) return null;
    current = next;
  }
  return null;
}

function terminalScores(state: GameState): Record<Power, number> {
  const w = state.winners ?? [];
  return {
    xarm: w.includes('xarm') ? 1 : 0,
    gormen: w.includes('gormen') ? 1 : 0,
    tenzen: w.includes('tenzen') ? 1 : 0,
    lasha: w.includes('lasha') ? 1 : 0,
  };
}

/**
 * Backpropagation: walk up the tree updating visit counts and per-power
 * totalScores. Each tree level stores ALL powers' cumulative values so
 * MaxN selection can use the acting power's own perspective at each child.
 */
function backpropagate(node: MctsNode, scores: Record<Power, number>): void {
  let current: MctsNode | null = node;
  while (current !== null) {
    current.visits += 1;
    current.totalScores.xarm += scores.xarm;
    current.totalScores.gormen += scores.gormen;
    current.totalScores.tenzen += scores.tenzen;
    current.totalScores.lasha += scores.lasha;
    current = current.parent;
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function isTerminal(state: GameState): boolean {
  return state.winners !== null || state.phase === 'completed';
}

/**
 * Return the legal actions for whoever needs to act next in `state`.
 * Returns an empty array if the game is over or no one needs to act.
 */
function getChildUntriedActions(state: GameState): Action[] {
  if (isTerminal(state)) return [];
  if (state.pendingAction === null) return [];
  const waiting = state.pendingAction.waitingFor;
  // For battle_hit_assignment, use the richer per-(power, class) enumeration.
  if (state.pendingAction.actionKind === 'battle_hit_assignment') {
    return enumerateKillActions(state, waiting);
  }
  // Apply the same pointless-card filter inside the tree, so we don't waste
  // node expansions on actions whose effect cannot fire.
  return filterPointlessActions(state, getLegalActions(state, waiting));
}

/**
 * Pick the best action from the root's children by visit count (most robust).
 * Falls back to the first legal action if somehow no child was expanded.
 */
function bestAction(
  root: MctsNode,
  xarmSuppression: number = 0,
  forcedVisitsSpent?: Map<Action, number>,
): Action {
  let bestChild: MctsNode | null = null;
  let bestEffVisits = -1;
  let bestRawVisits = -1;
  let bestQ = -Infinity;

  for (const child of root.children) {
    const forced = (child.action !== null && forcedVisitsSpent) ? (forcedVisitsSpent.get(child.action) ?? 0) : 0;
    const effVisits = Math.max(0, child.visits - forced);
    const q = childEffectiveQ(child, xarmSuppression);
    if (
      effVisits > bestEffVisits ||
      (effVisits === bestEffVisits && q > bestQ) ||
      (effVisits === bestEffVisits && q === bestQ && child.visits > bestRawVisits)
    ) {
      bestEffVisits = effVisits;
      bestRawVisits = child.visits;
      bestQ = q;
      bestChild = child;
    }
  }

  if (bestChild !== null && bestChild.action !== null) {
    return bestChild.action;
  }

  // Fallback: return the first untried action if no child was expanded.
  const fallback = root.untriedActions[0];
  if (fallback !== undefined) return fallback;

  throw new Error('runMcts: could not determine best action — tree is empty');
}
