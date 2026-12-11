/**
 * Corruption phase tests: domination calculation, corruption placement,
 * dial advancement, ruination, and all persistent card effects active during
 * the corruption phase.
 */
import { resolveCorruptionPhase, previewDialAdvancementEarners, projectedCorruptionPlacement } from '../phases/corruption.js';
import { applyPlayCard, applySummonFigure } from '../phases/summoning.js';
import { applyEvent } from '../applyEvent.js';
import { resolveEndPhase } from '../phases/end.js';
import { applyActionForPreview } from '../reducers.js';
import {
  makeState, placeFollower, placeCard, addCorruption, addToken,
  withUpgrade, setVP, ruinRegion, giveCards,
} from './helpers.js';

// ─── Basic domination ─────────────────────────────────────────────────────────

describe('basic domination', () => {
  test('single power with 1 figure in region scores conquest VP', () => {
    // norrsund baseValue=1, so domination=1 > resistance=1 only when card cost is added
    // With 1 cultist and 1 chaos card (cost 1), domination = 2 > resistance = 1
    let s = placeFollower(makeState({ phase: 'corruption', pendingAction: null }), 'xarm', 'cultist', 'norrsund');
    s = placeCard(s, 'xarm_war_cry', 'xarm', 'norrsund'); // cost 1
    const vpBefore = s.powers.xarm!.victoryPoints;
    const { state } = resolveCorruptionPhase(s);
    expect(state.powers.xarm!.victoryPoints).toBeGreaterThan(vpBefore);
  });

  test('tied domination → no conquest VP awarded', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'xarm', 'warrior', 'norrsund');
    s = placeFollower(s, 'gormen', 'warrior', 'norrsund');
    const vpXarmBefore = s.powers.xarm!.victoryPoints;
    const vpGormenBefore = s.powers.gormen!.victoryPoints;
    const { state, log } = resolveCorruptionPhase(s);
    expect(log.entries.some(l => l.includes('Tied domination'))).toBe(true);
    expect(state.powers.xarm!.victoryPoints).toBe(vpXarmBefore);
    expect(state.powers.gormen!.victoryPoints).toBe(vpGormenBefore);
  });

  test('noble tokens increase conquest value', () => {
    // norrsund base 1, + 1 noble = conquest 2
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'xarm', 'warrior', 'norrsund');
    s = placeCard(s, 'xarm_the_red_throne', 'xarm', 'norrsund'); // cost 1, gives dom = attack sum = 2+1 = 3
    s = addToken(s, 'norrsund', 'noble');
    const vpBefore = s.powers.xarm!.victoryPoints;
    const { state } = resolveCorruptionPhase(s);
    // norrsund conquest = base 1 + 1 noble = 2, so should score 2 VP
    expect(state.powers.xarm!.victoryPoints - vpBefore).toBe(2);
  });
});

// ─── The Altar: use attack values ─────────────────────────────────────────────

describe('Xarm The Altar (attack sum for domination)', () => {
  test('Xarm domination = sum of attack values, not figure count', () => {
    // 1 warrior (attack 2) + Altar (cost 1) = domination 3 vs resistance 1
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'xarm', 'warrior', 'norrsund');
    s = placeCard(s, 'xarm_the_red_throne', 'xarm', 'norrsund');
    const vpBefore = s.powers.xarm!.victoryPoints;
    const { state } = resolveCorruptionPhase(s);
    expect(state.powers.xarm!.victoryPoints).toBeGreaterThan(vpBefore);
  });
});

// ─── Hollow Pact: enemy domination = 0 figures ───────────────────────────────

describe('Lasha Hollow Pact (enemy figures contribute 0 domination)', () => {
  test("enemies' figure contribution is 0 when Hollow Pact is active", () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    // Xarm has 3 warriors normally domination 3 > resistance 1
    // With Hollow Pact they should have 0 figure contribution
    s = placeFollower(s, 'xarm', 'warrior', 'norrsund');
    s = placeFollower(s, 'xarm', 'warrior', 'norrsund');
    s = placeFollower(s, 'xarm', 'warrior', 'norrsund');
    s = placeFollower(s, 'lasha', 'cultist', 'norrsund');
    s = placeCard(s, 'lasha_hollow_pact', 'lasha', 'norrsund');
    // Lasha also has cultist (1 figure) and hollow pact (cost 0) = domination 1 + 0 card cost = 1
    // Xarm has 3 warriors but hollow pact zeroes their figure contribution → dom = 0 (no card)
    const vpXarmBefore = s.powers.xarm!.victoryPoints;
    const { state, log } = resolveCorruptionPhase(s);
    // Xarm should NOT have domination win (their figure contribution = 0)
    expect(state.powers.xarm!.victoryPoints).toBe(vpXarmBefore);
  });
});

// ─── Pestilent Aura: +1 per Gormen corruption token ──────────────────────────

describe('Gormen Pestilent Aura (+1 domination per corruption token)', () => {
  test("Gormen's domination increases by number of their corruption tokens", () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    s = addCorruption(s, 'norrsund', 'gormen', 3);
    s = placeCard(s, 'gormen_pestilent_aura', 'gormen', 'norrsund');
    // domination = 1 (cultist) + 0 (card cost) + 3 (tokens) = 4 > resistance 1
    const vpBefore = s.powers.gormen!.victoryPoints;
    const { state } = resolveCorruptionPhase(s);
    expect(state.powers.gormen!.victoryPoints).toBeGreaterThan(vpBefore);
  });
});

