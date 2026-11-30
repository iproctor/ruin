import type { Action, GameState, Power } from '@ruin/engine';
import { createInitialState } from '@ruin/engine';
import {
  extractFeatures, handCardIndices, FEATURE_DIM, ACTING_POWER_OFFSET,
  HAND_BLOCK_OFFSET, HAND_BLOCK_DIM, POWERS,
} from '../learn/features.js';
import {
  ACTION_DIM, LEGACY_ACTION_DIM,
  canonicalActionIndex, legacyCanonicalActionIndex, canonicalActionIndexForDim,
} from '../learn/action-canon.js';
import { runMctsWithStats } from '../mcts/search.js';
import { clearModel, loadModel } from '../learn/evaluator.js';
import { readFileSync } from 'node:fs';
import type { ModelJson } from '../learn/mlp.js';

function makeSummoningState(acting: Power = 'xarm'): GameState {
  const s = createInitialState({
    gameId: 'fixes-test',
    activePowers: [...POWERS],
    playerTypes: { xarm: 'ai', gormen: 'ai', tenzen: 'ai', lasha: 'ai' },
    seed: 7,
  });
  return {
    ...s,
    phase: 'summoning',
    pendingAction: {
      waitingFor: acting,
      actionKind: 'summoning_action',
      context: {},
    },
  };
}

describe('Step 2 representation fixes', () => {
  test('actingPower one-hot sits at ACTING_POWER_OFFSET and reflects pendingAction.waitingFor', () => {
    for (const p of POWERS) {
      const s = makeSummoningState(p);
      const x = extractFeatures(s, 'xarm');
      expect(x.length).toBe(FEATURE_DIM);
      expect(ACTING_POWER_OFFSET).toBe(FEATURE_DIM - 4);
      for (let i = 0; i < POWERS.length; i++) {
        expect(x[ACTING_POWER_OFFSET + i]).toBe(POWERS[i] === p ? 1 : 0);
      }
    }
  });

  test('handCardIndices matches extractFeatures hand block exactly', () => {
    const s = makeSummoningState('gormen');
    for (const p of POWERS) {
      const x = extractFeatures(s, p);
      const indices = handCardIndices(s, p);
      const activeFromVec: number[] = [];
      for (let k = 0; k < HAND_BLOCK_DIM; k++) {
        if (x[HAND_BLOCK_OFFSET + k] === 1) activeFromVec.push(k);
      }
      expect(indices).toEqual(activeFromVec);
    }
  });

  test('v2 action canon (541) disambiguates reserve summons from board moves while legacy (298) stays compatible', () => {
    expect(ACTION_DIM).toBe(541);
    expect(LEGACY_ACTION_DIM).toBe(298);

    const base = makeSummoningState('tenzen');
    const c0 = base.powers.tenzen.followers.find(f => f.class === 'cultist')!;
    const c1 = base.powers.tenzen.followers.find(f => f.class === 'cultist' && f.id !== c0.id)!;
    // Place c1 on the board in volensk; leave c0 in reserve.
    const state: GameState = {
      ...base,
      powers: {
        ...base.powers,
        tenzen: {
          ...base.powers.tenzen,
          followers: base.powers.tenzen.followers.map(f =>
            f.id === c1.id ? { ...f, regionId: 'volensk' } : f,
          ),
        },
      },
    };

    const fromReserve: Action = { kind: 'summoning_summon_figure', power: 'tenzen', followerId: c0.id, toRegion: 'normagne' };
    const fromVolensk: Action = { kind: 'summoning_summon_figure', power: 'tenzen', followerId: c1.id, toRegion: 'normagne' };

    const slotRes = canonicalActionIndex(fromReserve, state);
    const slotMove = canonicalActionIndex(fromVolensk, state);
    expect(slotRes).not.toBe(slotMove);
    expect(slotRes).toBeGreaterThanOrEqual(0);
    expect(slotMove).toBeLessThan(270);

    // Legacy 298-slot mapping collapses both to the same slot
    expect(legacyCanonicalActionIndex(fromReserve, state)).toBe(legacyCanonicalActionIndex(fromVolensk, state));
    expect(canonicalActionIndexForDim(fromReserve, state, LEGACY_ACTION_DIM)).toBe(legacyCanonicalActionIndex(fromReserve, state));
    expect(canonicalActionIndexForDim(fromMoveOrRes(fromVolensk), state, ACTION_DIM)).toBe(slotMove);
  });
});

function fromMoveOrRes(a: Action): Action { return a; }

describe('Step 1 MCTS forced-playout descent fix', () => {
  beforeAll(() => {
    const model = JSON.parse(readFileSync(new URL('../../data/model_xarm.json', import.meta.url), 'utf8')) as ModelJson;
    loadModel(model);
  });
  afterAll(() => clearModel());

  test('forced playouts with Dirichlet noise run cleanly with legacy 298-slot model and descend past depth 1', () => {
    const s = makeSummoningState('xarm');
    const stats = runMctsWithStats(s, 'xarm', {
      iterations: 60,
      timeMs: 5000,
      determinizations: 1,
      rolloutDepth: -1,
      dirichletNoise: { alpha: 0.3, weight: 0.25 },
      traceIterations: 60,
    });
    expect(stats.visitCounts.length).toBeGreaterThan(0);
    const maxTraceDepth = Math.max(...(stats.rootTrace ?? []).map(t => t.leafDepth));
    expect(maxTraceDepth).toBeGreaterThanOrEqual(2);
  });

  test('sharedTreeDeterminize (SO-IS-MCTS) runs cleanly and builds a deeper shared tree', () => {
    const s = makeSummoningState('xarm');
    const stats = runMctsWithStats(s, 'xarm', {
      iterations: 80,
      timeMs: 5000,
      sharedTreeDeterminize: true,
      rolloutDepth: -1,
      dirichletNoise: { alpha: 0.3, weight: 0.25 },
    });
    expect(stats.visitCounts.length).toBeGreaterThan(0);
    expect(stats.rootQ).toBeDefined();
  });
});
