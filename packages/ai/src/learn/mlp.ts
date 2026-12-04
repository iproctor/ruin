import { FEATURE_DIM, POWERS } from './features.js';
import {
  loadNativeMlp, loadNativeMlpValueOnly, loadNativeMlpBf16, loadNativeGraphRegion, toBf16,
  type NativeMlpForward, type NativeMlpValueOnly, type NativeGraphRegion,
} from './native-mlp.js';

/**
 * MLP inference (pure TS, single-example forward pass).
 *
 * Compatible with both:
 *   - v2 MLP JSON produced by scripts/train_mlp.py (layers list)
 *   - v1 linear JSON produced by the old TS trainer (W/b flat)
 *
 * Only forward is implemented. Training lives in Python.
 */

type Activation = 'relu' | 'leaky_relu' | 'softmax' | 'linear' | 'sigmoid';

interface LayerJson {
  // Row-major: W[i_in][j_out] — Python's numpy .tolist() on (in, out) shape
  W: number[][];
  b: number[];
  activation: Activation;
}

export interface MlpJson {
  version: 2;
  type: 'mlp';
  featureDim: number;
  layers: LayerJson[];
}

// Dual-head MLP: shared trunk + value head + policy head.
// `layers` describes the shared trunk plus the value head (last layer).
// Either:
//   - `policyHead`: a single output layer branching off the LAST HIDDEN layer
//     (legacy: trunk_a2 -> Wp -> softmax)
//   - `policyLayers`: a list of layers applied in sequence from the last
//     hidden activation. Lets the policy branch carry its own ReLU hidden
//     layer (trunk_a2 -> Wph -> ReLU -> Wp -> softmax).
export interface DualHeadMlpJson {
  version: 3;
  type: 'mlp_dual';
  featureDim: number;
  actionDim: number;
  layers: LayerJson[];
  policyHead?: LayerJson;
  policyLayers?: LayerJson[];
}

// v4: shared trunk + value head + per-power policy heads.
// Each power has its own policy head so policy gradients don't interfere
// across powers. The shared trunk and value head are identical to v3.
export interface MultiPolicyMlpJson {
  version: 4;
  type: 'mlp_multi_policy';
  featureDim: number;
  actionDim: number;
  layers: LayerJson[];
  policyHeads: Record<string, LayerJson>;  // keyed by power name
}

// v5: per-power bundle — 4 independent v3 models in one file.
// Each power has its own trunk + value + policy head.
export interface PerPowerBundleJson {
  version: 5;
  type: 'per_power_bundle';
  featureDim: number;
  actionDim: number;
  iter?: number;
  models: Record<string, DualHeadMlpJson>;
}

// v6: Region-Equivariant Graph Network (GraphRegionNet).
export interface GraphRegionJson {
  version: 6;
  type: 'graph_region';
  featureDim: number;
  actionDim: number;
  iter?: number;
  D: number;
  DK: number;
  leakySlope: number;
  regionIndices: number[][];
  globalIndices: number[];
  adj: number[][];
  adjNorm: number[][];
  weights: Record<string, number[] | number[][]>;
}

// Legacy v1 format for backward compat
export interface LinearJson {
  version: 1;
  featureDim: number;
  numClasses: number;
  W: number[][]; // [class][feature]
  b: number[];
}

export type ModelJson = MlpJson | DualHeadMlpJson | MultiPolicyMlpJson | PerPowerBundleJson | GraphRegionJson | LinearJson;

const FLT_MIN = 1.1754943508222875e-38;

function flushDenormals(w: Float32Array): void {
  for (let i = 0; i < w.length; i++) {
    const v = w[i]!;
    if (v !== 0 && v < FLT_MIN && v > -FLT_MIN) w[i] = 0;
  }
}

interface CompiledLayer {
  W: Float32Array;    // flat row-major, length inDim*outDim; row i starts at i*outDim
  outDim: number;
  inDim: number;
  b: Float32Array;
  activation: Activation;
}

function compileLayer(layer: LayerJson): CompiledLayer {
  const inDim = layer.W.length;
  const outDim = layer.W[0]!.length;
  const W = new Float32Array(inDim * outDim);
  for (let i = 0; i < inDim; i++) {
    const row = layer.W[i]!;
    for (let jj = 0; jj < outDim; jj++) W[i * outDim + jj] = row[jj]!;
  }
  return { W, inDim, outDim, b: new Float32Array(layer.b), activation: layer.activation };
}