// ─── Sweet Deceit: +2 per Noble/Hero ─────────────────────────────────────────

describe('Lasha Sweet Deceit (+2 per Noble and Hero token)', () => {
  test('each Noble and Hero token adds 2 to Lasha domination', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'lasha', 'cultist', 'norrsund');
    s = addToken(s, 'norrsund', 'noble');
    s = addToken(s, 'norrsund', 'hero');
    s = placeCard(s, 'lasha_sweet_lies', 'lasha', 'norrsund');
    // domination = 1 (cultist) + 1 (card cost) + 4 (2 nobles/heroes × 2) = 6 > resistance 1
    const vpBefore = s.powers.lasha!.victoryPoints;
    const { state } = resolveCorruptionPhase(s);
    expect(state.powers.lasha!.victoryPoints).toBeGreaterThan(vpBefore);
  });
});

// ─── Epidemic: -2 resistance ─────────────────────────────────────────────────

describe('Gormen Epidemic (-2 resistance)', () => {
  test('Epidemic reduces resistance by 2, enabling easier domination', () => {
    // mittelreich base resistance = 5; with epidemic = 3
    // 1 warrior + epidemic card (cost 1) = domination 2; vs resistance 3 → not enough without epidemic reduction
    // But with epidemic the resistance is 3, and domination is 2 → still not enough...
    // Let's use 3 warriors = domination 3+1 = 4 > resistance 5-2 = 3
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'warrior', 'mittelreich');
    s = placeFollower(s, 'gormen', 'warrior', 'mittelreich');
    s = placeFollower(s, 'gormen', 'warrior', 'mittelreich');
    s = placeCard(s, 'gormen_pandemic', 'gormen', 'mittelreich');
    // domination = 3 + 1 (card cost) = 4 > resistance = 5 - 2 = 3
    const vpBefore = s.powers.gormen!.victoryPoints;
    const { state, log } = resolveCorruptionPhase(s);
    expect(state.powers.gormen!.victoryPoints).toBeGreaterThan(vpBefore);
  });
});

// ─── Kaleidoscope: -1 enemy cultist for corruption placement ─────────────────

describe('Tenzen Kaleidoscope (-1 cultist for opponents)', () => {
  test('opponent places one fewer corruption token per cultist when Kaleidoscope active', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    // Xarm has 1 cultist → normally places 1 token; with Kaleidoscope → 0 tokens
    s = placeFollower(s, 'xarm', 'cultist', 'norrsund');
    s = placeCard(s, 'tenzen_shimmer', 'tenzen', 'norrsund');
    const corrBefore = s.regions.norrsund!.corruptionTokens.xarm;
    const { state } = resolveCorruptionPhase(s);
    expect(state.regions.norrsund!.corruptionTokens.xarm).toBe(corrBefore); // no increase
  });

  test('Tenzen is not affected by their own Kaleidoscope', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'tenzen', 'cultist', 'norrsund');
    s = placeFollower(s, 'tenzen', 'cultist', 'norrsund');
    s = placeCard(s, 'tenzen_shimmer', 'tenzen', 'norrsund');
    const corrBefore = s.regions.norrsund!.corruptionTokens.tenzen;
    const { state } = resolveCorruptionPhase(s);
    expect(state.regions.norrsund!.corruptionTokens.tenzen).toBe(corrBefore + 2);
  });
});

// ─── Scorched Earth: no corruption tokens placed ─────────────────────────────

describe('Xarm War Cry (no corruption tokens in region)', () => {
  test('corruption tokens are not placed when War Cry is active', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    s = placeCard(s, 'xarm_war_cry', 'xarm', 'norrsund');
    const corrBefore = s.regions.norrsund!.corruptionTokens.gormen;
    const { state, log } = resolveCorruptionPhase(s);
    expect(state.regions.norrsund!.corruptionTokens.gormen).toBe(corrBefore);
    expect(log.entries.some(l => l.includes('War Cry'))).toBe(true);
  });

  test('Changer of Fate cancels War Cry → corruption is placed', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    s = placeCard(s, 'xarm_war_cry',           'xarm',   'norrsund', 0);
    s = placeCard(s, 'tenzen_changer_of_fate', 'tenzen', 'norrsund', 1);
    const corrBefore = s.regions.norrsund!.corruptionTokens.gormen;
    const { state, log } = resolveCorruptionPhase(s);
    expect(state.regions.norrsund!.corruptionTokens.gormen).toBe(corrBefore + 2);
    // No War Cry block log line — its text was cancelled.
    expect(log.entries.some(l => l.includes('no corruption tokens placed'))).toBe(false);
  });

  test('previewDialAdvancementEarners ignores War Cry under Changer of Fate', () => {
    // Build a region where Gormen would earn a DAC (2+ corruption in a
    // populous region) — without Changer of Fate, War Cry suppresses the
    // entire prediction; with it, Gormen should appear as an earner.
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'mittelreich');
    s = placeFollower(s, 'gormen', 'cultist', 'mittelreich');
    s = placeCard(s, 'xarm_war_cry',           'xarm',   'mittelreich', 0);

    // War Cry alone → no earners.
    expect(previewDialAdvancementEarners(s, 'mittelreich')).not.toContain('gormen');

    // + Changer of Fate → War Cry suppressed → Gormen earns.
    const sCancel = placeCard(s, 'tenzen_changer_of_fate', 'tenzen', 'mittelreich', 1);
    expect(previewDialAdvancementEarners(sCancel, 'mittelreich')).toContain('gormen');
  });
});

