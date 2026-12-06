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

  test('Wave 1: filter-actions respects the_rat_gods_due slot cap and active war_frenzy filter', () => {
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
    // Now activate the_rat_gods_due + put a ratmen token & 1 card in talvimaa (0 available slots!)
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
      worldTrack: { ...s.worldTrack, slot1: 'the_rat_gods_due' },
    };
    // Because talvimaa has 0 available slots under the_rat_gods_due, norrsund is NOT falsely blocked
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

  test('wasted-action filters prune dead ritual_death, bloody_rebirth, pandemic, fate_shield, depraved_infiltration, and war_cry plays', () => {
    const base = makeSummoningState('xarm');
    const xWar = base.powers.xarm.followers.find(f => f.class === 'warrior')!;
    const gCult = base.powers.gormen.followers.find(f => f.class === 'cultist')!;
    const [tCult1, tCult2] = base.powers.tenzen.followers.filter(f => f.class === 'cultist');
    const lCult = base.powers.lasha.followers.find(f => f.class === 'cultist')!;

    // Xarm with 1 PP left, Gormen cultist in norrsund, Xarm warrior only in talvimaa
    const sXarm: GameState = {
      ...base,
      powers: {
        ...base.powers,
        xarm: { ...base.powers.xarm, powerPoints: 2, followers: base.powers.xarm.followers.map(f => f.id === xWar.id ? { ...f, regionId: 'talvimaa' } : f) },
        gormen: { ...base.powers.gormen, followers: base.powers.gormen.followers.map(f => f.id === gCult.id ? { ...f, regionId: 'norrsund' } : f) },
      },
    };
    // Ritual Death in norrsund: no Xarm attacker and only 1 PP left (<2 to summon warrior) -> pointless
    expect(isPointlessAction(sXarm, { kind: 'summoning_play_card', power: 'xarm', cardId: 'xarm_ritual_death', toRegion: 'norrsund', slotIndex: 0 })).toBe(true);
    // Bloody Rebirth in talvimaa: no enemy figures -> pointless
    expect(isPointlessAction(sXarm, { kind: 'summoning_play_card', power: 'xarm', cardId: 'xarm_bloody_rebirth', toRegion: 'talvimaa', slotIndex: 0 })).toBe(true);
    // War Cry in cold empty talvimaa pruned when enemy cultist is in norrsund,
    // but ALLOWED if talvimaa has >=6 corruption+stones (potential flash-ruin this turn).
    expect(isPointlessAction(sXarm, { kind: 'summoning_play_card', power: 'xarm', cardId: 'xarm_war_cry', toRegion: 'talvimaa', slotIndex: 0 })).toBe(true);
    expect(isPointlessAction(sXarm, { kind: 'summoning_play_card', power: 'xarm', cardId: 'xarm_war_cry', toRegion: 'norrsund', slotIndex: 0 })).toBe(false);
    const sXarmNearRuin: GameState = {
      ...sXarm,
      regions: {
        ...sXarm.regions,
        talvimaa: { ...sXarm.regions.talvimaa, corruptionTokens: { xarm: 0, gormen: 5, tenzen: 2, lasha: 0 } },
      },
    };
    expect(isPointlessAction(sXarmNearRuin, { kind: 'summoning_play_card', power: 'xarm', cardId: 'xarm_war_cry', toRegion: 'talvimaa', slotIndex: 0 })).toBe(false);

    // Gormen Pandemic in empty talvimaa pruned when Gormen has figure in norrsund
    const sGormen = makeSummoningState('gormen');
    const sG: GameState = {
      ...sGormen,
      powers: {
        ...sGormen.powers,
        gormen: { ...sGormen.powers.gormen, followers: sGormen.powers.gormen.followers.map(f => f.id === gCult.id ? { ...f, regionId: 'norrsund' } : f) },
      },
    };
    expect(isPointlessAction(sG, { kind: 'summoning_play_card', power: 'gormen', cardId: 'gormen_pandemic', toRegion: 'talvimaa', slotIndex: 0 })).toBe(true);
    expect(isPointlessAction(sG, { kind: 'summoning_play_card', power: 'gormen', cardId: 'gormen_pandemic', toRegion: 'norrsund', slotIndex: 0 })).toBe(false);

    // Tenzen Fate Shield prefers Xarm-threatened talvimaa over safe norrsund,
    // EXCEPT when an adjacent threatened region has 0 open card slots (shield-then-move combo).
    const sTenzen = makeSummoningState('tenzen');
    const sT: GameState = {
      ...sTenzen,
      powers: {
        ...sTenzen.powers,
        xarm: { ...sTenzen.powers.xarm, followers: sTenzen.powers.xarm.followers.map(f => f.id === xWar.id ? { ...f, regionId: 'talvimaa' } : f) },
        tenzen: {
          ...sTenzen.powers.tenzen,
          followers: sTenzen.powers.tenzen.followers.map(f =>
            f.id === tCult1!.id ? { ...f, regionId: 'norrsund' } :
            f.id === tCult2!.id ? { ...f, regionId: 'talvimaa' } : f,
          ),
        },
      },
    };
    expect(isPointlessAction(sT, { kind: 'summoning_play_card', power: 'tenzen', cardId: 'tenzen_fate_shield', toRegion: 'norrsund', slotIndex: 0 })).toBe(true);
    expect(isPointlessAction(sT, { kind: 'summoning_play_card', power: 'tenzen', cardId: 'tenzen_fate_shield', toRegion: 'talvimaa', slotIndex: 0 })).toBe(false);
    // Fill both card slots in volensk (adjacent to norrsund) with an Xarm warrior there -> shielding in norrsund is ALLOWED
    const xWar2 = sT.powers.xarm.followers.filter(f => f.class === 'warrior')[1]!;
    const sTCombo: GameState = {
      ...sT,
      regions: {
        ...sT.regions,
        volensk: {
          ...sT.regions.volensk,
          chaosCards: [
            { cardId: 'xarm_war_cry', playedBy: 'xarm', slotIndex: 0, persistNextRound: false, placedAt: 1 },
            { cardId: 'xarm_war_frenzy', playedBy: 'xarm', slotIndex: 1, persistNextRound: false, placedAt: 1 },
          ],
        },
      },
      powers: {
        ...sT.powers,
        xarm: { ...sT.powers.xarm, followers: sT.powers.xarm.followers.map(f => f.id === xWar2.id ? { ...f, regionId: 'volensk' } : f) },
      },
    };
    expect(isPointlessAction(sTCombo, { kind: 'summoning_play_card', power: 'tenzen', cardId: 'tenzen_fate_shield', toRegion: 'norrsund', slotIndex: 0 })).toBe(false);

    // Lasha Depraved Infiltration avoids cold volensk when Lasha has figure in norrsund
    const sLasha = makeSummoningState('lasha');
    const sL: GameState = {
      ...sLasha,
      powers: {
        ...sLasha.powers,
        lasha: { ...sLasha.powers.lasha, followers: sLasha.powers.lasha.followers.map(f => f.id === lCult.id ? { ...f, regionId: 'norrsund' } : f) },
      },
    };
    expect(isPointlessAction(sL, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_depraved_infiltration', toRegion: 'volensk', slotIndex: 0 })).toBe(true);
    expect(isPointlessAction(sL, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_depraved_infiltration', toRegion: 'norrsund', slotIndex: 0 })).toBe(false);
  });

  test('Lasha Round-3 filters: Hidden Influence, Sweet Lies, Ecstasy, Debauched Royalty', () => {
    const sLasha = makeSummoningState('lasha');
    const lCult1 = sLasha.powers.lasha.followers.find(f => f.class === 'cultist')!;
    const gWar = sLasha.powers.gormen.followers.find(f => f.class === 'warrior')!;
    const tCult = sLasha.powers.tenzen.followers.find(f => f.class === 'cultist')!;
    const xWar = sLasha.powers.xarm.followers.find(f => f.class === 'warrior')!;

    // 1. Hidden Influence choice: blocks pulling sole Noble from 1-Addict region to empty region,
    //    and prunes moving Noble to already-Noble or empty unreachable regions when a Lasha region exists.
    const sH: GameState = {
      ...sLasha,
      regions: {
        ...sLasha.regions,
        norrsund: { ...sLasha.regions.norrsund, tokens: ['noble'] },
        talvimaa: { ...sLasha.regions.talvimaa, tokens: [] },
        volensk: { ...sLasha.regions.volensk, tokens: ['noble'] },
        pelascos: { ...sLasha.regions.pelascos, tokens: [] },
      },
      powers: {
        ...sLasha.powers,
        lasha: {
          ...sLasha.powers.lasha,
          powerPoints: 0,
          followers: sLasha.powers.lasha.followers.map(f => f.id === lCult1.id ? { ...f, regionId: 'talvimaa' } : f),
        },
      },
    };
    const goodChoice = { kind: 'card_on_play_choice' as const, power: 'lasha' as const, cardId: 'lasha_hidden_influence', regionId: 'norrsund' as const, choices: { token: 'noble', fromRegion: 'norrsund', toRegion: 'talvimaa' } };
    const stackChoice = { kind: 'card_on_play_choice' as const, power: 'lasha' as const, cardId: 'lasha_hidden_influence', regionId: 'norrsund' as const, choices: { token: 'noble', fromRegion: 'norrsund', toRegion: 'volensk' } };
    const deadEmptyChoice = { kind: 'card_on_play_choice' as const, power: 'lasha' as const, cardId: 'lasha_hidden_influence', regionId: 'norrsund' as const, choices: { token: 'noble', fromRegion: 'norrsund', toRegion: 'pelascos' } };
    const choices = [goodChoice, stackChoice, deadEmptyChoice];
    expect(isPointlessAction(sH, goodChoice, choices)).toBe(false);
    expect(isPointlessAction(sH, stackChoice, choices)).toBe(true);
    expect(isPointlessAction(sH, deadEmptyChoice, choices)).toBe(true);

    // Pulling sole Noble out of talvimaa (where Lasha has 1 Addict) to empty pelascos is blocked
    const sHSelfSab: GameState = {
      ...sH,
      regions: { ...sH.regions, talvimaa: { ...sH.regions.talvimaa, tokens: ['noble'] } },
    };
    expect(isPointlessAction(sHSelfSab, {
      kind: 'card_on_play_choice', power: 'lasha', cardId: 'lasha_hidden_influence',
      regionId: 'talvimaa', choices: { token: 'noble', fromRegion: 'talvimaa', toRegion: 'pelascos' },
    })).toBe(true);

    // 2. Hidden Influence card play: pruned on Noble-only region when Lasha has 1 PP (0 remPP)
    //    and all Lasha-occupied regions already have a Noble/Hero.
    const sHCard: GameState = {
      ...sH,
      regions: {
        ...sH.regions,
        norrsund: { ...sH.regions.norrsund, tokens: ['noble'] },
        talvimaa: { ...sH.regions.talvimaa, tokens: ['noble'] },
      },
      powers: {
        ...sH.powers,
        lasha: { ...sH.powers.lasha, powerPoints: 1 },
      },
    };
    expect(isPointlessAction(sHCard, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_hidden_influence', toRegion: 'norrsund', slotIndex: 0 })).toBe(true);
    // Allowed when talvimaa (Lasha-occupied) has NO Noble/Hero
    const sHCardOk: GameState = { ...sHCard, regions: { ...sHCard.regions, talvimaa: { ...sHCard.regions.talvimaa, tokens: [] } } };
    expect(isPointlessAction(sHCardOk, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_hidden_influence', toRegion: 'norrsund', slotIndex: 0 })).toBe(false);

    // 3. Sweet Lies: prefers Noble region where Lasha has figures over empty Noble region
    const sSL: GameState = {
      ...sLasha,
      regions: {
        ...sLasha.regions,
        norrsund: { ...sLasha.regions.norrsund, tokens: ['noble'] },
        talvimaa: { ...sLasha.regions.talvimaa, tokens: ['noble'] },
      },
      powers: {
        ...sLasha.powers,
        lasha: { ...sLasha.powers.lasha, followers: sLasha.powers.lasha.followers.map(f => f.id === lCult1.id ? { ...f, regionId: 'talvimaa' } : f) },
      },
    };
    expect(isPointlessAction(sSL, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_sweet_lies', toRegion: 'norrsund', slotIndex: 0 })).toBe(true);
    expect(isPointlessAction(sSL, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_sweet_lies', toRegion: 'talvimaa', slotIndex: 0 })).toBe(false);

    // 4. Ecstasy: pruned when Lasha has 0 figures and only Gormen vs Tenzen are fighting,
    //    but ALLOWED when Xarm is attacking Gormen/Tenzen (denies Xarm battle DACs).
    const sEcNoXarm: GameState = {
      ...sLasha,
      powers: {
        ...sLasha.powers,
        gormen: { ...sLasha.powers.gormen, followers: sLasha.powers.gormen.followers.map(f => f.id === gWar.id ? { ...f, regionId: 'volensk' } : f) },
        tenzen: { ...sLasha.powers.tenzen, followers: sLasha.powers.tenzen.followers.map(f => f.id === tCult.id ? { ...f, regionId: 'volensk' } : f) },
      },
    };
    expect(isPointlessAction(sEcNoXarm, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_ecstasy', toRegion: 'volensk', slotIndex: 0 })).toBe(true);
    const sEcWithXarm: GameState = {
      ...sEcNoXarm,
      powers: {
        ...sEcNoXarm.powers,
        xarm: { ...sEcNoXarm.powers.xarm, followers: sEcNoXarm.powers.xarm.followers.map(f => f.id === xWar.id ? { ...f, regionId: 'volensk' } : f) },
      },
    };
    expect(isPointlessAction(sEcWithXarm, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_ecstasy', toRegion: 'volensk', slotIndex: 0 })).toBe(false);

    // 5. Debauched Royalty: among free (>=3 corr) regions, prefer one with Lasha figures
    const sDR: GameState = {
      ...sLasha,
      regions: {
        ...sLasha.regions,
        norrsund: { ...sLasha.regions.norrsund, corruptionTokens: { xarm: 0, gormen: 3, tenzen: 0, lasha: 0 } },
        talvimaa: { ...sLasha.regions.talvimaa, corruptionTokens: { xarm: 0, gormen: 0, tenzen: 0, lasha: 3 } },
      },
      powers: {
        ...sLasha.powers,
        lasha: { ...sLasha.powers.lasha, followers: sLasha.powers.lasha.followers.map(f => f.id === lCult1.id ? { ...f, regionId: 'talvimaa' } : f) },
      },
    };
    expect(isPointlessAction(sDR, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_debauched_royalty', toRegion: 'norrsund', slotIndex: 0 })).toBe(true);
    expect(isPointlessAction(sDR, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_debauched_royalty', toRegion: 'talvimaa', slotIndex: 0 })).toBe(false);
  });

  test('Tenzen filters: Changer of Fate avoids canceling solo own Stasis Web; Shimmer requires enemy cultist or DAC/Fractals', () => {
    const sTenzen = makeSummoningState('tenzen');
    const tCult = sTenzen.powers.tenzen.followers.find(f => f.class === 'cultist')!;
    const gCult = sTenzen.powers.gormen.followers.find(f => f.class === 'cultist')!;

    // 1. Changer of Fate: pruned in norrsund when only Tenzen's own Stasis Web is there
    //    and talvimaa has a Chaos Stone; allowed if an enemy persistent card is also in norrsund.
    const sCh: GameState = {
      ...sTenzen,
      regions: {
        ...sTenzen.regions,
        norrsund: {
          ...sTenzen.regions.norrsund,
          tokens: [],
          chaosCards: [
            { cardId: 'tenzen_stasis_web', playedBy: 'tenzen', slotIndex: 0, persistNextRound: false, placedAt: 1 },
            null,
          ],
        },
        talvimaa: { ...sTenzen.regions.talvimaa, tokens: ['chaos_stone'] },
      },
    };
    expect(isPointlessAction(sCh, { kind: 'summoning_play_card', power: 'tenzen', cardId: 'tenzen_changer_of_fate', toRegion: 'norrsund', slotIndex: 1 })).toBe(true);
    expect(isPointlessAction(sCh, { kind: 'summoning_play_card', power: 'tenzen', cardId: 'tenzen_changer_of_fate', toRegion: 'talvimaa', slotIndex: 0 })).toBe(false);

    // 2. Shimmer: pruned when 0 enemy cultists and no Chaos Stone / Fractals;
    //    allowed when an enemy cultist is present OR Tenzen has figure + Chaos Stone.
    const sShEmpty: GameState = {
      ...sTenzen,
      regions: {
        ...sTenzen.regions,
        volensk: { ...sTenzen.regions.volensk, tokens: [], chaosCards: [null, null] },
      },
    };
    expect(isPointlessAction(sShEmpty, { kind: 'summoning_play_card', power: 'tenzen', cardId: 'tenzen_shimmer', toRegion: 'volensk', slotIndex: 0 })).toBe(true);
    const sShEnemy: GameState = {
      ...sShEmpty,
      powers: {
        ...sShEmpty.powers,
        gormen: { ...sShEmpty.powers.gormen, followers: sShEmpty.powers.gormen.followers.map(f => f.id === gCult.id ? { ...f, regionId: 'volensk' } : f) },
      },
    };
    expect(isPointlessAction(sShEnemy, { kind: 'summoning_play_card', power: 'tenzen', cardId: 'tenzen_shimmer', toRegion: 'volensk', slotIndex: 0 })).toBe(false);
    const sShDac: GameState = {
      ...sShEmpty,
      regions: { ...sShEmpty.regions, volensk: { ...sShEmpty.regions.volensk, tokens: ['chaos_stone'] } },
      powers: {
        ...sShEmpty.powers,
        tenzen: { ...sShEmpty.powers.tenzen, followers: sShEmpty.powers.tenzen.followers.map(f => f.id === tCult.id ? { ...f, regionId: 'volensk' } : f) },
      },
    };
    expect(isPointlessAction(sShDac, { kind: 'summoning_play_card', power: 'tenzen', cardId: 'tenzen_shimmer', toRegion: 'volensk', slotIndex: 0 })).toBe(false);
  });

  test('Gormen filters: Pestilent Touch prefers Gormen-attacker+def2; Pestilent Aura prefers own figs on R1; Vile Consumption & Deaths Perfume preconditions', () => {
    const sGormen = makeSummoningState('gormen');
    const gCult = sGormen.powers.gormen.followers.find(f => f.class === 'cultist')!;
    const gWar = sGormen.powers.gormen.followers.find(f => f.class === 'warrior')!;
    const xWar1 = sGormen.powers.xarm.followers.filter(f => f.class === 'warrior')[0]!;
    const xWar2 = sGormen.powers.xarm.followers.filter(f => f.class === 'warrior')[1]!;

    // 1. Pestilent Touch: prefers talvimaa (Gormen warrior + Xarm def-2 warrior)
    //    over norrsund (Xarm def-2 warrior, 0 Gormen figures).
    const sPT: GameState = {
      ...sGormen,
      powers: {
        ...sGormen.powers,
        gormen: { ...sGormen.powers.gormen, followers: sGormen.powers.gormen.followers.map(f => f.id === gWar.id ? { ...f, regionId: 'talvimaa' } : f) },
        xarm: {
          ...sGormen.powers.xarm,
          followers: sGormen.powers.xarm.followers.map(f =>
            f.id === xWar1.id ? { ...f, regionId: 'norrsund' } :
            f.id === xWar2.id ? { ...f, regionId: 'talvimaa' } : f,
          ),
        },
      },
    };
    expect(isPointlessAction(sPT, { kind: 'summoning_play_card', power: 'gormen', cardId: 'gormen_pestilent_touch', toRegion: 'norrsund', slotIndex: 0 })).toBe(true);
    expect(isPointlessAction(sPT, { kind: 'summoning_play_card', power: 'gormen', cardId: 'gormen_pestilent_touch', toRegion: 'talvimaa', slotIndex: 0 })).toBe(false);

    // 2. Pestilent Aura on R1 (0 corruption anywhere): prefers talvimaa (has Gormen figure) over empty norrsund
    expect(isPointlessAction(sPT, { kind: 'summoning_play_card', power: 'gormen', cardId: 'gormen_pestilent_aura', toRegion: 'norrsund', slotIndex: 0 })).toBe(true);
    expect(isPointlessAction(sPT, { kind: 'summoning_play_card', power: 'gormen', cardId: 'gormen_pestilent_aura', toRegion: 'talvimaa', slotIndex: 0 })).toBe(false);

    // 3. Vile Consumption: pruned with only 1 Gormen figure and 2 PP (0 remPP -> destroys own fig for 0 corr);
    //    allowed with 3 PP (can summon 2nd fig) or 2 figs already present.
    const sVC1: GameState = {
      ...sGormen,
      powers: {
        ...sGormen.powers,
        gormen: {
          ...sGormen.powers.gormen,
          powerPoints: 2,
          followers: sGormen.powers.gormen.followers.map(f => f.id === gCult.id ? { ...f, regionId: 'volensk' } : f),
        },
      },
    };
    expect(isPointlessAction(sVC1, { kind: 'summoning_play_card', power: 'gormen', cardId: 'gormen_vile_consumption', toRegion: 'volensk', slotIndex: 0 })).toBe(true);
    const sVC1Ok: GameState = { ...sVC1, powers: { ...sVC1.powers, gormen: { ...sVC1.powers.gormen, powerPoints: 3 } } };
    expect(isPointlessAction(sVC1Ok, { kind: 'summoning_play_card', power: 'gormen', cardId: 'gormen_vile_consumption', toRegion: 'volensk', slotIndex: 0 })).toBe(false);

    // 4. Death's Perfume: pruned under War Cry, or when 0 own figs + 3 PP (0 remPP) in resistance >= 3 region
    const sDP: GameState = {
      ...sGormen,
      powers: { ...sGormen.powers, gormen: { ...sGormen.powers.gormen, powerPoints: 3 } },
    };
    expect(isPointlessAction(sDP, { kind: 'summoning_play_card', power: 'gormen', cardId: 'gormen_deaths_perfume', toRegion: 'mittelreich', slotIndex: 0 })).toBe(true);
    const sDPWithFig: GameState = {
      ...sDP,
      powers: { ...sDP.powers, gormen: { ...sDP.powers.gormen, followers: sDP.powers.gormen.followers.map(f => f.id === gCult.id ? { ...f, regionId: 'mittelreich' } : f) } },
    };
    expect(isPointlessAction(sDPWithFig, { kind: 'summoning_play_card', power: 'gormen', cardId: 'gormen_deaths_perfume', toRegion: 'mittelreich', slotIndex: 0 })).toBe(false);
  });

  test('Lasha Round-4 filters: Hollow Pact magic guard, double Sweet Lies, Peasant Hidden Influence, hopeless Debauched Royalty', () => {
    const sLasha = makeSummoningState('lasha');
    const lCult = sLasha.powers.lasha.followers.find(f => f.class === 'cultist')!;
    const gFigs = sLasha.powers.gormen.followers.slice(0, 4);
    const tCult = sLasha.powers.tenzen.followers.find(f => f.class === 'cultist')!;

    // 1. Hollow Pact: prefers own+enemy region (talvimaa) over enemy-only Tenzen/stone region (volensk),
    //    and avoids gifting Tenzen a magic symbol on R1 when a non-stone region exists.
    const sHP: GameState = {
      ...sLasha,
      regions: {
        ...sLasha.regions,
        volensk: { ...sLasha.regions.volensk, tokens: ['chaos_stone'] },
        talvimaa: { ...sLasha.regions.talvimaa, tokens: [] },
      },
      powers: {
        ...sLasha.powers,
        lasha: { ...sLasha.powers.lasha, followers: sLasha.powers.lasha.followers.map(f => f.id === lCult.id ? { ...f, regionId: 'talvimaa' } : f) },
        tenzen: { ...sLasha.powers.tenzen, followers: sLasha.powers.tenzen.followers.map(f => f.id === tCult.id ? { ...f, regionId: 'volensk' } : f) },
        gormen: { ...sLasha.powers.gormen, followers: sLasha.powers.gormen.followers.map(f => f.id === gFigs[0]!.id ? { ...f, regionId: 'talvimaa' } : f) },
      },
    };
    expect(isPointlessAction(sHP, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_hollow_pact', toRegion: 'volensk', slotIndex: 0 })).toBe(true);
    expect(isPointlessAction(sHP, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_hollow_pact', toRegion: 'talvimaa', slotIndex: 0 })).toBe(false);

    // 2. Sweet Lies: blocks redundant 2nd copy in empty the_barrens (baseValue 1, 1 Noble)
    const sSL2: GameState = {
      ...sLasha,
      regions: {
        ...sLasha.regions,
        the_barrens: {
          ...sLasha.regions.the_barrens,
          tokens: ['noble'],
          chaosCards: [{ cardId: 'lasha_sweet_lies', playedBy: 'lasha', slotIndex: 0, persistNextRound: false, placedAt: 1 }, null],
        },
      },
    };
    expect(isPointlessAction(sSL2, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_sweet_lies', toRegion: 'the_barrens', slotIndex: 1 })).toBe(true);

    // 3. Hidden Influence on Peasant-only region under Peasant Uprising: pruned when Lasha has 0 figures there,
    //    allowed when Lasha has a figure there to lower resistance for domination.
    const sHIP: GameState = {
      ...sLasha,
      worldTrack: { ...sLasha.worldTrack, slot1: 'peasant_uprising' },
      regions: { ...sLasha.regions, norrsund: { ...sLasha.regions.norrsund, tokens: ['peasant'] } },
    };
    expect(isPointlessAction(sHIP, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_hidden_influence', toRegion: 'norrsund', slotIndex: 0 })).toBe(true);
    const sHIPOwn: GameState = {
      ...sHIP,
      powers: { ...sHIP.powers, lasha: { ...sHIP.powers.lasha, followers: sHIP.powers.lasha.followers.map(f => f.id === lCult.id ? { ...f, regionId: 'norrsund' } : f) } },
    };
    expect(isPointlessAction(sHIPOwn, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_hidden_influence', toRegion: 'norrsund', slotIndex: 0 })).toBe(false);

    // 4. Debauched Royalty: pruned when ownF=0 in a >=4-enemy-figure region while Lasha still has PP to summon
    const gIds = new Set(gFigs.map(f => f.id));
    const sDR: GameState = {
      ...sLasha,
      regions: {
        ...sLasha.regions,
        almerida: { ...sLasha.regions.almerida, corruptionTokens: { xarm: 0, gormen: 5, tenzen: 0, lasha: 0 } },
      },
      powers: {
        ...sLasha.powers,
        lasha: { ...sLasha.powers.lasha, powerPoints: 6 },
        gormen: { ...sLasha.powers.gormen, followers: sLasha.powers.gormen.followers.map(f => gIds.has(f.id) ? { ...f, regionId: 'almerida' } : f) },
      },
    };
    expect(isPointlessAction(sDR, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_debauched_royalty', toRegion: 'almerida', slotIndex: 0 })).toBe(true);

    // 5. Hidden Influence: never pull the sole Noble out of a region where Lasha has active Sweet Lies
    expect(isPointlessAction(sSL2, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_hidden_influence', toRegion: 'the_barrens', slotIndex: 1 })).toBe(true);
    expect(isPointlessAction(sSL2, {
      kind: 'card_on_play_choice', power: 'lasha', cardId: 'lasha_hidden_influence',
      regionId: 'the_barrens', choices: { token: 'noble', fromRegion: 'the_barrens', toRegion: 'pelascos' },
    })).toBe(true);

    // 6. Hollow Pact: pruned in empty/ownF=0 wide-open regions while Lasha can still summon,
    //    but allowed once Lasha has 0 PP (free opponent denial) or only 1 slot remains with enemies.
    const sHPBlind: GameState = {
      ...sLasha,
      powers: {
        ...sLasha.powers,
        lasha: { ...sLasha.powers.lasha, powerPoints: 6 },
        gormen: { ...sLasha.powers.gormen, followers: sLasha.powers.gormen.followers.map(f => f.id === gFigs[0]!.id ? { ...f, regionId: 'almerida' } : f) },
      },
    };
    expect(isPointlessAction(sHPBlind, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_hollow_pact', toRegion: 'almerida', slotIndex: 0 })).toBe(true);
    const sHPZeroPP: GameState = {
      ...sHPBlind,
      powers: { ...sHPBlind.powers, lasha: { ...sHPBlind.powers.lasha, powerPoints: 0 } },
    };
    expect(isPointlessAction(sHPZeroPP, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_hollow_pact', toRegion: 'almerida', slotIndex: 0 })).toBe(false);

    // 7. Depraved Infiltration: pruned in cold region (ownF=0, ownCorr=0, totCorr<2) while Lasha
    //    can still summon, but allowed once Lasha has a figure there or 0 PP.
    expect(isPointlessAction(sHPBlind, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_depraved_infiltration', toRegion: 'norrsund', slotIndex: 0 })).toBe(true);
    expect(isPointlessAction(sHPZeroPP, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_depraved_infiltration', toRegion: 'norrsund', slotIndex: 0 })).toBe(false);

    // 8. Sweet Lies: pruned in wide-open empty region where soloDom <= resistance while Lasha can summon,
    //    but allowed where soloDom > resistance (1 Noble in resistance-1 the_barrens -> dom 3 > 1).
    const sSLEmpty: GameState = {
      ...sLasha,
      regions: {
        ...sLasha.regions,
        almerida: { ...sLasha.regions.almerida, tokens: ['noble'], chaosCards: [null, null] },
        the_barrens: { ...sLasha.regions.the_barrens, tokens: ['noble'], chaosCards: [null, null] },
      },
      powers: { ...sLasha.powers, lasha: { ...sLasha.powers.lasha, powerPoints: 6 } },
    };
    expect(isPointlessAction(sSLEmpty, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_sweet_lies', toRegion: 'almerida', slotIndex: 0 })).toBe(true);
    expect(isPointlessAction(sSLEmpty, { kind: 'summoning_play_card', power: 'lasha', cardId: 'lasha_sweet_lies', toRegion: 'the_barrens', slotIndex: 0 })).toBe(false);

    // 9. Tenzen Changer of Fate: pruned in cold empty region (0 own figs, no enemy persistent,
    //    no stone/magic, no Fractals) while Tenzen can summon, but allowed when canceling an
    //    enemy persistent card, pairing with a Chaos Stone, or at 0 PP.
    const sT = makeSummoningState('tenzen');
    const sTCold: GameState = {
      ...sT,
      regions: {
        ...sT.regions,
        almerida: { ...sT.regions.almerida, tokens: [], chaosCards: [null, null] },
      },
      powers: { ...sT.powers, tenzen: { ...sT.powers.tenzen, powerPoints: 6 } },
    };
    expect(isPointlessAction(sTCold, { kind: 'summoning_play_card', power: 'tenzen', cardId: 'tenzen_changer_of_fate', toRegion: 'almerida', slotIndex: 0 })).toBe(true);
    const sTStone: GameState = {
      ...sTCold,
      regions: { ...sTCold.regions, almerida: { ...sTCold.regions.almerida, tokens: ['chaos_stone'] } },
    };
    expect(isPointlessAction(sTStone, { kind: 'summoning_play_card', power: 'tenzen', cardId: 'tenzen_changer_of_fate', toRegion: 'almerida', slotIndex: 0 })).toBe(false);
    const sTEnemyPers: GameState = {
      ...sTCold,
      regions: {
        ...sTCold.regions,
        almerida: {
          ...sTCold.regions.almerida,
          chaosCards: [{ cardId: 'xarm_war_cry', playedBy: 'xarm', slotIndex: 0, persistNextRound: false, placedAt: 1 }, null],
        },
      },
    };
    expect(isPointlessAction(sTEnemyPers, { kind: 'summoning_play_card', power: 'tenzen', cardId: 'tenzen_changer_of_fate', toRegion: 'almerida', slotIndex: 1 })).toBe(false);
    const sTZeroPP: GameState = {
      ...sTCold,
      powers: { ...sTCold.powers, tenzen: { ...sTCold.powers.tenzen, powerPoints: 0 } },
    };
    expect(isPointlessAction(sTZeroPP, { kind: 'summoning_play_card', power: 'tenzen', cardId: 'tenzen_changer_of_fate', toRegion: 'almerida', slotIndex: 0 })).toBe(false);
  });
});