function applyLayer(input: Float32Array, layer: CompiledLayer, out: Float32Array): void {
  const { inDim, outDim, W, b } = layer;
  for (let j = 0; j < outDim; j++) out[j] = b[j]!;
  for (let i = 0; i < inDim; i++) {
    const xi = input[i]!;
    if (xi === 0) continue;
    const rowOff = i * outDim;
    for (let j = 0; j < outDim; j++) {
      out[j]! += W[rowOff + j]! * xi;
    }
  }
  if (layer.activation === 'relu') {
    for (let j = 0; j < outDim; j++) if (out[j]! < 0) out[j] = 0;
  } else if (layer.activation === 'leaky_relu') {
    for (let j = 0; j < outDim; j++) if (out[j]! < 0) out[j] = 0.01 * out[j]!;
  } else if (layer.activation === 'softmax') {
    let maxv = out[0]!;
    for (let j = 1; j < outDim; j++) if (out[j]! > maxv) maxv = out[j]!;
    let s = 0;
    for (let j = 0; j < outDim; j++) { out[j] = Math.exp(out[j]! - maxv); s += out[j]!; }
    for (let j = 0; j < outDim; j++) out[j] = out[j]! / s;
  } else if (layer.activation === 'sigmoid') {
    for (let j = 0; j < outDim; j++) out[j] = 1 / (1 + Math.exp(-out[j]!));
  }
}

export class Mlp {
  layers: CompiledLayer[];
  // Policy branch (applied in order from last-hidden activation). Empty = no
  // policy head loaded. One entry = legacy single-projection. Two+ entries =
  // hidden + projection.
  policyChain: CompiledLayer[];
  perPowerPolicyHeads: Map<string, CompiledLayer> | null;
  private scratchA: Float32Array;
  private scratchB: Float32Array;
  private scratchC: Float32Array;
  private scratchD: Float32Array;
  // Native fast path. When loaded, applies only to the canonical 3-trunk +
  // shared policyChain shape (1 layer), which is what train_mlp.py emits.
  // Other shapes (perPowerPolicyHeads, policyChain length != 1) fall through
  // to the JS path. The native function is cached at module load.
  private native: NativeMlpForward | null;
  private nativeValueOnly: NativeMlpValueOnly | null;
  private nativeOk: boolean;

  constructor(
    layers: CompiledLayer[],
    policyChain: CompiledLayer[] = [],
    perPowerPolicyHeads: Map<string, CompiledLayer> | null = null,
  ) {
    this.layers = layers;
    this.policyChain = policyChain;
    this.perPowerPolicyHeads = perPowerPolicyHeads;
    // Flush denormal weights to zero. L2 decay leaves a large share of dead
    // weights in the denormal range (38% of xarm's W1 at iter 4134); on Intel
    // every multiply by one takes a microcode assist, which made the native
    // forward ~13x slower on the i9 coordinator than on the Ryzen workers.
    // Their contribution to any output is ~1e-38, so zeroing them is exact
    // in practice.
    for (const l of layers) flushDenormals(l.W);
    for (const l of policyChain) flushDenormals(l.W);
    if (perPowerPolicyHeads) for (const l of perPowerPolicyHeads.values()) flushDenormals(l.W);
    let maxDim = 0;
    for (const l of layers) if (l.outDim > maxDim) maxDim = l.outDim;
    for (const l of policyChain) if (l.outDim > maxDim) maxDim = l.outDim;
    if (perPowerPolicyHeads) {
      for (const h of perPowerPolicyHeads.values()) if (h.outDim > maxDim) maxDim = h.outDim;
    }
    this.scratchA = new Float32Array(maxDim);
    this.scratchB = new Float32Array(maxDim);
    this.scratchC = new Float32Array(maxDim);
    this.scratchD = new Float32Array(maxDim);
    // Native is usable only for the canonical shape: 3-layer trunk
    // (in→h1→h2→value) + one-layer policy head from h2. That covers
    // every model train_mlp.py currently emits.
    this.native = loadNativeMlp();
    this.nativeValueOnly = loadNativeMlpValueOnly();
    this.nativeOk = (
      this.native !== null
      && this.layers.length === 3
      && this.layers[0]!.activation === 'relu'
      && this.layers[1]!.activation === 'relu'
      && (this.layers[2]!.outDim !== 2 || this.layers[2]!.activation === 'softmax')
      && this.policyChain.length <= 1
      && (this.perPowerPolicyHeads === null || this.perPowerPolicyHeads.size === 0)
    );
    // bf16 trunk: keep a bf16 copy of W1/W2 and route both native entry
    // points through the bf16 kernels. The fp32 W1/W2 are still what the
    // wrappers receive; they're ignored in favour of the bf16 copies.
    const bf16 = this.nativeOk ? loadNativeMlpBf16() : null;
    if (bf16 !== null) {
      const W1h = toBf16(this.layers[0]!.W);
      const W2h = toBf16(this.layers[1]!.W);
      this.native = ((_W1, b1, _W2, b2, Wv, bv, Wp, bp, input, h1Buf, h2Buf, valueOut, policyOut, inDim, h1, h2, valueDim, policyDim) => {
        bf16.forward(W1h, b1, W2h, b2, Wv, bv, Wp, bp, input, h1Buf, h2Buf, valueOut, policyOut, inDim, h1, h2, valueDim, policyDim);
      }) as NativeMlpForward;
      this.nativeValueOnly = ((_W1, b1, _W2, b2, Wv, bv, input, h1Buf, h2Buf, valueOut, inDim, h1, h2, valueDim) =>
        bf16.valueOnly(W1h, b1, W2h, b2, Wv, bv, input, h1Buf, h2Buf, valueOut, inDim, h1, h2, valueDim)
      ) as NativeMlpValueOnly;
    }
  }

