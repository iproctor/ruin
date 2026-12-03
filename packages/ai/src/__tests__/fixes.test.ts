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

  test('tenzen_teleport filter blocks teleporting own figure to dead ruin or Xarm warrior onto solo Tenzen cultists', () => {
    const base = makeSummoningState('tenzen');
    const xarmWarrior = base.powers.xarm.followers.find(f => f.class === 'warrior')!;
    const tenzenCultist1 = base.powers.tenzen.followers.find(f => f.class === 'cultist')!;
    const tenzenCultist2 = base.powers.tenzen.followers.filter(f => f.class === 'cultist')[1]!;
    const s: GameState = {
      ...base,
      regions: {
        ...base.regions,
        norrsund: { ...base.regions.norrsund, ruinationCardIndex: 1, tokens: [] },
        talvimaa: { ...base.regions.talvimaa, ruinationCardIndex: null, tokens: [] },
        volensk: { ...base.regions.volensk, ruinationCardIndex: null, tokens: [] },
      },
      powers: {
        ...base.powers,
        xarm: {
          ...base.powers.xarm,
          followers: base.powers.xarm.followers.map(f => f.id === xarmWarrior.id ? { ...f, regionId: 'talvimaa' } : f),
        },
        tenzen: {
          ...base.powers.tenzen,
          followers: base.powers.tenzen.followers.map(f =>
            f.id === tenzenCultist1.id ? { ...f, regionId: 'talvimaa' } :
            f.id === tenzenCultist2.id ? { ...f, regionId: 'volensk' } : f,
          ),
        },
      },
    };
    const ownToDeadRuin: Action = {
      kind: 'card_on_play_choice', power: 'tenzen', cardId: 'tenzen_teleport', regionId: 'talvimaa',
      choices: { followerId: tenzenCultist1.id, toRegion: 'norrsund' },
    };
    expect(isPointlessAction(s, ownToDeadRuin)).toBe(true);

    const xarmOntoSoloTenzen: Action = {
      kind: 'card_on_play_choice', power: 'tenzen', cardId: 'tenzen_teleport', regionId: 'talvimaa',
      choices: { followerId: xarmWarrior.id, toRegion: 'volensk' },
    };
    expect(isPointlessAction(s, xarmOntoSoloTenzen)).toBe(true);

    const xarmToDeadRuin: Action = {
      kind: 'card_on_play_choice', power: 'tenzen', cardId: 'tenzen_teleport', regionId: 'talvimaa',
      choices: { followerId: xarmWarrior.id, toRegion: 'norrsund' },
    };
    expect(isPointlessAction(s, xarmToDeadRuin)).toBe(false);
  });

  test('lasha_ecstasy filter blocks regions with no possible battle dice, allows contested regions with attackers', () => {
    const base = makeSummoningState('lasha');
    const lashaCultist = base.powers.lasha.followers.find(f => f.class === 'cultist')!;
    const gormenCultist = base.powers.gormen.followers.find(f => f.class === 'cultist')!;
    const xarmWarrior = base.powers.xarm.followers.find(f => f.class === 'warrior')!;
    const sNoAttack: GameState = {
      ...base,
      powers: {
        ...base.powers,
        lasha: {
          ...base.powers.lasha,
          followers: base.powers.lasha.followers.map(f => f.id === lashaCultist.id ? { ...f, regionId: 'talvimaa' } : f),
        },
        gormen: {
          ...base.powers.gormen,
          followers: base.powers.gormen.followers.map(f => f.id === gormenCultist.id ? { ...f, regionId: 'talvimaa' } : f),
        },
      },
    };
    const ecstasy: Action = {
      kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_ecstasy', toRegion: 'talvimaa', slotIndex: 0,
    };
    // Only 0-attack cultists present -> no battle dice possible -> pointless
    expect(isPointlessAction(sNoAttack, ecstasy)).toBe(true);

    const sWithAttacker: GameState = {
      ...sNoAttack,
      powers: {
        ...sNoAttack.powers,
        xarm: {
          ...sNoAttack.powers.xarm,
          followers: sNoAttack.powers.xarm.followers.map(f => f.id === xarmWarrior.id ? { ...f, regionId: 'talvimaa' } : f),
        },
      },
    };
    expect(isPointlessAction(sWithAttacker, ecstasy)).toBe(false);
  });

  test('lasha_hollow_pact, lasha_debauched_royalty, and lasha_hidden_influence filters prune dead/self-sabotaging plays', () => {
    const base = makeSummoningState('lasha');
    const [lc1, lc2, lc3, lc4] = base.powers.lasha.followers.filter(f => f.class === 'cultist');
    const gormenCultist = base.powers.gormen.followers.find(f => f.class === 'cultist')!;
    const s: GameState = {
      ...base,
      regions: {
        ...base.regions,
        norrsund: { ...base.regions.norrsund, tokens: ['noble'], corruptionTokens: { xarm: 0, gormen: 0, tenzen: 0, lasha: 0 } },
        talvimaa: { ...base.regions.talvimaa, tokens: [], corruptionTokens: { xarm: 0, gormen: 3, tenzen: 0, lasha: 0 } },
        volensk: { ...base.regions.volensk, tokens: [], corruptionTokens: { xarm: 0, gormen: 0, tenzen: 0, lasha: 0 } },
      },
      powers: {
        ...base.powers,
        gormen: {
          ...base.powers.gormen,
          followers: base.powers.gormen.followers.map(f => f.id === gormenCultist.id ? { ...f, regionId: 'talvimaa' } : f),
        },
        lasha: {
          ...base.powers.lasha,
          powerPoints: 6,
          followers: base.powers.lasha.followers.map(f =>
            f.id === lc1!.id || f.id === lc2!.id ? { ...f, regionId: 'norrsund' } :
            f.id === lc3!.id || f.id === lc4!.id ? { ...f, regionId: 'talvimaa' } : f,
          ),
        },
      },
    };
    // Hollow Pact in empty volensk is pruned when enemy-occupied talvimaa is open
    const hpEmpty: Action = { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_hollow_pact', toRegion: 'volensk', slotIndex: 0 };
    const hpEnemy: Action = { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_hollow_pact', toRegion: 'talvimaa', slotIndex: 0 };
    expect(isPointlessAction(s, hpEmpty)).toBe(true);
    expect(isPointlessAction(s, hpEnemy)).toBe(false);

    // Debauched Royalty at 3 PP in volensk (<3 corr) is pruned when free talvimaa (>=3 corr) is open
    const drPaid: Action = { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_debauched_royalty', toRegion: 'volensk', slotIndex: 0 };
    const drFree: Action = { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_debauched_royalty', toRegion: 'talvimaa', slotIndex: 0 };
    expect(isPointlessAction(s, drPaid)).toBe(true);
    expect(isPointlessAction(s, drFree)).toBe(false);

    // Hidden Influence pulling sole Noble out of Lasha's 2-cultist norrsund into empty volensk is blocked,
    // but moving it into Noble-free 2-cultist talvimaa is allowed.
    const hiSabotage: Action = {
      kind: 'card_on_play_choice', power: 'lasha', cardId: 'lasha_hidden_influence', regionId: 'norrsund',
      choices: { token: 'noble', fromRegion: 'norrsund', toRegion: 'volensk' },
    };
    const hiSwapDac: Action = {
      kind: 'card_on_play_choice', power: 'lasha', cardId: 'lasha_hidden_influence', regionId: 'norrsund',
      choices: { token: 'noble', fromRegion: 'norrsund', toRegion: 'talvimaa' },
    };
    expect(isPointlessAction(s, hiSabotage)).toBe(true);
    expect(isPointlessAction(s, hiSwapDac)).toBe(false);
  });

  test('gormen_pestilent_aura and gormen_rain_of_bile filters prune empty/non-battle regions', () => {
    const base = makeSummoningState('gormen');
    const gCult = base.powers.gormen.followers.find(f => f.class === 'cultist')!;
    const xWar = base.powers.xarm.followers.find(f => f.class === 'warrior')!;
    const s: GameState = {
      ...base,
      regions: {
        ...base.regions,
        norrsund: { ...base.regions.norrsund, corruptionTokens: { xarm: 0, gormen: 0, tenzen: 0, lasha: 0 } },
        talvimaa: { ...base.regions.talvimaa, corruptionTokens: { xarm: 0, gormen: 2, tenzen: 0, lasha: 0 } },
      },
      powers: {
        ...base.powers,
        gormen: {
          ...base.powers.gormen,
          followers: base.powers.gormen.followers.map(f => f.id === gCult.id ? { ...f, regionId: 'talvimaa' } : f),
        },
      },
    };
    const auraZero: Action = { kind: 'summoning_play_card', power: 'gormen', cardId: 'gormen_pestilent_aura', toRegion: 'norrsund', slotIndex: 0 };
    const auraCorr: Action = { kind: 'summoning_play_card', power: 'gormen', cardId: 'gormen_pestilent_aura', toRegion: 'talvimaa', slotIndex: 0 };
    expect(isPointlessAction(s, auraZero)).toBe(true);
    expect(isPointlessAction(s, auraCorr)).toBe(false);

    // Rain of Bile in talvimaa with no enemy attackers is pointless; adding Xarm warrior makes it valid
    const rainNoAtk: Action = { kind: 'summoning_play_card', power: 'gormen', cardId: 'gormen_rain_of_bile', toRegion: 'talvimaa', slotIndex: 0 };
    expect(isPointlessAction(s, rainNoAtk)).toBe(true);

    const sWithXarm: GameState = {
      ...s,
      powers: {
        ...s.powers,
        xarm: {
          ...s.powers.xarm,
          followers: s.powers.xarm.followers.map(f => f.id === xWar.id ? { ...f, regionId: 'talvimaa' } : f),
        },
      },
    };
    expect(isPointlessAction(sWithXarm, rainNoAtk)).toBe(false);
  });
});
