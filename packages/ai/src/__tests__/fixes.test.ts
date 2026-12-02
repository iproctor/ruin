import type { Action, GameState, Power } from '@ruin/engine';
import { createInitialState, enumerateBattleHitStrategies } from '@ruin/engine';
import {
  extractFeatures, handCardIndices, FEATURE_DIM, ACTING_POWER_OFFSET,
  HAND_BLOCK_OFFSET, HAND_BLOCK_DIM, POWERS,
} from '../learn/features.js';
import {
  ACTION_DIM, LEGACY_ACTION_DIM,
  canonicalActionIndex, legacyCanonicalActionIndex, canonicalActionIndexForDim,
} from '../learn/action-canon.js';
import { runMctsWithStats, MCTS_ACTION_KINDS, MCTS_SUBACTION_KINDS } from '../mcts/search.js';
import { createNode, ucb1, childQBounds } from '../mcts/node.js';
import { isPointlessAction } from '../mcts/filter-actions.js';
import { enumerateKillActions } from '../mcts/hit-allocation.js';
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

  test('Q-normalized UCB1 cleanly separates a +0.02 Q child instead of equal-visit ties', () => {
    const s = makeSummoningState('tenzen');
    const parent = createNode(s, null, null, null, 'tenzen', []);
    parent.visits = 50;
    const c0 = createNode(s, { kind: 'upgrade_choice', power: 'tenzen', upgradeCardId: 'tenzen_flood_of_magic' }, 'tenzen', parent, 'tenzen', []);
    const c1 = createNode(s, { kind: 'upgrade_choice', power: 'tenzen', upgradeCardId: 'tenzen_power_of_fate' }, 'tenzen', parent, 'tenzen', []);
    c0.visits = 10; c0.totalScores.tenzen = 10 * 0.20;
    c1.visits = 10; c1.totalScores.tenzen = 10 * 0.22;
    parent.children.push(c0, c1);
    const bounds = childQBounds(parent, 0, 0.015);
    expect(bounds).not.toBeNull();
    const s0 = ucb1(c0, Math.SQRT2 * 0.5, 0, bounds);
    const s1 = ucb1(c1, Math.SQRT2 * 0.5, 0, bounds);
    expect(s1 - s0).toBeCloseTo(1.0, 5);
  });

  test('tenzen_persistence_matrix is allowed in empty region with Fractals upgrade + reserve warrior', () => {
    const s = makeSummoningState('tenzen');
    const action: Action = {
      kind: 'summoning_play_card',
      power: 'tenzen',
      cardId: 'tenzen_persistence_matrix',
      toRegion: 'norrsund',
      slotIndex: 0,
    };
    expect(isPointlessAction(s, action)).toBe(true);
    const sWithFractals: GameState = {
      ...s,
      powers: {
        ...s.powers,
        tenzen: {
          ...s.powers.tenzen,
          upgradesInPlay: ['tenzen_fractals_up'],
        },
      },
    };
    expect(isPointlessAction(sWithFractals, action)).toBe(false);
  });

  test('Wave 1: MCTS_ACTION_KINDS includes all 4 previously missing strategic subactions', () => {
    for (const kind of ['rapture_choice', 'world_card_effect', 'tenzen_apprentice_choice', 'forced_discard']) {
      expect(MCTS_SUBACTION_KINDS.has(kind)).toBe(true);
      expect(MCTS_ACTION_KINDS.has(kind)).toBe(true);
    }
    expect(MCTS_ACTION_KINDS.has('summoning_action')).toBe(true);
  });

  test('Wave 1: filter-actions respects ratmens_price slot cap and active war_frenzy filter', () => {
    const s = makeSummoningState('xarm');
    const gormenCultist = s.powers.gormen.followers.find(f => f.class === 'cultist')!;
    // Clear peasants across all regions so only talvimaa has a war_frenzy target
    const baseRegions: GameState['regions'] = { ...s.regions };
    for (const rid of Object.keys(baseRegions) as Array<keyof typeof baseRegions>) {
      baseRegions[rid] = { ...baseRegions[rid], tokens: [], chaosCards: [null, null] };
    }
    const sWithTargetElsewhere: GameState = {
      ...s,
      regions: baseRegions,
      powers: {
        ...s.powers,
        gormen: {
          ...s.powers.gormen,
          followers: s.powers.gormen.followers.map(f => f.id === gormenCultist.id ? { ...f, regionId: 'talvimaa' } : f),
        },
      },
    };
    const wfEmpty: Action = {
      kind: 'summoning_play_card',
      power: 'xarm',
      cardId: 'xarm_war_frenzy',
      toRegion: 'norrsund',
      slotIndex: 0,
    };
    // With an enemy in open talvimaa, war_frenzy in empty norrsund IS filtered as pointless
    expect(isPointlessAction(sWithTargetElsewhere, wfEmpty)).toBe(true);
    // Now activate ratmens_price + put a ratmen token & 1 card in talvimaa (0 available slots!)
    const filledRegions: GameState['regions'] = {
      ...baseRegions,
      talvimaa: {
        ...baseRegions.talvimaa,
        tokens: ['ratmen'],
        chaosCards: [
          { cardId: 'xarm_bloody_rebirth', playedBy: 'xarm', slotIndex: 0, persistNextRound: false, placedAt: 1 },
          null,
        ],
      },
    };
    const sRatBlocked: GameState = {
      ...sWithTargetElsewhere,
      regions: filledRegions,
      worldTrack: { ...s.worldTrack, slot1: 'ratmens_price' },
    };
    // Because talvimaa has 0 available slots under ratmens_price, norrsund is NOT falsely blocked
    expect(isPointlessAction(sRatBlocked, wfEmpty)).toBe(false);
  });

  test('Wave 1: enumerateBattleHitStrategies allocates leftover peasants in all strategies and hit-allocation supports 3 enemy kills over peasant', () => {
    const s = makeSummoningState('xarm');
    const cG = s.powers.gormen.followers.find(f => f.class === 'cultist')!;
    const cT = s.powers.tenzen.followers.find(f => f.class === 'cultist')!;
    const cL = s.powers.lasha.followers.find(f => f.class === 'cultist')!;
    const battleState: GameState = {
      ...s,
      phase: 'battle',
      regions: {
        ...s.regions,
        norrsund: { ...s.regions.norrsund, tokens: ['peasant'] },
      },
      powers: {
        ...s.powers,
        gormen: { ...s.powers.gormen, followers: s.powers.gormen.followers.map(f => f.id === cG.id ? { ...f, regionId: 'norrsund' } : f) },
        tenzen: { ...s.powers.tenzen, followers: s.powers.tenzen.followers.map(f => f.id === cT.id ? { ...f, regionId: 'norrsund' } : f) },
        lasha: { ...s.powers.lasha, followers: s.powers.lasha.followers.map(f => f.id === cL.id ? { ...f, regionId: 'norrsund' } : f) },
      },
      pendingAction: {
        waitingFor: 'xarm',
        actionKind: 'battle_hit_assignment',
        context: {
          regionId: 'norrsund',
          hitsRemaining: 4,
          peasantsAvailable: 1,
        },
      },
    };
    // With 4 hits, 3 1-def enemies + 1 peasant: all strategies must spend the 4th hit on the peasant
    const strats = enumerateBattleHitStrategies(battleState, 'xarm');
    expect(strats.length).toBeGreaterThan(0);
    for (const a of strats) {
      expect(a.kind).toBe('battle_hit_assignment');
      if (a.kind === 'battle_hit_assignment') {
        expect(a.peasantsToTake).toBe(1);
      }
    }
    // With 3 hits, 3 1-def enemies + 1 peasant: enumerateKillActions must include killing all 3 enemies (0 peasants)
    const battle3: GameState = {
      ...battleState,
      pendingAction: {
        waitingFor: 'xarm',
        actionKind: 'battle_hit_assignment',
        context: {
          regionId: 'norrsund',
          hitsRemaining: 3,
          peasantsAvailable: 1,
        },
      },
    };
    const killActs = enumerateKillActions(battle3, 'xarm');
    const killsAll3 = killActs.some(a => a.kind === 'battle_hit_assignment' && a.followerIds.length === 3 && (a.peasantsToTake ?? 0) === 0);
    expect(killsAll3).toBe(true);
  });
});