  /** Release any native C-heap resources held by this model. */
  dispose(): void {
    // Plain JS/bf16 MLP holds only JS TypedArrays — nothing to free.
  }

  /** Native C GraphRegionCtx handle when backed by GraphRegionMlp, else null. */
  getNativeGraphHandle(): unknown | null {
    return null;
  }

  /**
   * Value-head fast path for MCTS leaf evaluation. It avoids policy-head work
   * and output allocation when callers only need one scalar value.
   */
  forwardValue(x: Float32Array, powerIdx: number): number {
    if (this.nativeOk && this.nativeValueOnly !== null) {
      const W1Layer = this.layers[0]!;
      const W2Layer = this.layers[1]!;
      const Wv = this.layers[2]!;
      const valueOut = this.scratchC.subarray(0, Wv.outDim);
      this.nativeValueOnly(
        W1Layer.W, W1Layer.b,
        W2Layer.W, W2Layer.b,
        Wv.W, Wv.b,
        x,
        this.scratchA, this.scratchB, valueOut,
        W1Layer.inDim, W1Layer.outDim, W2Layer.outDim, Wv.outDim,
      );
      return (Wv.outDim === 1 || Wv.outDim === 2) ? valueOut[0]! : valueOut[powerIdx]!;
    }

    let input = x;
    let scratchIdx = 0;
    const scratches = [this.scratchA, this.scratchB];
    for (let li = 0; li < this.layers.length; li++) {
      const out = scratches[scratchIdx]!;
      scratchIdx ^= 1;
      applyLayer(input, this.layers[li]!, out);
      input = out;
    }
    const lastOut = this.layers[this.layers.length - 1]!.outDim;
    return (lastOut === 1 || lastOut === 2) ? input[0]! : input[powerIdx]!;
  }

  /** Value-only forward pass. Returns the final-layer (softmax) output. */
  forward(x: Float32Array): Float32Array {
    // Native path: dummy policy outputs are discarded. Slight waste vs a
    // dedicated value-only native call, but the trunk dominates so it's <5%.
    if (this.nativeOk && this.policyChain.length === 1) {
      const W1Layer = this.layers[0]!;
      const W2Layer = this.layers[1]!;
      const Wv = this.layers[2]!;
      const Wp = this.policyChain[0]!;
      const valueResult = new Float32Array(Wv.outDim);
      const policyDummy = this.scratchC.subarray(0, Wp.outDim);
      this.native!(
        W1Layer.W, W1Layer.b,
        W2Layer.W, W2Layer.b,
        Wv.W, Wv.b,
        Wp.W, Wp.b,
        x,
        this.scratchA, this.scratchB,
        valueResult, policyDummy,
        W1Layer.inDim, W1Layer.outDim, W2Layer.outDim, Wv.outDim, Wp.outDim,
      );
      return valueResult;
    }
    let input = x;
    let scratchIdx = 0;
    const scratches = [this.scratchA, this.scratchB];
    for (let li = 0; li < this.layers.length; li++) {
      const out = scratches[scratchIdx]!;
      scratchIdx ^= 1;
      applyLayer(input, this.layers[li]!, out);
      input = out;
    }
    const lastOut = this.layers[this.layers.length - 1]!.outDim;
    const result = new Float32Array(lastOut);
    for (let j = 0; j < lastOut; j++) result[j] = input[j]!;
    return result;
  }