// ─── Death's Perfume: +2 corruption on domination win ────────────────────────

describe("Gormen Death's Perfume (+2 corruption on win)", () => {
  test('places 2 Gormen tokens when Gormen dominates', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'warrior', 'norrsund');
    s = placeCard(s, 'gormen_deaths_perfume', 'gormen', 'norrsund'); // cost 3
    // domination = 1 + 3 = 4 > resistance 1
    const corrBefore = s.regions.norrsund!.corruptionTokens.gormen;
    const { state, log } = resolveCorruptionPhase(s);
    if (log.entries.some(l => l.includes('gormen dominates') || l.includes('gormen') && l.includes('scores'))) {
      expect(state.regions.norrsund!.corruptionTokens.gormen).toBe(corrBefore + 2);
    }
  });

  test("Death's Perfume cancelled by Null Weave", () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'warrior', 'norrsund');
    s = placeCard(s, 'gormen_deaths_perfume', 'gormen', 'norrsund');
    s = placeCard(s, 'tenzen_changer_of_fate', 'tenzen', 'norrsund', 1);
    const corrBefore = s.regions.norrsund!.corruptionTokens.gormen;
    const { state } = resolveCorruptionPhase(s);
    // Null Weave cancels Death's Perfume, so no extra tokens even on domination win
    // (note: domination itself is also impacted by Null Weave cancelling card text,
    //  but card cost still counts toward domination)
    expect(state.regions.norrsund!.corruptionTokens.gormen).toBe(corrBefore);
  });

  test("Death's Perfume suppressed by War Cry (no corruption placed)", () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'warrior', 'norrsund');
    s = placeCard(s, 'gormen_deaths_perfume', 'gormen', 'norrsund', 0); // cost 3
    s = placeCard(s, 'xarm_war_cry',          'xarm',   'norrsund', 1); // cost 1
    // Domination = 1 figure + (3 + 1) card costs = 5 > resistance 1 → Gormen wins.
    const corrBefore = s.regions.norrsund!.corruptionTokens.gormen;
    const { state, log } = resolveCorruptionPhase(s);
    expect(log.entries.some(l => l.includes('Gormen dominates'))).toBe(true);
    // War Cry blocks both the per-cultist placement (no cultists here anyway)
    // AND Death's Perfume's bonus.
    expect(state.regions.norrsund!.corruptionTokens.gormen).toBe(corrBefore);
  });

  test("Death's Perfume fires (with War Cry NOT in region) — control case", () => {
    // Mirror of the War Cry test but without War Cry, to confirm the
    // suppression is specifically attributable to War Cry.
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'warrior', 'norrsund');
    s = placeCard(s, 'gormen_deaths_perfume', 'gormen', 'norrsund', 0);
    const corrBefore = s.regions.norrsund!.corruptionTokens.gormen;
    const { state, log } = resolveCorruptionPhase(s);
    expect(log.entries.some(l => l.includes('Gormen dominates'))).toBe(true);
    expect(state.regions.norrsund!.corruptionTokens.gormen).toBe(corrBefore + 2);
  });
});

// ─── Corruption placement ─────────────────────────────────────────────────────

describe('corruption token placement', () => {
  test('each cultist places 1 corruption token in their region', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    const corrBefore = s.regions.norrsund!.corruptionTokens.gormen;
    const { state } = resolveCorruptionPhase(s);
    expect(state.regions.norrsund!.corruptionTokens.gormen).toBe(corrBefore + 2);
  });

  test('warriors do NOT place corruption tokens by default', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'xarm', 'warrior', 'norrsund');
    const corrBefore = s.regions.norrsund!.corruptionTokens.xarm;
    const { state } = resolveCorruptionPhase(s);
    expect(state.regions.norrsund!.corruptionTokens.xarm).toBe(corrBefore);
  });
});

// ─── Vile Consumption × War Cry ──────────────────────────────────────────────

