/**
 * getLegalActions tests — verifies that the correct set of actions is returned
 * for each pending action type.
 */
import { getLegalActions } from '../legalActions.js';
import {
  makeState, placeFollower, placeCard, addCorruption, addToken,
  giveCards, withUpgrade, setPP,
} from './helpers.js';
import type { Power } from '../types.js';
import { followersInRegion } from '../helpers.js';

// ─── No pending action ────────────────────────────────────────────────────────

describe('no pendingAction', () => {
  test('returns empty array when pendingAction is null', () => {
    const s = makeState({ pendingAction: null });
    expect(getLegalActions(s, 'xarm')).toHaveLength(0);
  });
});

describe('wrong power', () => {
  test('returns empty array when action is waiting for a different power', () => {
    const s = makeState({
      pendingAction: { waitingFor: 'gormen', actionKind: 'summoning_action', context: {} },
    });
    expect(getLegalActions(s, 'xarm')).toHaveLength(0);
  });
});

// ─── Summoning actions ────────────────────────────────────────────────────────

describe('summoning_action', () => {
  test('returns summoning_pass when power has 0 PP', () => {
    const s = setPP(makeState(), 'xarm', 0);
    const actions = getLegalActions(s, 'xarm');
    expect(actions.every(a => a.kind === 'summoning_pass')).toBe(true);
    expect(actions.length).toBe(1);
  });

  test('returns summoning_pass when power has already passed', () => {
    const s = makeState({
      powers: {
        ...makeState().powers,
        xarm: { ...makeState().powers.xarm!, passedSummoning: true },
      },
    });
    const actions = getLegalActions(s, 'xarm');
    expect(actions.every(a => a.kind === 'summoning_pass')).toBe(true);
  });

  test('includes summoning_pass among actions when PP > 0', () => {
    const s = makeState();
    const actions = getLegalActions(s, 'xarm');
    expect(actions.some(a => a.kind === 'summoning_pass')).toBe(true);
  });

  test('includes summon_figure actions for all non-ruined regions', () => {
    const s = makeState();
    const actions = getLegalActions(s, 'xarm');
    const summons = actions.filter(a => a.kind === 'summoning_summon_figure');
    expect(summons.length).toBeGreaterThan(0);
  });

  test('includes play_card actions when power has cards in hand', () => {
    const s = giveCards(makeState(), 'xarm', ['xarm_war_cry']);
    const actions = getLegalActions(s, 'xarm');
    const plays = actions.filter(a => a.kind === 'summoning_play_card');
    expect(plays.length).toBeGreaterThan(0);
  });

  test('does not include play_card if card is too expensive', () => {
    let s = giveCards(makeState(), 'xarm', ['xarm_call_to_war']); // cost 2
    s = setPP(s, 'xarm', 1); // only 1 PP
    const actions = getLegalActions(s, 'xarm');
    expect(actions.some(a => a.kind === 'summoning_play_card' && (a as any).cardId === 'xarm_call_to_war')).toBe(false);
  });

  test('moving sole figure only allows adjacent regions, not the whole map', () => {
    // Place xarm incarnation in normagne — it's xarm's only figure on the board.
    // normagne is adjacent to: mittelreich, almerida, toscavar.
    // talvimaa is NOT adjacent → must not appear as a legal move destination.
    let s = placeFollower(makeState(), 'xarm', 'incarnation', 'normagne');
    s = setPP(s, 'xarm', 10); // enough PP
    const actions = getLegalActions(s, 'xarm');
    const moveToTalvimaa = actions.filter(
      a => a.kind === 'summoning_summon_figure' &&
        (a as any).toRegion === 'talvimaa' &&
        s.powers.xarm!.followers.find(f => f.id === (a as any).followerId)?.regionId === 'normagne',
    );
    expect(moveToTalvimaa).toHaveLength(0);

    // But moving to adjacent regions should be allowed
    const moveToMittelreich = actions.filter(
      a => a.kind === 'summoning_summon_figure' &&
        (a as any).toRegion === 'mittelreich' &&
        s.powers.xarm!.followers.find(f => f.id === (a as any).followerId)?.regionId === 'normagne',
    );
    expect(moveToMittelreich.length).toBeGreaterThan(0);
  });

  test('Killing Ground filters out non-Xarm move actions', () => {
    let s = placeCard(makeState(), 'xarm_carnage_trap', 'xarm', 'norrsund');
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    s = makeState({
      ...s,
      pendingAction: { waitingFor: 'gormen', actionKind: 'summoning_action', context: {} },
      summoningIndex: 1,
    });
    // Ensure the killing ground card is in norrsund
    s = placeCard(s, 'xarm_carnage_trap', 'xarm', 'norrsund');
    // Place gormen cultist in norrsund
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    const actions = getLegalActions(s, 'gormen');
    // Gormen should not be able to move their cultist away from norrsund
    const moveFromNorrsund = actions.filter(
      a => a.kind === 'summoning_summon_figure' &&
        s.powers.gormen!.followers.find(f => f.id === (a as any).followerId)?.regionId === 'norrsund',
    );
    expect(moveFromNorrsund).toHaveLength(0);
  });
});