  /**
   * Dual-head forward pass: returns both value probs and policy probs.
   * Throws if the model has no policy head loaded.
   *
   * The policy head branches off the LAST HIDDEN layer (the input to the
   * value head), so we run trunk -> last_hidden, then run two heads in
   * parallel from there.
   *
   * When per-power policy heads are available and `power` is given, uses
   * that power's dedicated head. Falls back to the shared head otherwise.
   */
  forwardWithPolicy(x: Float32Array, power?: string): { value: Float32Array; policy: Float32Array } {
    // Per-power policy head still uses the legacy single-layer path.
    const perPower = power !== undefined ? this.perPowerPolicyHeads?.get(power) : undefined;
    const useChain = perPower === undefined && this.policyChain.length > 0;
    if (perPower === undefined && this.policyChain.length === 0) {
      throw new Error('Mlp.forwardWithPolicy: no policy head loaded');
    }
    // Native fast path: shared trunk + single policy-head layer. ~9× faster
    // per call than the JS implementation.
    if (this.nativeOk && useChain && this.policyChain.length === 1) {
      const W1Layer = this.layers[0]!;
      const W2Layer = this.layers[1]!;
      const Wv = this.layers[2]!;
      const Wp = this.policyChain[0]!;
      const valueResult = new Float32Array(Wv.outDim);
      const policyResult = new Float32Array(Wp.outDim);
      this.native!(
        W1Layer.W, W1Layer.b,
        W2Layer.W, W2Layer.b,
        Wv.W, Wv.b,
        Wp.W, Wp.b,
        x,
        this.scratchA, this.scratchB,
        valueResult, policyResult,
        W1Layer.inDim, W1Layer.outDim, W2Layer.outDim, Wv.outDim, Wp.outDim,
      );
      return { value: valueResult, policy: policyResult };
    }
    // Run trunk: all layers EXCEPT the last (which is the value head).
    let input = x;
    let scratchIdx = 0;
    const scratches = [this.scratchA, this.scratchB];
    const trunkLayers = this.layers.length - 1;
    for (let li = 0; li < trunkLayers; li++) {
      const out = scratches[scratchIdx]!;
      scratchIdx ^= 1;
      applyLayer(input, this.layers[li]!, out);
      input = out;
    }
    // `input` is now the last-hidden activation. Run value head.
    const valueHead = this.layers[trunkLayers]!;
    const valueOut = scratches[scratchIdx]!;
    applyLayer(input, valueHead, valueOut);

    // Policy: either chain (one or more layers) or single per-power head.
    let policyOut: Float32Array;
    let policyOutDim: number;
    if (useChain) {
      const polScratches = [this.scratchC, this.scratchD];
      let polInput = input;
      let polIdx = 0;
      for (let li = 0; li < this.policyChain.length; li++) {
        const out = polScratches[polIdx]!;
        polIdx ^= 1;
        applyLayer(polInput, this.policyChain[li]!, out);
        polInput = out;
      }
      policyOut = polInput;
      policyOutDim = this.policyChain[this.policyChain.length - 1]!.outDim;
    } else {
      policyOut = this.scratchC;
      applyLayer(input, perPower!, policyOut);
      policyOutDim = perPower!.outDim;
    }

    const valueResult = new Float32Array(valueHead.outDim);
    for (let j = 0; j < valueHead.outDim; j++) valueResult[j] = valueOut[j]!;
    const policyResult = new Float32Array(policyOutDim);
    for (let j = 0; j < policyOutDim; j++) policyResult[j] = policyOut[j]!;
    return { value: valueResult, policy: policyResult };
  }

  hasPolicyHead(): boolean {
    return this.policyChain.length > 0 || (this.perPowerPolicyHeads !== null && this.perPowerPolicyHeads.size > 0);
  }

  /** Returns true if `j` is a v5 per-power bundle (needs special handling). */
  static isBundle(j: ModelJson): j is PerPowerBundleJson {
    return (j as PerPowerBundleJson).version === 5;
  }

  /** Load a v5 bundle: returns a Map of power → Mlp. */
  static fromBundle(j: PerPowerBundleJson): Map<string, Mlp> {
    const result = new Map<string, Mlp>();
    for (const [power, sub] of Object.entries(j.models)) {
      result.set(power, Mlp.fromJson(sub));
    }
    return result;
  }