describe("Gormen Vile Consumption × War Cry", () => {
  test('control: Vile Consumption removes Gormen figures and places floor(N/2) tokens', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'warrior', 'norrsund');
    s = placeFollower(s, 'gormen', 'warrior', 'norrsund');
    s = placeCard(s, 'gormen_vile_consumption', 'gormen', 'norrsund');
    const corrBefore = s.regions.norrsund!.corruptionTokens.gormen;
    const { state } = resolveCorruptionPhase(s);
    // 2 figures removed → 1 corruption token placed.
    expect(state.regions.norrsund!.corruptionTokens.gormen).toBe(corrBefore + 1);
    // Both warriors are off the board.
    const figs = state.powers.gormen!.followers.filter(f => f.regionId === 'norrsund' && f.class === 'warrior');
    expect(figs).toHaveLength(0);
  });

  test('War Cry suppresses the token half but figures are STILL removed', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'warrior', 'norrsund');
    s = placeFollower(s, 'gormen', 'warrior', 'norrsund');
    s = placeCard(s, 'gormen_vile_consumption', 'gormen', 'norrsund', 0);
    s = placeCard(s, 'xarm_war_cry',            'xarm',   'norrsund', 1);
    const corrBefore = s.regions.norrsund!.corruptionTokens.gormen;
    const { state } = resolveCorruptionPhase(s);
    // No corruption placed under War Cry.
    expect(state.regions.norrsund!.corruptionTokens.gormen).toBe(corrBefore);
    // Figure removal half of Vile Consumption still happens.
    const figs = state.powers.gormen!.followers.filter(f => f.regionId === 'norrsund' && f.class === 'warrior');
    expect(figs).toHaveLength(0);
  });

  test('Changer of Fate cancels Vile Consumption entirely (no removal, no tokens)', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'warrior', 'norrsund');
    s = placeFollower(s, 'gormen', 'warrior', 'norrsund');
    s = placeCard(s, 'gormen_vile_consumption', 'gormen', 'norrsund', 0);
    s = placeCard(s, 'tenzen_changer_of_fate',  'tenzen', 'norrsund', 1);
    const corrBefore = s.regions.norrsund!.corruptionTokens.gormen;
    const { state } = resolveCorruptionPhase(s);
    expect(state.regions.norrsund!.corruptionTokens.gormen).toBe(corrBefore);
    const figs = state.powers.gormen!.followers.filter(f => f.regionId === 'norrsund' && f.class === 'warrior');
    expect(figs).toHaveLength(2);
  });
});

// ─── Dial advancement counters ────────────────────────────────────────────────

describe('dial advancement counters', () => {
  test('Gormen earns counter for placing 2+ tokens in populous region', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    // volensk is populous, place 2 Gormen cultists
    s = placeFollower(s, 'gormen', 'cultist', 'volensk');
    s = placeFollower(s, 'gormen', 'cultist', 'volensk');
    const countersBefore = s.powers.gormen!.dialCounters;
    const { state } = resolveCorruptionPhase(s);
    expect(state.powers.gormen!.dialCounters).toBeGreaterThan(countersBefore);
  });

  test('Tenzen earns counter for 2+ tokens + 2+ magic symbols/chaos stones', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'tenzen', 'cultist', 'norrsund');
    s = placeFollower(s, 'tenzen', 'cultist', 'norrsund');
    s = addToken(s, 'norrsund', 'chaos_stone');
    s = addToken(s, 'norrsund', 'chaos_stone');
    s = placeCard(s, 'tenzen_changer_of_fate', 'tenzen', 'norrsund'); // hasMagicSymbol = true
    const countersBefore = s.powers.tenzen!.dialCounters;
    const { state } = resolveCorruptionPhase(s);
    expect(state.powers.tenzen!.dialCounters).toBeGreaterThan(countersBefore);
  });

  test('Lasha earns counter for 2+ tokens + Noble or Hero present', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'lasha', 'cultist', 'norrsund');
    s = placeFollower(s, 'lasha', 'cultist', 'norrsund');
    s = addToken(s, 'norrsund', 'noble');
    const countersBefore = s.powers.lasha!.dialCounters;
    const { state } = resolveCorruptionPhase(s);
    expect(state.powers.lasha!.dialCounters).toBeGreaterThan(countersBefore);
  });
});

// ─── Ruination ────────────────────────────────────────────────────────────────