// ─── Tenzen discard ───────────────────────────────────────────────────────────

describe('tenzen_discard', () => {
  test('returns null option plus each card in hand', () => {
    let s = giveCards(makeState(), 'tenzen', ['tenzen_persistence_matrix', 'tenzen_shimmer']);
    s = {
      ...s,
      pendingAction: { waitingFor: 'tenzen', actionKind: 'tenzen_discard', context: {} },
    };
    const actions = getLegalActions(s, 'tenzen');
    expect(actions.some(a => a.kind === 'tenzen_discard' && (a as any).cardId === null)).toBe(true);
    expect(actions.some(a => a.kind === 'tenzen_discard' && (a as any).cardId === 'tenzen_persistence_matrix')).toBe(true);
    expect(actions.some(a => a.kind === 'tenzen_discard' && (a as any).cardId === 'tenzen_shimmer')).toBe(true);
  });
});

// ─── World card effects ───────────────────────────────────────────────────────

describe('world_card_effect', () => {
  test('Normagne Knights enumerates each discard choice in hand', () => {
    let s = giveCards(makeState(), 'xarm', ['xarm_war_cry', 'xarm_war_frenzy']);
    s = {
      ...s,
      pendingAction: {
        waitingFor: 'xarm',
        actionKind: 'world_card_effect',
        context: { cardId: 'normagne_knights' },
      },
    };
    const actions = getLegalActions(s, 'xarm').filter(a => a.kind === 'world_card_effect');
    expect(actions).toHaveLength(2);
    expect(actions.some(a => (a as any).choices.cardId === 'xarm_war_cry')).toBe(true);
    expect(actions.some(a => (a as any).choices.cardId === 'xarm_war_frenzy')).toBe(true);
  });

  test('Dark Elf Corsairs enumerates unique removable figures in the pending region (dedupes identical)', () => {
    let s = placeFollower(makeState(), 'xarm', 'cultist', 'norrsund');
    s = placeFollower(s, 'xarm', 'cultist', 'norrsund');
    s = placeFollower(s, 'xarm', 'warrior', 'norrsund');
    s = {
      ...s,
      pendingAction: {
        waitingFor: 'xarm',
        actionKind: 'world_card_effect',
        context: { cardId: 'dark_elf_corsairs', regionId: 'norrsund' },
      },
    };
    const actions = getLegalActions(s, 'xarm').filter(a => a.kind === 'world_card_effect');
    // 2 identical cultists dedupe to 1, plus 1 warrior = 2 unique choices
    expect(actions).toHaveLength(2);
    const chosenClasses = actions.map(a => {
      const fid = (a as any).choices.followerId;
      return followersInRegion(s, 'norrsund', 'xarm').find(f => f.id === fid)!.class;
    }).sort();
    expect(chosenClasses).toEqual(['cultist', 'warrior']);
  });
});

// ─── Upgrade choice ───────────────────────────────────────────────────────────

describe('upgrade_choice', () => {
  test('returns all available upgrade cards', () => {
    let s = makeState({
      pendingAction: { waitingFor: 'xarm', actionKind: 'upgrade_choice', context: {} },
    });
    const actions = getLegalActions(s, 'xarm');
    expect(actions.every(a => a.kind === 'upgrade_choice')).toBe(true);
    expect(actions.length).toBe(s.powers.xarm!.availableUpgradeIds.length);
  });
});

// ─── Corruption harvest choice ────────────────────────────────────────────────

describe('corruption_harvest_choice', () => {
  test('returns action with up to maxKills enemy cultists/warriors', () => {
    let s = makeState({
      pendingAction: {
        waitingFor: 'gormen',
        actionKind: 'corruption_harvest_choice',
        context: { regionId: 'norrsund', maxKills: 2 },
      },
    });
    s = placeFollower(s, 'xarm', 'cultist', 'norrsund');
    const actions = getLegalActions(s, 'gormen');
    expect(actions.length).toBeGreaterThan(0);
    expect(actions[0]!.kind).toBe('corruption_harvest_choice');
  });
});

// ─── Card on play choice ──────────────────────────────────────────────────────