  static fromJson(j: ModelJson): Mlp {
    if (Mlp.isBundle(j)) {
      // For callers that expect a single Mlp, return the first power's model.
      const first = Object.values(j.models)[0]!;
      return Mlp.fromJson(first);
    }
    if ((j as GraphRegionJson).version === 6 && (j as GraphRegionJson).type === 'graph_region') {
      return new GraphRegionMlp(j as GraphRegionJson) as unknown as Mlp;
    }

    // Allow older models (smaller featureDim) to load by zero-padding the
    // first layer's W1 rows for the new feature positions. New features then
    // contribute nothing to the output until training updates those rows.
    // This keeps feature additions append-only AND keeps old checkpoints
    // usable during the transition.
    const oldFeatureDim = j.featureDim;
    if (oldFeatureDim > FEATURE_DIM) {
      throw new Error(`Mlp: model featureDim ${oldFeatureDim} > code ${FEATURE_DIM} — can't shrink`);
    }

    const compiled: CompiledLayer[] = [];
    const policyChain: CompiledLayer[] = [];
    let perPowerPolicyHeads: Map<string, CompiledLayer> | null = null;

    // Patch any layer whose inDim == oldFeatureDim < FEATURE_DIM by appending
    // zero rows to reach FEATURE_DIM. Only W1 (the first trunk layer) actually
    // consumes the input vector, but pad any matching layer for safety.
    const padLayer = (layer: LayerJson): LayerJson => {
      const inDim = layer.W.length;
      if (inDim === oldFeatureDim && inDim < FEATURE_DIM) {
        const outDim = layer.W[0]!.length;
        const padded: number[][] = layer.W.map(row => row);
        for (let pad = inDim; pad < FEATURE_DIM; pad++) {
          padded.push(new Array(outDim).fill(0));
        }
        return { ...layer, W: padded };
      }
      return layer;
    };

    const multi = j as MultiPolicyMlpJson;
    const dual = j as DualHeadMlpJson;
    if (multi.version === 4 && multi.policyHeads) {
      for (const layer of multi.layers) compiled.push(compileLayer(padLayer(layer)));
      perPowerPolicyHeads = new Map();
      for (const [power, head] of Object.entries(multi.policyHeads)) {
        perPowerPolicyHeads.set(power, compileLayer(head));
      }
    } else if (dual.version === 3 && (dual.policyHead || dual.policyLayers)) {
      for (const layer of dual.layers) compiled.push(compileLayer(padLayer(layer)));
      if (dual.policyLayers && dual.policyLayers.length > 0) {
        for (const layer of dual.policyLayers) policyChain.push(compileLayer(layer));
      } else if (dual.policyHead) {
        policyChain.push(compileLayer(dual.policyHead));
      }
    } else if ((j as MlpJson).layers) {
      // v2 MLP
      for (const layer of (j as MlpJson).layers) compiled.push(compileLayer(padLayer(layer)));
    } else {
      // v1 linear — skip pad (unlikely to encounter during this transition)
      const lin = j as LinearJson;
      const inDim = lin.featureDim;
      const outDim = lin.numClasses;
      const W = new Float32Array(inDim * outDim);
      for (let i = 0; i < inDim; i++) {
        for (let c = 0; c < outDim; c++) W[i * outDim + c] = lin.W[c]![i]!;
      }
      compiled.push({ W, inDim, outDim, b: new Float32Array(lin.b), activation: 'softmax' });
    }

    // Validate value head output: either POWERS.length (full 4-way softmax)
    // or 1 (scalar P(viewpoint wins), for focus-trained models). The scalar
    // form uses sigmoid activation; the 4-way uses softmax.
    const last = compiled[compiled.length - 1]!;
    if (last.outDim !== POWERS.length && last.outDim !== 1 && last.outDim !== 2) {
      throw new Error(`Mlp: value head output dim ${last.outDim} not in {1 (scalar end), 2 (scalar end+mid), ${POWERS.length} (multi-power)}`);
    }

    return new Mlp(compiled, policyChain, perPowerPolicyHeads);
  }
}

// ── GraphRegionMlp (v6: region-equivariant GNN) ──────────────────────────────

const GRAPH_WEIGHT_ORDER = [
  'Wg', 'bg', 'gg', 'btg',
  'Wr', 'Wgr', 'br', 'gr', 'btr',
  'Wmp1a', 'bmp1a', 'gmp1', 'btmp1', 'Wmp1b', 'bmp1b',
  'Wmp2a', 'bmp2a', 'gmp2', 'btmp2', 'Wmp2b', 'bmp2b',
  'W_res', 'b_res', 'W_card', 'b_card',
  'W_msrc', 'W_mdst', 'b_mv', 'W_mq', 'W_mk', 'adj_b',
  'W_pass', 'b_pass',
  'Wv1', 'bv1', 'gv1', 'btv1', 'Wv2', 'bv2',
] as const;