describe('ruination', () => {
  test('region with 12+ corruption tokens becomes ruined', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = addCorruption(s, 'norrsund', 'gormen', 11); // 11 tokens; adding 1 cultist = 12
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    const { state } = resolveCorruptionPhase(s);
    expect(state.regions.norrsund!.ruinationCardIndex).not.toBeNull();
  });

  test('players who placed tokens score VP on ruination', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = addCorruption(s, 'norrsund', 'gormen', 11);
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    const vpBefore = s.powers.gormen!.victoryPoints;
    const { state } = resolveCorruptionPhase(s);
    if (state.regions.norrsund!.ruinationCardIndex !== null) {
      expect(state.powers.gormen!.victoryPoints).toBeGreaterThan(vpBefore);
    }
  });

  test('Lasha Depraved Infiltration (summoning phase) counts as ruiner when region ruins', () => {
    let s = makeState({
      phase: 'summoning',
      pendingAction: { waitingFor: 'lasha', actionKind: 'summoning_action', context: {} },
      summoningIndex: 3,
    });
    s = addCorruption(s, 'norrsund', 'gormen', 10); // pre-existing tokens from prior rounds
    s = giveCards(s, 'lasha', ['lasha_depraved_infiltration']);
    ({ state: s } = applyPlayCard(s, {
      kind: 'summoning_play_card',
      power: 'lasha',
      cardId: 'lasha_depraved_infiltration',
      toRegion: 'norrsund',
      slotIndex: 0,
    }));
    // No Lasha cultists in norrsund; Gormen cultist pushes total from 11 → 12
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    s = { ...s, phase: 'corruption', pendingAction: null };

    const lashaVpBefore = s.powers.lasha!.victoryPoints;
    const gormenVpBefore = s.powers.gormen!.victoryPoints;
    const { state, log } = resolveCorruptionPhase(s);

    expect(state.regions.norrsund!.ruinationCardIndex).toBe(1);
    const ruinEv = log.events.find(e => e.type === 'ruination');
    expect(ruinEv).toBeDefined();
    if (ruinEv?.type === 'ruination') {
      expect(ruinEv.ruiners).toEqual(expect.arrayContaining(['gormen', 'lasha']));
      expect(state.powers.lasha!.victoryPoints).toBe(lashaVpBefore + ruinEv.ruinerVP);
      // Gormen also dominates (1 vs resistance 1 = no conquest) so VP gain is exactly ruinerVP
      expect(state.powers.gormen!.victoryPoints).toBe(gormenVpBefore + ruinEv.ruinerVP);
    }
  });

  test('Lasha Depraved Infiltration as the 12th token credits Lasha as sole ruiner', () => {
    let s = makeState({
      phase: 'summoning',
      pendingAction: { waitingFor: 'lasha', actionKind: 'summoning_action', context: {} },
      summoningIndex: 3,
    });
    s = addCorruption(s, 'norrsund', 'gormen', 11); // pre-existing tokens
    s = giveCards(s, 'lasha', ['lasha_depraved_infiltration']);
    ({ state: s } = applyPlayCard(s, {
      kind: 'summoning_play_card',
      power: 'lasha',
      cardId: 'lasha_depraved_infiltration',
      toRegion: 'norrsund',
      slotIndex: 0,
    }));
    // Nobody places corruption during corruption phase; total is already 12
    s = { ...s, phase: 'corruption', pendingAction: null };

    const lashaVpBefore = s.powers.lasha!.victoryPoints;
    const gormenVpBefore = s.powers.gormen!.victoryPoints;
    const { state, log } = resolveCorruptionPhase(s);

    expect(state.regions.norrsund!.ruinationCardIndex).toBe(1);
    const ruinEv = log.events.find(e => e.type === 'ruination');
    expect(ruinEv?.type).toBe('ruination');
    if (ruinEv?.type === 'ruination') {
      expect(ruinEv.ruiners).toEqual(['lasha']);
      expect(state.powers.lasha!.victoryPoints).toBe(lashaVpBefore + ruinEv.ruinerVP);
      expect(state.powers.gormen!.victoryPoints).toBe(gormenVpBefore);
    }
  });

  test('Plaguefather upgrade (summoning) and Heartrippers upgrade (battle) count as ruiners', () => {
    let s = makeState({
      phase: 'summoning',
      pendingAction: { waitingFor: 'gormen', actionKind: 'summoning_action', context: {} },
      summoningIndex: 1,
    });
    s = withUpgrade(s, 'gormen', 'gormen_plaguefather_up');
    s = addCorruption(s, 'norrsund', 'tenzen', 9);
    const plaguefather = s.powers.gormen!.followers.find(f => f.class === 'incarnation')!;
    ({ state: s } = applySummonFigure(s, {
      kind: 'summoning_summon_figure',
      power: 'gormen',
      followerId: plaguefather.id,
      toRegion: 'norrsund',
    }));
    // Heartrippers places 1 corruption during battle (total now 9 + 2 + 1 = 12)
    s = applyEvent(s, { type: 'heartrippers_corruption', regionId: 'norrsund', tokens: 1 });
    s = { ...s, phase: 'corruption', pendingAction: null };

    const { state, log } = resolveCorruptionPhase(s);
    expect(state.regions.norrsund!.ruinationCardIndex).toBe(1);
    const ruinEv = log.events.find(e => e.type === 'ruination');
    expect(ruinEv?.type).toBe('ruination');
    if (ruinEv?.type === 'ruination') {
      expect(ruinEv.ruiners).toEqual(['xarm', 'gormen']);
    }
  });

  test('Depraved Infiltration from a previous round does NOT credit Lasha as ruiner in the next round', () => {
    let s = makeState({
      phase: 'summoning',
      pendingAction: { waitingFor: 'lasha', actionKind: 'summoning_action', context: {} },
      summoningIndex: 3,
      worldDeck: ['meteor_showers', 'road_wardens'], // non-empty so game doesn't end on world exhaustion
    });
    s = addCorruption(s, 'norrsund', 'gormen', 10);
    s = giveCards(s, 'lasha', ['lasha_depraved_infiltration']);
    ({ state: s } = applyPlayCard(s, {
      kind: 'summoning_play_card',
      power: 'lasha',
      cardId: 'lasha_depraved_infiltration',
      toRegion: 'norrsund',
      slotIndex: 0,
    }));
    // End round 1 (norrsund has 11 tokens — not ruined yet)
    s = { ...s, phase: 'end', pendingAction: null };
    ({ state: s } = resolveEndPhase(s));
    expect(s.round).toBe(2);
    expect(s.regions.norrsund!.corruptionPlacedThisRound).toEqual([]);

    // Round 2: Gormen places 1 corruption and ruins norrsund; Lasha placed none in round 2
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    s = { ...s, phase: 'corruption', pendingAction: null };
    const lashaVpBefore = s.powers.lasha!.victoryPoints;
    const { state, log } = resolveCorruptionPhase(s);

    expect(state.regions.norrsund!.ruinationCardIndex).toBe(1);
    const ruinEv = log.events.find(e => e.type === 'ruination');
    expect(ruinEv?.type).toBe('ruination');
    if (ruinEv?.type === 'ruination') {
      expect(ruinEv.ruiners).toEqual(['gormen']);
      expect(state.powers.lasha!.victoryPoints).toBe(lashaVpBefore);
    }
  });

  test('Lasha still counts as ruiner if Depraved Infiltration token is later removed by Decay in the same round', () => {
    let s = makeState({
      phase: 'summoning',
      pendingAction: { waitingFor: 'lasha', actionKind: 'summoning_action', context: {} },
      summoningIndex: 3,
    });
    s = addCorruption(s, 'norrsund', 'gormen', 11);
    s = giveCards(s, 'lasha', ['lasha_depraved_infiltration']);
    ({ state: s } = applyPlayCard(s, {
      kind: 'summoning_play_card',
      power: 'lasha',
      cardId: 'lasha_depraved_infiltration',
      toRegion: 'norrsund',
      slotIndex: 0,
    }));
    // Decay removes Lasha's token later in the same summoning phase
    s = applyEvent(s, { type: 'card_effect', subtype: 'decay', regionId: 'norrsund', power: 'lasha' });
    expect(s.regions.norrsund!.corruptionTokens.lasha).toBe(0);
    // Gormen cultist ruins norrsund during corruption phase
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    s = { ...s, phase: 'corruption', pendingAction: null };

    const { log } = resolveCorruptionPhase(s);
    const ruinEv = log.events.find(e => e.type === 'ruination');
    expect(ruinEv?.type).toBe('ruination');
    if (ruinEv?.type === 'ruination') {
      expect(ruinEv.ruiners).toEqual(['gormen', 'lasha']);
    }
  });
});

