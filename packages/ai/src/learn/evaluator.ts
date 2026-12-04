import type { GameState, Power } from '@ruin/engine';
import { Mlp, type ModelJson } from './mlp.js';
import {
  extractFeaturesInto, extractFeaturesAllPowers, fillAllHandCardIndices,
  FEATURE_DIM, HAND_BLOCK_OFFSET, HAND_BLOCK_DIM, powerIndex, POWERS,
} from './features.js';
import { loadNativeGraphRegion } from './native-mlp.js';

/**
 * Loads trained models and exposes an evaluation function compatible with the
 * signature of the hand-crafted evaluateState.
 *
 * Two modes:
 *  - Single model: `loadModel(json)` sets a global model used for all powers.
 *  - Per-power model: `loadModelForPower(power, json)` sets a model used only
 *    when evaluating from that power's perspective.
 *
 * Per-power overrides take precedence. If a per-power model isn't set for the
 * requested viewpoint, the global model is used. If neither is set,
 * evaluateLearned throws.
 *
 * Used by the duel benchmark to pit two models against each other in the same
 * game by assigning each to a subset of powers.
 */

let cachedModel: Mlp | null = null;
const perPowerModels: Map<Power, Mlp> = new Map();
const perPowerPolicyModels: Map<Power, Mlp> = new Map();
// Track Mlp instances constructed inside this module so overwriting/clearing
// frees their native C-heap handles without disposing caller-cached instances
// passed in via setModelForPower.
const ownedModels = new WeakSet<Mlp>();

function disposeIfOwned(m: Mlp | null | undefined): void {
  if (m && ownedModels.has(m)) {
    ownedModels.delete(m);
    m.dispose();
  }
}

// Cached native GraphRegionCtx handles for the 4 powers, refreshed whenever
// models are loaded/swapped/cleared. Avoids Map lookups & env checks per leaf.
let _all4Handles: [unknown, unknown, unknown, unknown] | null = null;
let _all4EvalFn: NonNullable<NonNullable<ReturnType<typeof loadNativeGraphRegion>>['evalAll4']> | null = null;

function refreshNativeAll4Cache(): void {
  const nativeGr = loadNativeGraphRegion();
  if (!nativeGr || !nativeGr.evalAll4) {
    _all4Handles = null;
    _all4EvalFn = null;
    return;
  }
  const m0 = perPowerModels.get('xarm') ?? cachedModel;
  const m1 = perPowerModels.get('gormen') ?? cachedModel;
  const m2 = perPowerModels.get('tenzen') ?? cachedModel;
  const m3 = perPowerModels.get('lasha') ?? cachedModel;
  if (!m0 || !m1 || !m2 || !m3) {
    _all4Handles = null;
    _all4EvalFn = null;
    return;
  }
  const h0 = m0.getNativeGraphHandle();
  const h1 = m1.getNativeGraphHandle();
  const h2 = m2.getNativeGraphHandle();
  const h3 = m3.getNativeGraphHandle();
  if (!h0 || !h1 || !h2 || !h3) {
    _all4Handles = null;
    _all4EvalFn = null;
    return;
  }
  _all4Handles = [h0, h1, h2, h3];
  _all4EvalFn = nativeGr.evalAll4;
}

export function loadModel(json: ModelJson): void {
  const prev = cachedModel;
  const next = Mlp.fromJson(json);
  ownedModels.add(next);
  cachedModel = next;
  if (prev !== next) disposeIfOwned(prev);
  refreshNativeAll4Cache();
}

export function loadModelForPower(power: Power, json: ModelJson): void {
  const prev = perPowerModels.get(power);
  const next = Mlp.fromJson(json);
  ownedModels.add(next);
  perPowerModels.set(power, next);
  if (prev !== next) disposeIfOwned(prev);
  refreshNativeAll4Cache();
}

/** Swap a pre-compiled (caller-cached) Mlp into a power slot without cloning
 *  weights or allocating native C buffers. Caller owns disposal. */