function flattenParam(v: number[] | number[][]): Float32Array {
  if (v.length === 0) return new Float32Array(0);
  if (Array.isArray(v[0])) {
    const mat = v as number[][];
    const rows = mat.length;
    const cols = mat[0]!.length;
    const out = new Float32Array(rows * cols);
    for (let i = 0; i < rows; i++) {
      const row = mat[i]!;
      for (let j = 0; j < cols; j++) out[i * cols + j] = row[j]!;
    }
    flushDenormals(out);
    return out;
  }
  const arr = new Float32Array(v as number[]);
  flushDenormals(arr);
  return arr;
}

const graphRegionFinalizer = new FinalizationRegistry<{ destroy: (h: unknown) => void; handle: unknown }>(
  ({ destroy, handle }) => {
    try { destroy(handle); } catch { /* ignore */ }
  },
);

function lnLreluInplace(x: Float32Array, off: number, gamma: Float32Array, beta: Float32Array, n: number, slope: number): void {
  let mean = 0;
  for (let i = 0; i < n; i++) mean += x[off + i]!;
  mean /= n;
  let vr = 0;
  for (let i = 0; i < n; i++) {
    const d = x[off + i]! - mean;
    vr += d * d;
  }
  const invStd = 1 / Math.sqrt(vr / n + 1e-5);
  for (let i = 0; i < n; i++) {
    const y = (x[off + i]! - mean) * invStd * gamma[i]! + beta[i]!;
    x[off + i] = y > 0 ? y : slope * y;
  }
}

function linearInto(
  inp: Float32Array, inpOff: number,
  W: Float32Array, b: Float32Array | null,
  out: Float32Array, outOff: number,
  inDim: number, outDim: number,
): void {
  if (b !== null) {
    for (let j = 0; j < outDim; j++) out[outOff + j] = b[j]!;
  } else {
    for (let j = 0; j < outDim; j++) out[outOff + j] = 0;
  }
  for (let i = 0; i < inDim; i++) {
    const xi = inp[inpOff + i]!;
    if (xi === 0) continue;
    const rowOff = i * outDim;
    for (let j = 0; j < outDim; j++) out[outOff + j]! += W[rowOff + j]! * xi;
  }
}

class GraphRegionMlp {
  private D: number;
  private DK: number;
  private rf: number;
  private gf: number;
  private slope: number;
  private ridx: Int32Array;
  private gidx: Int32Array;
  private adj: Float32Array;
  private adjNorm: Float32Array;
  private w: Record<string, Float32Array>;
  private native: NativeGraphRegion | null;
  private nativeHandle: unknown | null;
  // JS fallback scratch buffers
  private g: Float32Array;
  private gProj: Float32Array;
  private h: Float32Array;
  private hNext: Float32Array;
  private hMean: Float32Array;
  private cat: Float32Array;
  private aa: Float32Array;
  private vpIn: Float32Array;
  private av1: Float32Array;
  private msrc: Float32Array;
  private mdst: Float32Array;
  private mq: Float32Array;
  private mk: Float32Array;
  private res3: Float32Array;
  private card30: Float32Array;