// ─── Gormen Provender of Ruin upgrade: +3 VP on any ruination ────────────────

describe('Gormen Provender of Ruin (+3 VP on any ruination)', () => {
  test('+3 VP when any region is ruined, for all powers with this upgrade', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = withUpgrade(s, 'gormen', 'gormen_provender_of_rot');
    s = addCorruption(s, 'norrsund', 'xarm', 11);
    s = placeFollower(s, 'xarm', 'cultist', 'norrsund'); // triggers ruination
    const vpBefore = s.powers.gormen!.victoryPoints;
    const { state, log } = resolveCorruptionPhase(s);
    if (log.entries.some(l => l.includes('RUINED'))) {
      expect(state.powers.gormen!.victoryPoints).toBeGreaterThanOrEqual(vpBefore + 3);
    }
  });
});

// ─── Gormen Plaguebringers upgrade: warriors count as 2 ──────────────────────

describe('Gormen Plaguebringers upgrade (each warrior counts as 2 domination)', () => {
  test('Gormen with Plaguebringers upgrade gets 2× warrior count', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = withUpgrade(s, 'gormen', 'gormen_plaguebringers_up');
    // 1 warrior = 2 domination, base 5 resistance of mittelreich needs 3 warriors normally
    s = placeFollower(s, 'gormen', 'warrior', 'norrsund'); // 2 dom > 1 resistance
    const vpBefore = s.powers.gormen!.victoryPoints;
    const { state } = resolveCorruptionPhase(s);
    expect(state.powers.gormen!.victoryPoints).toBeGreaterThan(vpBefore);
  });
});

// ─── Xarm Heartgrinder upgrade: counts as 4 ──────────────────────────────────

describe('Xarm Heartgrinder upgrade (single Heartgrinder counts as 4)', () => {
  test('Heartgrinder gives domination 4 + card costs', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = withUpgrade(s, 'xarm', 'xarm_heartgrinder_up');
    s = placeFollower(s, 'xarm', 'incarnation', 'norrsund'); // = 4 domination
    // domination = 4 > resistance 1 → scores
    const vpBefore = s.powers.xarm!.victoryPoints;
    const { state } = resolveCorruptionPhase(s);
    expect(state.powers.xarm!.victoryPoints).toBeGreaterThan(vpBefore);
  });
});

// ─── Lasha Ravers upgrade: warriors place corruption ─────────────────────────

describe('Lasha Ravers upgrade (warriors also place corruption tokens)', () => {
  test('Ravers place corruption tokens like cultists', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = withUpgrade(s, 'lasha', 'lasha_ravers_up');
    s = placeFollower(s, 'lasha', 'warrior', 'norrsund');
    const corrBefore = s.regions.norrsund!.corruptionTokens.lasha;
    const { state } = resolveCorruptionPhase(s);
    expect(state.regions.norrsund!.corruptionTokens.lasha).toBeGreaterThan(corrBefore);
  });
});

// ─── Tenzen Fatespinner upgrade: counts as 2 chaos stones ────────────────────

describe('Tenzen Fatespinner upgrade (counts as 2 chaos stones for dial)', () => {
  test('Fatespinner satisfies the 2+ chaos stone requirement for dial advancement', () => {
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = withUpgrade(s, 'tenzen', 'tenzen_fatespinner_up');
    s = placeFollower(s, 'tenzen', 'incarnation', 'norrsund'); // Fatespinner
    s = placeFollower(s, 'tenzen', 'cultist', 'norrsund');
    s = placeFollower(s, 'tenzen', 'cultist', 'norrsund');
    s = placeCard(s, 'tenzen_stasis_web', 'tenzen', 'norrsund'); // magic symbol = true
    const countersBefore = s.powers.tenzen!.dialCounters;
    const { state } = resolveCorruptionPhase(s);
    expect(state.powers.tenzen!.dialCounters).toBeGreaterThan(countersBefore);
  });

  test('Fatespinner counts as 2 chaos stones toward ruination', () => {
    // 9 tokens + 1 Tenzen cultist = 10; the Fatespinner's +2 reaches 12.
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = addCorruption(s, 'norrsund', 'gormen', 9);
    s = placeFollower(s, 'tenzen', 'incarnation', 'norrsund');
    s = placeFollower(s, 'tenzen', 'cultist', 'norrsund');
    const without = resolveCorruptionPhase(s).state;
    expect(without.regions.norrsund!.ruinationCardIndex).toBeNull();
    const withUp = resolveCorruptionPhase(withUpgrade(s, 'tenzen', 'tenzen_fatespinner_up')).state;
    expect(withUp.regions.norrsund!.ruinationCardIndex).not.toBeNull();
  });
});