export function setModelForPower(power: Power, model: Mlp): void {
  const prev = perPowerModels.get(power);
  perPowerModels.set(power, model);
  if (prev !== model) disposeIfOwned(prev);
  refreshNativeAll4Cache();
}

export function loadPolicyModelForPower(power: Power, json: ModelJson): void {
  const prev = perPowerPolicyModels.get(power);
  const next = Mlp.fromJson(json);
  ownedModels.add(next);
  perPowerPolicyModels.set(power, next);
  if (prev !== next) disposeIfOwned(prev);
  refreshNativeAll4Cache();
}

export function clearModel(): void {
  const prevGlobal = cachedModel;
  cachedModel = null;
  disposeIfOwned(prevGlobal);
  clearPerPowerModels();
}

export function clearPerPowerModels(): void {
  for (const m of perPowerModels.values()) disposeIfOwned(m);
  for (const m of perPowerPolicyModels.values()) disposeIfOwned(m);
  perPowerModels.clear();
  perPowerPolicyModels.clear();
  refreshNativeAll4Cache();
}

export function hasModel(): boolean {
  return cachedModel !== null || perPowerModels.size > 0;
}

export function modelForPowerLoaded(power: Power): boolean {
  return perPowerModels.has(power);
}

export function hasPolicyHeadFor(power: Power): boolean {
  const model = perPowerPolicyModels.get(power) ?? perPowerModels.get(power) ?? cachedModel;
  return model !== null && model !== undefined && model.hasPolicyHead();
}

/**
 * Convenience: load 4 models at once (one per power) by name.
 * `models[i]` corresponds to POWERS[i].
 */
export function loadModelsForPowers(models: Record<Power, ModelJson>): void {
  for (const p of POWERS) {
    loadModelForPower(p, models[p]);
  }
}

// Reusable scratch buffers for zero-alloc native batched evaluation.
// Strictly synchronous — never escaped to callers.
const _featScratch = new Float32Array(FEATURE_DIM);
const _handCards = new Int32Array(64);
const _handOffsets = new Int32Array(5);
const _valsOut = new Float32Array(4);

export function evaluateLearned(state: GameState, power: Power): number {
  if (state.winners !== null) {
    return state.winners.includes(power) ? 1.0 : 0.0;
  }
  const model = perPowerModels.get(power) ?? cachedModel;
  if (model === null || model === undefined) {
    throw new Error(`evaluateLearned: no model loaded for ${power}`);
  }
  // Pass `power` as the viewpoint so the model only sees the calling power's
  // own hand contents (not opponents' — those are hidden info).
  const x = extractFeaturesInto(state, power, _featScratch);
  // Scalar value head (outDim=1) directly predicts P(viewpoint wins) via
  // sigmoid. Brief mid-target experiment used outDim=2 (end, mid) — those
  // models are tolerated and read column 0 (end). Multi-power head
  // (outDim=4) outputs per-power softmax; extract the viewpoint's component.
  return model.forwardValue(x, powerIndex(power));
}

/**
 * Per-power leaf evaluation in one pass. Extracts features once and re-encodes
 * the hand block for each viewpoint, then runs forward through each viewpoint's
 * model. ~4× faster than calling evaluateLearned 4 times because the
 * viewpoint-independent feature work is shared.
 */
export function evaluateAllPowersLearned(state: GameState): Record<Power, number> {
  if (state.winners !== null) {
    const winners = state.winners;
    return {
      xarm: winners.includes('xarm') ? 1.0 : 0.0,
      gormen: winners.includes('gormen') ? 1.0 : 0.0,
      tenzen: winners.includes('tenzen') ? 1.0 : 0.0,
      lasha: winners.includes('lasha') ? 1.0 : 0.0,
    };
  }
  if (_all4Handles !== null && _all4EvalFn !== null) {
    extractFeaturesInto(state, 'xarm', _featScratch);
    fillAllHandCardIndices(state, _handCards, _handOffsets);
    _all4EvalFn(
      _all4Handles[0], _all4Handles[1], _all4Handles[2], _all4Handles[3],
      _featScratch, FEATURE_DIM, HAND_BLOCK_OFFSET, HAND_BLOCK_DIM,
      _handCards, _handOffsets, -1, _valsOut, null,
    );
    return {
      xarm: _valsOut[0]!,
      gormen: _valsOut[1]!,
      tenzen: _valsOut[2]!,
      lasha: _valsOut[3]!,
    };
  }
  const features = extractFeaturesAllPowers(state);
  const result = { xarm: 0, gormen: 0, tenzen: 0, lasha: 0 } as Record<Power, number>;
  for (const p of POWERS) {
    const model = perPowerModels.get(p) ?? cachedModel;
    if (model === null || model === undefined) {
      throw new Error(`evaluateLearned: no model loaded for ${p}`);
    }
    result[p] = model.forwardValue(features[p], powerIndex(p));
  }
  return result;
}