  constructor(j: GraphRegionJson) {
    this.D = j.D;
    this.DK = j.DK;
    this.slope = j.leakySlope ?? 0.01;
    this.rf = j.regionIndices[0]!.length;
    this.gf = j.globalIndices.length;

    this.ridx = new Int32Array(9 * this.rf);
    for (let r = 0; r < 9; r++) {
      const row = j.regionIndices[r]!;
      for (let k = 0; k < this.rf; k++) this.ridx[r * this.rf + k] = row[k]!;
    }
    this.gidx = new Int32Array(j.globalIndices);

    this.adj = new Float32Array(81);
    this.adjNorm = new Float32Array(81);
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        this.adj[r * 9 + c] = j.adj[r]![c]!;
        this.adjNorm[r * 9 + c] = j.adjNorm[r]![c]!;
      }
    }

    this.w = {};
    let totalWeights = 0;
    for (const name of GRAPH_WEIGHT_ORDER) {
      const arr = flattenParam(j.weights[name]!);
      this.w[name] = arr;
      totalWeights += arr.length;
    }

    const D = this.D;
    const DK = this.DK;
    this.g = new Float32Array(D);
    this.gProj = new Float32Array(D);
    this.h = new Float32Array(9 * D);
    this.hNext = new Float32Array(9 * D);
    this.hMean = new Float32Array(D);
    this.cat = new Float32Array(3 * D);
    this.aa = new Float32Array(D);
    this.vpIn = new Float32Array(3 * D);
    this.av1 = new Float32Array(D);
    this.msrc = new Float32Array(27);
    this.mdst = new Float32Array(27);
    this.mq = new Float32Array(9 * 3 * DK);
    this.mk = new Float32Array(9 * 3 * DK);
    this.res3 = new Float32Array(3);
    this.card30 = new Float32Array(30);

    this.native = loadNativeGraphRegion();
    this.nativeHandle = null;
    if (this.native !== null) {
      const packed = new Float32Array(totalWeights);
      let off = 0;
      for (const name of GRAPH_WEIGHT_ORDER) {
        const arr = this.w[name]!;
        packed.set(arr, off);
        off += arr.length;
      }
      const handle = this.native.create(
        D, DK, this.rf, this.gf, this.slope,
        this.ridx, this.gidx, this.adj, this.adjNorm, packed,
      );
      this.nativeHandle = handle;
      if (handle !== null) {
        graphRegionFinalizer.register(
          this,
          { destroy: this.native.destroy, handle },
          this,
        );
      }
    }
  }

  dispose(): void {
    if (this.native !== null && this.nativeHandle !== null) {
      const handle = this.nativeHandle;
      this.nativeHandle = null;
      graphRegionFinalizer.unregister(this);
      this.native.destroy(handle);
    }
  }

  getNativeGraphHandle(): unknown | null {
    return this.nativeHandle;
  }

  hasPolicyHead(): boolean {
    return true;
  }

  private runTrunkJs(x: Float32Array): void {
    const D = this.D;
    const rf = this.rf;
    const gf = this.gf;
    const slope = this.slope;
    const w = this.w;
    const xLen = x.length;

    // 1. Global encoder
    const g = this.g;
    g.set(w.bg!);
    const Wg = w.Wg!;
    for (let i = 0; i < gf; i++) {
      const col = this.gidx[i]!;
      if (col >= xLen) continue;
      const xi = x[col]!;
      if (xi === 0) continue;
      const off = i * D;
      for (let j = 0; j < D; j++) g[j]! += Wg[off + j]! * xi;
    }
    lnLreluInplace(g, 0, w.gg!, w.btg!, D, slope);

    // Precompute g @ Wgr + br
    linearInto(g, 0, w.Wgr!, w.br!, this.gProj, 0, D, D);

    // 2. Region encoder
    const h = this.h;
    const Wr = w.Wr!;
    for (let r = 0; r < 9; r++) {
      const hOff = r * D;
      h.set(this.gProj, hOff);
      const rBase = r * rf;
      for (let i = 0; i < rf; i++) {
        const col = this.ridx[rBase + i]!;
        if (col >= xLen) continue;
        const xi = x[col]!;
        if (xi === 0) continue;
        const wOff = i * D;
        for (let j = 0; j < D; j++) h[hOff + j]! += Wr[wOff + j]! * xi;
      }
      lnLreluInplace(h, hOff, w.gr!, w.btr!, D, slope);
    }

    // 3. Two residual MP layers
    for (let layer = 1; layer <= 2; layer++) {
      const Wa = w[`Wmp${layer}a`]!;
      const ba = w[`bmp${layer}a`]!;
      const gm = w[`gmp${layer}`]!;
      const bt = w[`btmp${layer}`]!;
      const Wb = w[`Wmp${layer}b`]!;
      const bb = w[`bmp${layer}b`]!;

      this.hMean.fill(0);
      for (let r = 0; r < 9; r++) {
        const hOff = r * D;
        for (let j = 0; j < D; j++) this.hMean[j]! += h[hOff + j]!;
      }
      for (let j = 0; j < D; j++) this.hMean[j]! /= 9;

      for (let r = 0; r < 9; r++) {
        const hOff = r * D;
        for (let j = 0; j < D; j++) {
          this.cat[j] = h[hOff + j]!;
          this.cat[D + j] = 0;
          this.cat[2 * D + j] = this.hMean[j]!;
        }
        for (let u = 0; u < 9; u++) {
          const aw = this.adjNorm[r * 9 + u]!;
          if (aw === 0) continue;
          const uOff = u * D;
          for (let j = 0; j < D; j++) this.cat[D + j]! += aw * h[uOff + j]!;
        }
        linearInto(this.cat, 0, Wa, ba, this.aa, 0, 3 * D, D);
        lnLreluInplace(this.aa, 0, gm, bt, D, slope);
        linearInto(this.aa, 0, Wb, bb, this.hNext, hOff, D, D);
        for (let j = 0; j < D; j++) this.hNext[hOff + j]! += h[hOff + j]!;
      }
      h.set(this.hNext);
    }

    // 4. Pool [mean(h), max(h), g]
    for (let j = 0; j < D; j++) {
      this.vpIn[j] = h[j]!;
      this.vpIn[D + j] = h[j]!;
      this.vpIn[2 * D + j] = g[j]!;
    }
    for (let r = 1; r < 9; r++) {
      const hOff = r * D;
      for (let j = 0; j < D; j++) {
        const v = h[hOff + j]!;
        this.vpIn[j]! += v;
        if (v > this.vpIn[D + j]!) this.vpIn[D + j] = v;
      }
    }
    for (let j = 0; j < D; j++) this.vpIn[j]! /= 9;
  }

  private valueHeadJs(): number {
    const D = this.D;
    const w = this.w;
    linearInto(this.vpIn, 0, w.Wv1!, w.bv1!, this.av1, 0, 3 * D, D);
    lnLreluInplace(this.av1, 0, w.gv1!, w.btv1!, D, this.slope);
    let zv = w.bv2![0]!;
    const Wv2 = w.Wv2!;
    for (let i = 0; i < D; i++) zv += this.av1[i]! * Wv2[i]!;
    if (zv > 30) zv = 30;
    else if (zv < -30) zv = -30;
    return 1 / (1 + Math.exp(-zv));
  }

  forwardValue(x: Float32Array, _powerIdx: number): number {
    if (this.native !== null && this.nativeHandle !== null) {
      return this.native.valueOnly(this.nativeHandle, x, x.length);
    }
    this.runTrunkJs(x);
    return this.valueHeadJs();
  }

  forward(x: Float32Array): Float32Array {
    return new Float32Array([this.forwardValue(x, 0)]);
  }

  forwardWithPolicy(x: Float32Array, _power?: string): { value: Float32Array; policy: Float32Array } {
    const policy = new Float32Array(541);
    if (this.native !== null && this.nativeHandle !== null) {
      const v = this.native.forward(this.nativeHandle, x, x.length, policy);
      return { value: new Float32Array([v]), policy };
    }
    this.runTrunkJs(x);
    const v = this.valueHeadJs();
    const D = this.D;
    const DK = this.DK;
    const w = this.w;
    const h = this.h;
    const scale = 1 / Math.sqrt(DK);

    for (let r = 0; r < 9; r++) {
      const hOff = r * D;
      linearInto(h, hOff, w.W_res!, w.b_res!, this.res3, 0, D, 3);
      for (let c = 0; c < 3; c++) policy[(c * 10) * 9 + r] = this.res3[c]!;

      linearInto(h, hOff, w.W_card!, w.b_card!, this.card30, 0, D, 30);
      for (let ci = 0; ci < 30; ci++) policy[270 + ci * 9 + r] = this.card30[ci]!;

      linearInto(h, hOff, w.W_msrc!, null, this.msrc, r * 3, D, 3);
      linearInto(h, hOff, w.W_mdst!, null, this.mdst, r * 3, D, 3);
      linearInto(h, hOff, w.W_mq!, null, this.mq, r * 3 * DK, D, 3 * DK);
      linearInto(h, hOff, w.W_mk!, null, this.mk, r * 3 * DK, D, 3 * DK);
    }

    for (let c = 0; c < 3; c++) {
      const bm = w.b_mv![c]!;
      const ab = w.adj_b![c]!;
      for (let s = 0; s < 9; s++) {
        const ms = this.msrc[s * 3 + c]!;
        const qOff = s * 3 * DK + c * DK;
        for (let r = 0; r < 9; r++) {
          const kOff = r * 3 * DK + c * DK;
          let dot = 0;
          for (let k = 0; k < DK; k++) dot += this.mq[qOff + k]! * this.mk[kOff + k]!;
          policy[(c * 10 + 1 + s) * 9 + r] =
            ms + this.mdst[r * 3 + c]! + dot * scale + bm + ab * this.adj[s * 9 + r]!;
        }
      }
    }

    let passL = w.b_pass![0]!;
    const Wp = w.W_pass!;
    for (let i = 0; i < 3 * D; i++) passL += this.vpIn[i]! * Wp[i]!;
    policy[540] = passL;

    let maxv = policy[0]!;
    for (let i = 1; i < 541; i++) if (policy[i]! > maxv) maxv = policy[i]!;
    let sum = 0;
    for (let i = 0; i < 541; i++) { policy[i] = Math.exp(policy[i]! - maxv); sum += policy[i]!; }
    for (let i = 0; i < 541; i++) policy[i] = policy[i]! / sum;

    return { value: new Float32Array([v]), policy };
  }
}