describe('card_on_play_choice', () => {
  test('War March returns move actions for own figures in other regions', () => {
    let s = placeFollower(makeState(), 'xarm', 'warrior', 'talvimaa');
    s = {
      ...s,
      pendingAction: {
        waitingFor: 'xarm',
        actionKind: 'card_on_play_choice',
        context: { cardId: 'xarm_call_to_war', regionId: 'norrsund' },
      },
    };
    const actions = getLegalActions(s, 'xarm');
    expect(actions.some(a => a.kind === 'card_on_play_choice')).toBe(true);
  });

  test('Phase Shift returns move actions for cultists/warriors in region', () => {
    let s = placeFollower(makeState(), 'gormen', 'cultist', 'norrsund');
    s = {
      ...s,
      pendingAction: {
        waitingFor: 'tenzen',
        actionKind: 'card_on_play_choice',
        context: { cardId: 'tenzen_teleport', regionId: 'norrsund' },
      },
    };
    const actions = getLegalActions(s, 'tenzen');
    expect(actions.some(a =>
      a.kind === 'card_on_play_choice' && (a as any).cardId === 'tenzen_teleport',
    )).toBe(true);
  });

  test("Meddling of Rats returns opponent targets with figures in region", () => {
    let s = giveCards(makeState(), 'xarm', ['xarm_war_cry']);
    // Target must have figures in the region
    s = placeFollower(s, 'xarm', 'cultist', 'norrsund');
    s = {
      ...s,
      pendingAction: {
        waitingFor: 'tenzen',
        actionKind: 'card_on_play_choice',
        context: { cardId: 'tenzen_the_meddling_of_rats', regionId: 'norrsund' },
      },
    };
    const actions = getLegalActions(s, 'tenzen');
    expect(actions.some(a =>
      a.kind === 'card_on_play_choice' && (a as any).choices?.targetPower === 'xarm',
    )).toBe(true);
  });

  test('forced_discard enumerates 2-card combinations (Meddling of Rats path)', () => {
    let s = giveCards(makeState(), 'gormen', ['gormen_pandemic', 'gormen_decay', 'gormen_rain_of_bile']);
    s = {
      ...s,
      pendingAction: {
        waitingFor: 'gormen',
        actionKind: 'forced_discard',
        context: { count: 2, returnTo: 'tenzen' },
      },
    };
    const actions = getLegalActions(s, 'gormen').filter(a => a.kind === 'forced_discard') as Array<import('../types.js').ForcedDiscardAction>;
    // Every legal action must contain exactly 2 card ids — picking one
    // leaves the AI submitting a single-card discard, which was the bug.
    expect(actions.length).toBeGreaterThan(0);
    for (const a of actions) {
      expect(a.cardIds).toHaveLength(2);
    }
    // C(3, 2) = 3 distinct combinations of 3 unique cards.
    const keys = new Set(actions.map(a => [...a.cardIds].sort().join('|')));
    expect(keys.size).toBe(3);
  });

  test('forced_discard with duplicate cards in hand allows discarding both copies', () => {
    let s = giveCards(makeState(), 'gormen', ['gormen_pandemic', 'gormen_pandemic', 'gormen_decay']);
    s = {
      ...s,
      pendingAction: {
        waitingFor: 'gormen',
        actionKind: 'forced_discard',
        context: { count: 2, returnTo: 'tenzen' },
      },
    };
    const actions = getLegalActions(s, 'gormen').filter(a => a.kind === 'forced_discard') as Array<import('../types.js').ForcedDiscardAction>;
    const keys = new Set(actions.map(a => [...a.cardIds].sort().join('|')));
    // Multisets of 2 from {pandemic:2, decay:1}: {pandemic,pandemic}, {pandemic,decay}.
    expect(keys.has('gormen_pandemic|gormen_pandemic')).toBe(true);
    expect(keys.has('gormen_decay|gormen_pandemic')).toBe(true);
    expect(keys.size).toBe(2);
    for (const a of actions) expect(a.cardIds).toHaveLength(2);
  });

  test('forced_discard with hand smaller than required count discards everything', () => {
    let s = giveCards(makeState(), 'gormen', ['gormen_decay']);
    s = {
      ...s,
      pendingAction: {
        waitingFor: 'gormen',
        actionKind: 'forced_discard',
        context: { count: 2, returnTo: 'tenzen' },
      },
    };
    const actions = getLegalActions(s, 'gormen').filter(a => a.kind === 'forced_discard') as Array<import('../types.js').ForcedDiscardAction>;
    // Required clamps to hand.length=1.
    expect(actions).toHaveLength(1);
    expect(actions[0]!.cardIds).toEqual(['gormen_decay']);
  });

  test("Fate's Aegis returns own figures in region", () => {
    let s = placeFollower(makeState(), 'tenzen', 'warrior', 'norrsund');
    s = {
      ...s,
      pendingAction: {
        waitingFor: 'tenzen',
        actionKind: 'card_on_play_choice',
        context: { cardId: 'tenzen_fate_shield', regionId: 'norrsund' },
      },
    };
    const actions = getLegalActions(s, 'tenzen');
    expect(actions.some(a =>
      a.kind === 'card_on_play_choice' && (a as any).cardId === 'tenzen_fate_shield',
    )).toBe(true);
  });

  test('Invisible Hand returns token move actions', () => {
    let s = addToken(makeState(), 'norrsund', 'noble');
    s = {
      ...s,
      pendingAction: {
        waitingFor: 'lasha',
        actionKind: 'card_on_play_choice',
        context: { cardId: 'lasha_hidden_influence', regionId: 'norrsund' },
      },
    };
    const actions = getLegalActions(s, 'lasha');
    expect(actions.length).toBeGreaterThan(0);
    expect(actions[0]!.kind).toBe('card_on_play_choice');
  });

  test('Enthrallment returns enemy cultists in region', () => {
    let s = placeFollower(makeState(), 'gormen', 'cultist', 'norrsund');
    s = {
      ...s,
      pendingAction: {
        waitingFor: 'lasha',
        actionKind: 'card_on_play_choice',
        context: { cardId: 'lasha_narcotic_musk', regionId: 'norrsund' },
      },
    };
    const actions = getLegalActions(s, 'lasha');
    expect(actions.some(a =>
      a.kind === 'card_on_play_choice' && (a as any).cardId === 'lasha_narcotic_musk',
    )).toBe(true);
  });

  test('Meddling of Rats skips empty-handed opponents when another opponent in region has cards', () => {
    let s = placeFollower(makeState(), 'xarm', 'cultist', 'norrsund');
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    s = giveCards(s, 'xarm', []);
    s = giveCards(s, 'gormen', ['gormen_decay']);
    s = {
      ...s,
      pendingAction: {
        waitingFor: 'tenzen',
        actionKind: 'card_on_play_choice',
        context: { cardId: 'tenzen_the_meddling_of_rats', regionId: 'norrsund' },
      },
    };
    const actions = getLegalActions(s, 'tenzen');
    expect(actions).toHaveLength(1);
    expect((actions[0] as any).choices?.targetPower).toBe('gormen');
  });

  test('tenzen_discard never offers tenzen_siphon_power for discard', () => {
    let s = giveCards(makeState(), 'tenzen', ['tenzen_siphon_power', 'tenzen_shimmer']);
    s = {
      ...s,
      phase: 'end',
      pendingAction: { waitingFor: 'tenzen', actionKind: 'tenzen_discard', context: {} },
    };
    const actions = getLegalActions(s, 'tenzen');
    expect(actions.some(a => a.kind === 'tenzen_discard' && (a as any).cardId === 'tenzen_siphon_power')).toBe(false);
    expect(actions.some(a => a.kind === 'tenzen_discard' && (a as any).cardId === 'tenzen_shimmer')).toBe(true);
  });

  test('tenzen_discard allows discarding duplicate copies of protected keep cards', () => {
    let s = giveCards(makeState(), 'tenzen', ['tenzen_fate_shield', 'tenzen_fate_shield', 'tenzen_siphon_power']);
    s = {
      ...s,
      phase: 'end',
      pendingAction: { waitingFor: 'tenzen', actionKind: 'tenzen_discard', context: {} },
    };
    const actions = getLegalActions(s, 'tenzen');
    expect(actions.some(a => a.kind === 'tenzen_discard' && (a as any).cardId === 'tenzen_fate_shield')).toBe(true);
    expect(actions.some(a => a.kind === 'tenzen_discard' && (a as any).cardId === 'tenzen_siphon_power')).toBe(false);
  });

  test('upgraded Apprentice moving out of a ruined region with Chaos Stone auto-bundles carry: true', () => {
    let s = makeState();
    s = {
      ...s,
      phase: 'summoning',
      pendingAction: { waitingFor: 'tenzen', actionKind: 'summoning_action', context: {} },
      powers: {
        ...s.powers,
        tenzen: {
          ...s.powers.tenzen,
          powerPoints: 6,
          upgradesInPlay: ['tenzen_apprentices_up'],
          followers: s.powers.tenzen.followers.map((f, idx) =>
            idx === 0 ? { ...f, regionId: 'norrsund' } : f,
          ),
        },
      },
      regions: {
        ...s.regions,
        norrsund: { ...s.regions.norrsund, ruinationCardIndex: 1, tokens: ['chaos_stone'] },
        talvimaa: { ...s.regions.talvimaa, ruinationCardIndex: null, tokens: [] },
      },
    };
    const actions = getLegalActions(s, 'tenzen');
    const moveOut = actions.find(a =>
      a.kind === 'summoning_summon_figure' && a.toRegion === 'talvimaa' && a.followerId === s.powers.tenzen.followers[0]!.id,
    );
    expect(moveOut).toBeDefined();
    expect((moveOut as any).carry).toBe(true);
  });
});