function valueForPowerOutput(output: Float32Array, power: Power): number {
  return (output.length === 1 || output.length === 2) ? output[0]! : output[powerIndex(power)]!;
}

/**
 * Combined leaf evaluation for MCTS expansion. It evaluates all four value
 * heads and, for `policyPower`, also returns that power's policy distribution
 * from the same trunk pass used for its value.
 */
export function evaluateAllPowersAndPolicyLearned(
  state: GameState,
  policyPower: Power,
): { values: Record<Power, number>; policy: Float32Array | null } {
  if (state.winners !== null) {
    return { values: evaluateAllPowersLearned(state), policy: null };
  }
  if (_all4Handles !== null && _all4EvalFn !== null && (perPowerPolicyModels.size === 0 || !perPowerPolicyModels.has(policyPower))) {
    extractFeaturesInto(state, 'xarm', _featScratch);
    fillAllHandCardIndices(state, _handCards, _handOffsets);
    const policy = new Float32Array(541);
    const polIdx = powerIndex(policyPower);
    _all4EvalFn(
      _all4Handles[0], _all4Handles[1], _all4Handles[2], _all4Handles[3],
      _featScratch, FEATURE_DIM, HAND_BLOCK_OFFSET, HAND_BLOCK_DIM,
      _handCards, _handOffsets, polIdx, _valsOut, policy,
    );
    return {
      values: {
        xarm: _valsOut[0]!,
        gormen: _valsOut[1]!,
        tenzen: _valsOut[2]!,
        lasha: _valsOut[3]!,
      },
      policy,
    };
  }
  const features = extractFeaturesAllPowers(state);
  const values = { xarm: 0, gormen: 0, tenzen: 0, lasha: 0 } as Record<Power, number>;
  let policy: Float32Array | null = null;

  for (const p of POWERS) {
    const model = perPowerModels.get(p) ?? cachedModel;
    if (model === null || model === undefined) {
      throw new Error(`evaluateLearned: no model loaded for ${p}`);
    }

    if (p === policyPower) {
      const polOverride = perPowerPolicyModels.get(p);
      if (polOverride && polOverride.hasPolicyHead()) {
        values[p] = model.forwardValue(features[p], powerIndex(p));
        policy = polOverride.forwardWithPolicy(features[p], p).policy;
      } else if (model.hasPolicyHead()) {
        const out = model.forwardWithPolicy(features[p], p);
        values[p] = valueForPowerOutput(out.value, p);
        policy = out.policy;
      } else {
        values[p] = model.forwardValue(features[p], powerIndex(p));
      }
    } else {
      values[p] = model.forwardValue(features[p], powerIndex(p));
    }
  }

  return { values, policy };
}

/**
 * Returns the policy distribution from the model's policy head, viewed from
 * `power`'s perspective. Returns null if the loaded model has no policy head
 * or no model is loaded — caller should fall back to uniform priors.
 */
export function policyForState(state: GameState, power: Power): Float32Array | null {
  const model = perPowerPolicyModels.get(power) ?? perPowerModels.get(power) ?? cachedModel;
  if (model === null || model === undefined) return null;
  if (!model.hasPolicyHead()) return null;
  const x = extractFeaturesInto(state, power, _featScratch);
  const { policy } = model.forwardWithPolicy(x, power);
  return policy;
}
