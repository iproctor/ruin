import { createInitialState } from '@ruin/engine';
import { execFileSync } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import { Mlp, type GraphRegionJson, type ModelJson } from '../learn/mlp.js';
import { extractFeatures, POWERS } from '../learn/features.js';
import { clearModel, loadModelForPower } from '../learn/evaluator.js';
import { runMctsWithStats } from '../mcts/search.js';

describe('GraphRegionNet (v6) inference & MCTS integration', () => {
  const tmpPath = `/tmp/gr_jest_parity_${process.pid}.json`;
  let modelJson: GraphRegionJson;
  let testX: number[][];
  let pyVals: number[];
  let pyPols: number[][];

  beforeAll(() => {
    execFileSync('python3', [
      '-c',
      `
import json, sys, numpy as np
sys.path.insert(0, "scripts")
from graph_net import GraphRegionNet
net = GraphRegionNet(d=48, dk=8, feature_dim=870, seed=42)
rng = np.random.default_rng(7)
X = (rng.uniform(0, 1, (4, 870)) * (rng.uniform(0, 1, (4, 870)) < 0.25)).astype(np.float32)
v, p, _ = net.forward(X)
json.dump({
  "model": net.to_json(870, iter_num=1),
  "X": X.tolist(),
  "v": v[:, 0].tolist(),
  "p": p.tolist(),
}, open(${JSON.stringify(tmpPath)}, "w"))
`,
    ]);
    const data = JSON.parse(readFileSync(tmpPath, 'utf-8'));
    modelJson = data.model as GraphRegionJson;
    testX = data.X as number[][];
    pyVals = data.v as number[];
    pyPols = data.p as number[][];
  });

  afterAll(() => {
    clearModel();
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
  });

  test('native C matches Python GraphRegionNet to < 1e-5 on value and all 541 policy slots', () => {
    const net = Mlp.fromJson(modelJson);
    expect(net.hasPolicyHead()).toBe(true);
    let maxValErr = 0;
    let maxPolErr = 0;
    for (let i = 0; i < testX.length; i++) {
      const x = new Float32Array(testX[i]!);
      const vOnly = net.forwardValue(x, 0);
      const { value, policy } = net.forwardWithPolicy(x);
      expect(policy.length).toBe(541);
      expect(Math.abs(vOnly - value[0]!)).toBeLessThan(1e-6);
      maxValErr = Math.max(maxValErr, Math.abs(value[0]! - pyVals[i]!));
      for (let j = 0; j < 541; j++) {
        maxPolErr = Math.max(maxPolErr, Math.abs(policy[j]! - pyPols[i]![j]!));
      }
    }
    expect(maxValErr).toBeLessThan(1e-5);
    expect(maxPolErr).toBeLessThan(1e-5);
  });

  test('GraphRegionNet (541 slots) coexists with legacy 298-slot anchor models inside MCTS', () => {
    const legacy = JSON.parse(readFileSync(new URL('../../data/model_xarm.json', import.meta.url), 'utf8')) as ModelJson;
    loadModelForPower('xarm', legacy);
    loadModelForPower('gormen', modelJson);
    loadModelForPower('tenzen', legacy);
    loadModelForPower('lasha', modelJson);

    const base = createInitialState({
      gameId: 'gr-mcts-test',
      activePowers: [...POWERS],
      playerTypes: { xarm: 'ai', gormen: 'ai', tenzen: 'ai', lasha: 'ai' },
      seed: 11,
    });
    const state = {
      ...base,
      phase: 'summoning' as const,
      pendingAction: { waitingFor: 'gormen' as const, actionKind: 'summoning_action' as const, context: {} },
    };
    const x = extractFeatures(state, 'gormen');
    expect(x.length).toBe(870);

    const stats = runMctsWithStats(state, 'gormen', {
      iterations: 40,
      timeMs: 5000,
      determinizations: 2,
      rolloutDepth: -1,
    });
    expect(stats.visitCounts.length).toBeGreaterThan(0);
    expect(stats.rootQ).toBeDefined();
  });
});