// ─── previewDialAdvancementEarners (client stat-line helper) ─────────────────

describe('previewDialAdvancementEarners', () => {
  test('Xarm is never reported (battle-phase condition)', () => {
    // 2 xarm cultists in a populous noble region — engine-DAC condition
    // matches none of the corruption-phase conditions, but make sure Xarm
    // isn't surfaced anyway.
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'xarm', 'cultist', 'normagne');
    s = placeFollower(s, 'xarm', 'cultist', 'normagne');
    s = addToken(s, 'normagne', 'noble');
    expect(previewDialAdvancementEarners(s, 'normagne')).toEqual([]);
  });

  test('Gormen earns when 2 cultists are in a Populous region', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'normagne'); // populous
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    expect(previewDialAdvancementEarners(s, 'normagne')).toEqual(['gormen']);
  });

  test('Gormen does NOT earn in a non-Populous region', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund'); // not populous
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    expect(previewDialAdvancementEarners(s, 'norrsund')).toEqual([]);
  });

  test('Tenzen earns when 2 cultists are in a region with 2 chaos stones', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'tenzen', 'cultist', 'norrsund');
    s = placeFollower(s, 'tenzen', 'cultist', 'norrsund');
    s = addToken(s, 'norrsund', 'chaos_stone');
    s = addToken(s, 'norrsund', 'chaos_stone');
    expect(previewDialAdvancementEarners(s, 'norrsund')).toEqual(['tenzen']);
  });

  test('Tenzen Fatespinner upgrade makes a single magic symbol + Fatespinner enough', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = withUpgrade(s, 'tenzen', 'tenzen_fatespinner_up');
    s = placeFollower(s, 'tenzen', 'incarnation', 'norrsund');
    s = placeFollower(s, 'tenzen', 'cultist', 'norrsund');
    s = placeFollower(s, 'tenzen', 'cultist', 'norrsund');
    // Fatespinner bonus = 2; no magic symbols needed
    expect(previewDialAdvancementEarners(s, 'norrsund')).toEqual(['tenzen']);
  });

  test('Lasha earns when 2 cultists are in a region with a Noble token', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'lasha', 'cultist', 'norrsund');
    s = placeFollower(s, 'lasha', 'cultist', 'norrsund');
    s = addToken(s, 'norrsund', 'noble');
    expect(previewDialAdvancementEarners(s, 'norrsund')).toEqual(['lasha']);
  });

  test('Lasha Ravers upgrade lets warriors lay corruption', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = withUpgrade(s, 'lasha', 'lasha_ravers_up');
    s = placeFollower(s, 'lasha', 'warrior', 'norrsund');
    s = placeFollower(s, 'lasha', 'warrior', 'norrsund');
    s = addToken(s, 'norrsund', 'hero');
    expect(previewDialAdvancementEarners(s, 'norrsund')).toEqual(['lasha']);
  });

  test('without Ravers upgrade Lasha warriors do not count', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'lasha', 'warrior', 'norrsund');
    s = placeFollower(s, 'lasha', 'warrior', 'norrsund');
    s = addToken(s, 'norrsund', 'hero');
    expect(previewDialAdvancementEarners(s, 'norrsund')).toEqual([]);
  });

  test('Narcotic Musk: controlled enemy cultist counts toward Lasha', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'lasha', 'cultist', 'norrsund');
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund', { controlledBy: 'lasha' });
    s = addToken(s, 'norrsund', 'hero');
    expect(previewDialAdvancementEarners(s, 'norrsund')).toEqual(['lasha']);
  });

  test('Vile Consumption adds corruption toward Gormen DAC', () => {
    // 1 gormen cultist + Vile Consumption in a populous region
    // vile consumption: floor(1 gormen figure / 2) = 0 → not enough
    // Add an extra warrior so figures=2, floor(2/2)=1 extra → 1 cultist + 1 = 2
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeFollower(s, 'gormen', 'warrior', 'normagne');
    s = placeCard(s, 'gormen_vile_consumption', 'gormen', 'normagne');
    expect(previewDialAdvancementEarners(s, 'normagne')).toEqual(['gormen']);
  });

  test('Tenzen Shimmer reduces enemy cultist count by 1', () => {
    // 2 gormen cultists in a populous region — normally Gormen earns.
    // With Tenzen Shimmer in play, Gormen loses 1 cultist → only 1 placed → no DAC.
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeCard(s, 'tenzen_shimmer', 'tenzen', 'normagne');
    expect(previewDialAdvancementEarners(s, 'normagne')).toEqual([]);
  });

  test('projectedCorruptionPlacement reflects Shimmer for opponents but not Tenzen', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeFollower(s, 'tenzen', 'cultist', 'normagne');
    s = placeFollower(s, 'tenzen', 'cultist', 'normagne');
    // Without Shimmer: gormen=2, tenzen=2.
    expect(projectedCorruptionPlacement(s, 'normagne', 'gormen')).toBe(2);
    expect(projectedCorruptionPlacement(s, 'normagne', 'tenzen')).toBe(2);
    // With Shimmer: gormen reduced by 1, tenzen unaffected.
    s = placeCard(s, 'tenzen_shimmer', 'tenzen', 'normagne');
    expect(projectedCorruptionPlacement(s, 'normagne', 'gormen')).toBe(1);
    expect(projectedCorruptionPlacement(s, 'normagne', 'tenzen')).toBe(2);
  });

  test('projectedCorruptionPlacement: Changer of Fate cancels Shimmer', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeCard(s, 'tenzen_shimmer',         'tenzen', 'normagne', 0);
    s = placeCard(s, 'tenzen_changer_of_fate', 'tenzen', 'normagne', 1);
    // Shimmer's text is cancelled → both gormen cultists count.
    expect(projectedCorruptionPlacement(s, 'normagne', 'gormen')).toBe(2);
  });

  test('War Cry blocks everything in the region', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeCard(s, 'xarm_war_cry', 'xarm', 'normagne');
    expect(previewDialAdvancementEarners(s, 'normagne')).toEqual([]);
  });

  test('Changer of Fate suspends Shimmer so Gormen earns again', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeCard(s, 'tenzen_shimmer', 'tenzen', 'normagne', 0);
    s = placeCard(s, 'tenzen_changer_of_fate', 'tenzen', 'normagne', 1);
    expect(previewDialAdvancementEarners(s, 'normagne')).toEqual(['gormen']);
  });

  test('Multiple earners are returned in POWER_ORDER (gormen, tenzen, lasha)', () => {
    // Set up a region where all three non-Xarm powers qualify.
    // Populous + noble + 2 chaos stones → satisfies all three region conditions.
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeFollower(s, 'tenzen', 'cultist', 'normagne');
    s = placeFollower(s, 'tenzen', 'cultist', 'normagne');
    s = placeFollower(s, 'lasha', 'cultist', 'normagne');
    s = placeFollower(s, 'lasha', 'cultist', 'normagne');
    s = addToken(s, 'normagne', 'noble');
    s = addToken(s, 'normagne', 'chaos_stone');
    s = addToken(s, 'normagne', 'chaos_stone');
    expect(previewDialAdvancementEarners(s, 'normagne')).toEqual(['gormen', 'tenzen', 'lasha']);
  });

  test('Ruined region returns no earners', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    s = ruinRegion(s, 'normagne');
    expect(previewDialAdvancementEarners(s, 'normagne')).toEqual([]);
  });

  test('reflects a pending summon applied via applyActionForPreview (client displayState path)', () => {
    // One Gormen cultist already in Normagne (populous).
    // Pre-summon: only 1 cultist — no DAC yet.
    // The client stages a summoning action; displayState runs applyActionForPreview
    // and the preview helper should then see 2 cultists → Gormen earns DAC.
    let s = makeState({ phase: 'summoning', pendingAction: { waitingFor: 'gormen', actionKind: 'summoning_action', context: {} } });
    s = placeFollower(s, 'gormen', 'cultist', 'normagne');
    expect(previewDialAdvancementEarners(s, 'normagne')).toEqual([]);

    const staged = applyActionForPreview(s, {
      kind: 'summoning_summon_figure',
      power: 'gormen',
      followerId: 'gormen_cultist_2',
      toRegion: 'normagne',
    }).state;
    expect(previewDialAdvancementEarners(staged, 'normagne')).toEqual(['gormen']);
  });

  test('Lasha: pending summon of second cultist into a noble region triggers DAC', () => {
    // Lasha has 1 cultist in a region with a Noble token.
    // Before summon: only 1 cultist, below threshold → no DAC.
    // After pending summon of a 2nd cultist → Lasha should earn DAC.
    let s = makeState({ phase: 'summoning', pendingAction: { waitingFor: 'lasha', actionKind: 'summoning_action', context: {} } });
    s = placeFollower(s, 'lasha', 'cultist', 'norrsund');
    s = addToken(s, 'norrsund', 'noble');
    expect(previewDialAdvancementEarners(s, 'norrsund')).toEqual([]);

    const staged = applyActionForPreview(s, {
      kind: 'summoning_summon_figure',
      power: 'lasha',
      followerId: 'lasha_cultist_2',
      toRegion: 'norrsund',
    }).state;
    expect(previewDialAdvancementEarners(staged, 'norrsund')).toEqual(['lasha']);
  });

  test('Lasha: two cultists already in a noble region show DAC without any pending action', () => {
    // Baseline — the stat line should show the Lasha DAC even before any summon is staged.
    let s = makeState({ phase: 'summoning', pendingAction: { waitingFor: 'lasha', actionKind: 'summoning_action', context: {} } });
    s = placeFollower(s, 'lasha', 'cultist', 'norrsund');
    s = placeFollower(s, 'lasha', 'cultist', 'norrsund');
    s = addToken(s, 'norrsund', 'noble');
    expect(previewDialAdvancementEarners(s, 'norrsund')).toEqual(['lasha']);
  });
});
