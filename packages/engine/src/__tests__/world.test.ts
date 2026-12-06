/**
 * World phase tests — resolveWorldPhase (immediate card effects) and
 * applyWorldChoice (interactive choice resolution).
 */
import type { GameState } from '../types.js';
import { resolveWorldPhase, applyWorldChoice } from '../phases/world.js';
import { autoAdvance } from '../reducers.js';
import {
  makeState, placeFollower, addToken, addCorruption, setThreat, ruinRegion,
} from './helpers.js';

// ─── resolveWorldPhase: empty deck ───────────────────────────────────────────

describe('resolveWorldPhase: empty deck', () => {
  test('advances to draw phase when world deck is empty', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: [] });
    const { state } = resolveWorldPhase(s);
    expect(state.phase).toBe('draw');
  });
});

// ─── Auto-resolving cards (no choice required) ────────────────────────────────

describe('dark_elf_corsairs', () => {
  test('places Event tokens on Almerida, Normagne, and Norrsund', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['dark_elf_corsairs'] });
    const { state } = resolveWorldPhase(s);
    expect(state.regions.almerida!.tokens).toContain('event');
    expect(state.regions.normagne!.tokens).toContain('event');
    expect(state.regions.norrsund!.tokens).toContain('event');
    expect(state.phase).toBe('draw');
  });

  test('places card on world track (end_of_battle timing)', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['dark_elf_corsairs'] });
    const { state } = resolveWorldPhase(s);
    expect(state.worldTrack.slot1).toBe('dark_elf_corsairs');
  });
});

describe('peasant_uprising', () => {
  test('places Peasant on all regions except The Barrens', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['peasant_uprising'] });
    const { state } = resolveWorldPhase(s);
    for (const r of ['norrsund', 'talvimaa', 'volensk', 'mittelreich', 'normagne',
      'almerida', 'toscavar', 'pelascos'] as const) {
      expect(state.regions[r]!.tokens).toContain('peasant');
    }
    expect(state.regions.the_barrens!.tokens).not.toContain('peasant');
  });
});

describe('orcs_invade', () => {
  test('places Event on The Barrens, Mittelreich, and Toscavar', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['orcs_invade'] });
    const { state } = resolveWorldPhase(s);
    expect(state.regions.the_barrens!.tokens).toContain('event');
    expect(state.regions.mittelreich!.tokens).toContain('event');
    expect(state.regions.toscavar!.tokens).toContain('event');
    expect(state.worldTrack.slot1).toBe('orcs_invade');
  });
});

describe('witch_hunters', () => {
  test('places Hero on Normagne, Mittelreich, and Almerida', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['witch_hunters'] });
    const { state } = resolveWorldPhase(s);
    expect(state.regions.normagne!.tokens).toContain('hero');
    expect(state.regions.mittelreich!.tokens).toContain('hero');
    expect(state.regions.almerida!.tokens).toContain('hero');
  });
});

describe('norse_reavers', () => {
  test('places Event tokens on Normagne, Mittelreich, Toscavar and Peasant on every region', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['norse_reavers'] });
    const { state } = resolveWorldPhase(s);
    expect(state.regions.normagne!.tokens).toContain('event');
    expect(state.regions.mittelreich!.tokens).toContain('event');
    expect(state.regions.toscavar!.tokens).toContain('event');
    // Every region should have a peasant
    for (const r of Object.keys(state.regions) as Array<keyof typeof state.regions>) {
      expect(state.regions[r]!.tokens).toContain('peasant');
    }
  });
});

describe('ratmen_scavengers', () => {
  test('places Ratmen on The Barrens and Pelascos', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['ratmen_scavengers'] });
    const { state } = resolveWorldPhase(s);
    expect(state.regions.the_barrens!.tokens).toContain('ratmen');
    expect(state.regions.pelascos!.tokens).toContain('ratmen');
  });
});

describe('plunged_into_chaos', () => {
  test('scores 1 VP per claimed Peasant, +3 for most', () => {
    let s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['plunged_into_chaos'] });
    s = {
      ...s, powers: {
        ...s.powers,
        xarm: { ...s.powers.xarm!, claimedPeasants: 3 },
        gormen: { ...s.powers.gormen!, claimedPeasants: 1 },
      },
    };
    const { state } = resolveWorldPhase(s);
    expect(state.powers.xarm!.victoryPoints).toBe(6);  // 3 + 3 bonus
    expect(state.powers.gormen!.victoryPoints).toBe(1); // 1, no bonus
    expect(state.powers.tenzen!.victoryPoints).toBe(0); // 0 claimed
  });

  test('is a discard-timing card — not placed on track', () => {
    let s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['plunged_into_chaos'] });
    s = { ...s, powers: { ...s.powers, xarm: { ...s.powers.xarm!, claimedPeasants: 1 } } };
    const { state } = resolveWorldPhase(s);
    expect(state.worldTrack.slot1).toBeNull();
  });
});

describe('the_kaisers_decree', () => {
  test('logs message and stays in world phase so autoAdvance immediately draws the next world card', () => {
    const s = makeState({
      phase: 'world', pendingAction: null,
      worldDeck: ['the_kaisers_decree', 'peasant_uprising'],
    });
    const { state, log } = resolveWorldPhase(s);
    expect(log.entries.some(l => l.includes("The Kaiser's Decree"))).toBe(true);
    expect(state.phase).toBe('world');
    expect(state.worldDeck).toContain('peasant_uprising');
    // Re-running resolveWorldPhase draws the 2nd card immediately
    const second = resolveWorldPhase(state);
    expect(second.state.phase).toBe('draw');
    expect(second.state.worldTrack.slot1).toBe('peasant_uprising');
  });
});

// ─── Choice-requiring cards (set pendingAction) ───────────────────────────────

describe('normagne_knights', () => {
  test('places Hero on Normagne immediately and requires choice for second region', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['normagne_knights'] });
    const { state } = resolveWorldPhase(s);
    expect(state.regions.normagne!.tokens).toContain('hero');
    expect(state.pendingAction?.actionKind).toBe('world_choice');
    expect((state.pendingAction?.context as any).cardId).toBe('normagne_knights');
  });
});

describe('electors_sue_for_peace', () => {
  test('places Event on Mittelreich immediately and requires choice for second region', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['electors_sue_for_peace'] });
    const { state } = resolveWorldPhase(s);
    expect(state.regions.mittelreich!.tokens).toContain('event');
    expect(state.pendingAction?.actionKind).toBe('world_choice');
  });
});

describe('dwarf_trollslayers', () => {
  test('requires a choice (pair selection)', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['dwarf_trollslayers'] });
    const { state } = resolveWorldPhase(s);
    expect(state.pendingAction?.actionKind).toBe('world_choice');
  });
});

describe('high_mage_aids_mittelreich', () => {
  test('requires a choice (which region gets Event token)', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['high_mage_aids_mittelreich'] });
    const { state } = resolveWorldPhase(s);
    expect(state.pendingAction?.actionKind).toBe('world_choice');
  });
});

describe('the_rat_gods_due', () => {
  test('requires a choice (pair of Ratmen regions)', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['the_rat_gods_due'] });
    const { state } = resolveWorldPhase(s);
    expect(state.pendingAction?.actionKind).toBe('world_choice');
  });
});

describe('meteor_showers', () => {
  test('requires a choice (3 regions for Chaos Stone)', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['meteor_showers'] });
    const { state } = resolveWorldPhase(s);
    expect(state.pendingAction?.actionKind).toBe('world_choice');
  });
});

describe('chaos_stone_discovery', () => {
  test('requires a choice (region for 2 Chaos Stones)', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['chaos_stone_discovery'] });
    const { state } = resolveWorldPhase(s);
    expect(state.pendingAction?.actionKind).toBe('world_choice');
  });
});

describe('road_wardens', () => {
  test('requires a choice (3 Populous Hero regions)', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['road_wardens'] });
    const { state } = resolveWorldPhase(s);
    expect(state.pendingAction?.actionKind).toBe('world_choice');
  });
});

describe('up_from_the_undercity', () => {
  test('requires choice when Chaos Stone is present', () => {
    let s = addToken(makeState({ phase: 'world', pendingAction: null, worldDeck: ['up_from_the_undercity'] }),
      'norrsund', 'chaos_stone');
    const { state } = resolveWorldPhase(s);
    expect(state.pendingAction?.actionKind).toBe('world_choice');
  });

  test('no effect when no Chaos Stones on board', () => {
    const s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['up_from_the_undercity'] });
    const { state, log } = resolveWorldPhase(s);
    expect(log.entries.some(l => l.includes('no Chaos Stone'))).toBe(true);
    expect(state.phase).toBe('draw');
  });
});

// ─── World track placement ────────────────────────────────────────────────────

describe('world track', () => {
  test('persistent card is placed in slot1, shifting existing slot1 to slot2', () => {
    let s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['dark_elf_corsairs'] });
    s = { ...s, worldTrack: { slot1: 'peasant_uprising', slot2: null, discardCard: null } };
    const { state } = resolveWorldPhase(s);
    expect(state.worldTrack.slot1).toBe('dark_elf_corsairs');
    expect(state.worldTrack.slot2).toBe('peasant_uprising');
  });

  test('comet card on incoming draw clears existing comet card from track', () => {
    // armistice has hasCometIcon = true; put an existing comet card (war_zone) on track
    let s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['dark_elf_corsairs'] });
    s = { ...s, worldTrack: { slot1: 'electors_sue_for_peace', slot2: null, discardCard: null } }; // war_zone has hasCometIcon = true
    const { state, log } = resolveWorldPhase(s);
    expect(log.entries.some(l => l.includes('comet'))).toBe(true);
    expect(state.worldTrack.slot1).toBe('dark_elf_corsairs');
    expect(state.worldTrack.slot2).toBeNull();
  });

  test('comet card on incoming draw clears Event tokens placed by prior comet cards', () => {
    // Simulate prior comet card having placed Event tokens on the map.
    let s = makeState({ phase: 'world', pendingAction: null, worldDeck: ['orcs_invade'] });
    s = { ...s, worldTrack: { slot1: 'dark_elf_corsairs', slot2: null, discardCard: null } };
    s = addToken(s, 'almerida', 'event');
    s = addToken(s, 'normagne', 'event');
    s = addToken(s, 'norrsund', 'event');
    const { state } = resolveWorldPhase(s);
    // Prior comet's events are gone
    expect(state.regions.almerida!.tokens).not.toContain('event');
    expect(state.regions.norrsund!.tokens).not.toContain('event');
    // New comet's events are present
    expect(state.regions.the_barrens!.tokens).toContain('event');
    expect(state.regions.mittelreich!.tokens).toContain('event');
    expect(state.regions.toscavar!.tokens).toContain('event');
    // Normagne was cleared by the comet replacement but isn't a target of Orcs Invade
    expect(state.regions.normagne!.tokens).not.toContain('event');
  });
});

// ─── applyWorldChoice ─────────────────────────────────────────────────────────

describe('applyWorldChoice: meteor_showers', () => {
  test('places Chaos Stone in all 3 chosen regions', () => {
    const s = makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId: 'meteor_showers' } } });
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'meteor_showers',
      choices: { regions: ['norrsund', 'almerida', 'volensk'] },
    });
    expect(state.regions.norrsund!.tokens).toContain('chaos_stone');
    expect(state.regions.almerida!.tokens).toContain('chaos_stone');
    expect(state.regions.volensk!.tokens).toContain('chaos_stone');
  });
});

describe('applyWorldChoice: the_crusade_is_come', () => {
  test('places Peasant, Hero, and Noble in chosen regions', () => {
    const s = makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId: 'the_crusade_is_come' } } });
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'the_crusade_is_come',
      choices: {
        peasantRegions: ['norrsund', 'talvimaa'],
        heroRegions: ['volensk', 'mittelreich'],
        nobleRegions: ['toscavar', 'pelascos'],
      },
    });
    expect(state.regions.norrsund!.tokens).toContain('peasant');
    expect(state.regions.volensk!.tokens).toContain('hero');
    expect(state.regions.toscavar!.tokens).toContain('noble');
  });
});

describe('applyWorldChoice: normagne_knights', () => {
  test('places Hero in chosen second region', () => {
    const s = makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId: 'normagne_knights' } } });
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'normagne_knights',
      choices: { regionId: 'almerida' },
    });
    expect(state.regions.almerida!.tokens).toContain('hero');
    expect(state.phase).toBe('draw');
  });
});

describe('applyWorldChoice: dwarf_trollslayers', () => {
  test('pair ab places Heroes on Norrsund and Volensk', () => {
    const s = makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId: 'dwarf_trollslayers' } } });
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'dwarf_trollslayers',
      choices: { pair: 'ab' },
    });
    expect(state.regions.norrsund!.tokens).toContain('hero');
    expect(state.regions.volensk!.tokens).toContain('hero');
  });

  test('pair cd places Heroes on Talvimaa and Mittelreich', () => {
    const s = makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId: 'dwarf_trollslayers' } } });
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'dwarf_trollslayers',
      choices: { pair: 'cd' },
    });
    expect(state.regions.talvimaa!.tokens).toContain('hero');
    expect(state.regions.mittelreich!.tokens).toContain('hero');
  });
});

describe('applyWorldChoice: electors_sue_for_peace', () => {
  test('places Event in chosen second region', () => {
    const s = makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId: 'electors_sue_for_peace' } } });
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'electors_sue_for_peace',
      choices: { regionId: 'talvimaa' },
    });
    expect(state.regions.talvimaa!.tokens).toContain('event');
  });
});

describe("applyWorldChoice: the_rat_gods_due", () => {
  test("pair ab places Ratmen on Normagne and Mittelreich", () => {
    const s = makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId: 'the_rat_gods_due' } } });
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'the_rat_gods_due',
      choices: { pair: 'ab' },
    });
    expect(state.regions.normagne!.tokens).toContain('ratmen');
    expect(state.regions.mittelreich!.tokens).toContain('ratmen');
  });

  test("pair cd places Ratmen on Almerida and Toscavar", () => {
    const s = makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId: 'the_rat_gods_due' } } });
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'the_rat_gods_due',
      choices: { pair: 'cd' },
    });
    expect(state.regions.almerida!.tokens).toContain('ratmen');
    expect(state.regions.toscavar!.tokens).toContain('ratmen');
  });
});

describe('applyWorldChoice: the_grail_is_found', () => {
  test('places Event in chosen adjacent region', () => {
    const s = makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId: 'the_grail_is_found' } } });
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'the_grail_is_found',
      choices: { regionId: 'mittelreich' },
    });
    expect(state.regions.mittelreich!.tokens).toContain('event');
  });
});

describe('applyWorldChoice: chaos_stone_discovery', () => {
  test('places 2 Chaos Stones in chosen region', () => {
    const s = makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId: 'chaos_stone_discovery' } } });
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'chaos_stone_discovery',
      choices: { regionId: 'norrsund' },
    });
    const stoneCount = state.regions.norrsund!.tokens.filter(t => t === 'chaos_stone').length;
    expect(stoneCount).toBe(2);
  });
});

describe('applyWorldChoice: road_wardens', () => {
  test('places Hero in each of the 3 chosen Populous regions', () => {
    const s = makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId: 'road_wardens' } } });
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'road_wardens',
      choices: { regions: ['volensk', 'mittelreich', 'normagne'] },
    });
    expect(state.regions.volensk!.tokens).toContain('hero');
    expect(state.regions.mittelreich!.tokens).toContain('hero');
    expect(state.regions.normagne!.tokens).toContain('hero');
  });
});

describe('applyWorldChoice: up_from_the_undercity', () => {
  test('places Ratmen in chosen region', () => {
    // up_from_the_undercity requires the target region (or one adjacent) to hold a
    // chaos stone — without it, getWorldChoiceRegions returns [] and the
    // engine would have auto-skipped instead of pausing for choice.
    let s = makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId: 'up_from_the_undercity' } } });
    s = addToken(s, 'norrsund', 'chaos_stone');
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'up_from_the_undercity',
      choices: { regionId: 'norrsund' },
    });
    expect(state.regions.norrsund!.tokens).toContain('ratmen');
  });
});

describe('applyWorldChoice: high_mage_aids_mittelreich', () => {
  test('places Event in chosen region', () => {
    const s = makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId: 'high_mage_aids_mittelreich' } } });
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'high_mage_aids_mittelreich',
      choices: { regionId: 'toscavar' },
    });
    expect(state.regions.toscavar!.tokens).toContain('event');
  });
});

// ─── World choice validation ─────────────────────────────────────────────────
// Per-card semantics enforcement. A submitted action must satisfy the card's
// required count / shape; the engine refuses partial input rather than
// silently doing as much as possible (which would let a buggy or malicious
// client place 1 chaos stone instead of 3 for meteor_showers).

describe('applyWorldChoice: validation', () => {
  function pendingFor(cardId: string): GameState {
    return makeState({ pendingAction: { waitingFor: 'xarm', actionKind: 'world_choice', context: { cardId } } });
  }

  test('meteor_showers rejects fewer than 3 regions', () => {
    const s = pendingFor('meteor_showers');
    expect(() => applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'meteor_showers',
      choices: { regions: ['norrsund', 'talvimaa'] },
    })).toThrow(/exactly 3/);
  });

  test('meteor_showers rejects more than 3 regions', () => {
    const s = pendingFor('meteor_showers');
    expect(() => applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'meteor_showers',
      choices: { regions: ['norrsund', 'talvimaa', 'volensk', 'mittelreich'] },
    })).toThrow(/exactly 3/);
  });

  test('meteor_showers rejects duplicate regions', () => {
    const s = pendingFor('meteor_showers');
    expect(() => applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'meteor_showers',
      choices: { regions: ['norrsund', 'norrsund', 'volensk'] },
    })).toThrow(/distinct/);
  });

  test('meteor_showers rejects ruined region', () => {
    let s = pendingFor('meteor_showers');
    s = ruinRegion(s, 'norrsund');
    expect(() => applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'meteor_showers',
      choices: { regions: ['norrsund', 'talvimaa', 'volensk'] },
    })).toThrow(/invalid region "norrsund"/);
  });

  test('meteor_showers accepts exactly 3 distinct non-ruined regions', () => {
    const s = pendingFor('meteor_showers');
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'meteor_showers',
      choices: { regions: ['norrsund', 'talvimaa', 'volensk'] },
    });
    expect(state.regions.norrsund!.tokens).toContain('chaos_stone');
    expect(state.regions.talvimaa!.tokens).toContain('chaos_stone');
    expect(state.regions.volensk!.tokens).toContain('chaos_stone');
  });

  test('road_wardens rejects fewer than 3 regions', () => {
    const s = pendingFor('road_wardens');
    expect(() => applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'road_wardens',
      choices: { regions: ['mittelreich'] },
    })).toThrow(/exactly 3/);
  });

  test('road_wardens rejects non-populous region', () => {
    const s = pendingFor('road_wardens');
    // norrsund is non-populous → not in allowed
    expect(() => applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'road_wardens',
      choices: { regions: ['norrsund', 'mittelreich', 'almerida'] },
    })).toThrow(/invalid region "norrsund"/);
  });

  test('road_wardens accepts 3 distinct populous regions', () => {
    const s = pendingFor('road_wardens');
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'road_wardens',
      choices: { regions: ['mittelreich', 'volensk', 'almerida'] },
    });
    expect(state.regions.mittelreich!.tokens).toContain('hero');
    expect(state.regions.volensk!.tokens).toContain('hero');
    expect(state.regions.almerida!.tokens).toContain('hero');
  });

  test('the_crusade_is_come rejects when a group is short', () => {
    const s = pendingFor('the_crusade_is_come');
    expect(() => applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'the_crusade_is_come',
      choices: {
        peasantRegions: ['norrsund'],          // need 2
        heroRegions:    ['volensk', 'mittelreich'],
        nobleRegions:   ['toscavar', 'pelascos'],
      },
    })).toThrow(/peasantRegions.*exactly 2/);
  });

  test('the_crusade_is_come rejects overlap across groups', () => {
    const s = pendingFor('the_crusade_is_come');
    expect(() => applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'the_crusade_is_come',
      choices: {
        peasantRegions: ['norrsund', 'talvimaa'],
        heroRegions:    ['norrsund', 'mittelreich'], // norrsund repeated
        nobleRegions:   ['toscavar', 'pelascos'],
      },
    })).toThrow(/all be distinct/);
  });

  test('the_crusade_is_come accepts 2+2+2 distinct regions', () => {
    const s = pendingFor('the_crusade_is_come');
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'the_crusade_is_come',
      choices: {
        peasantRegions: ['norrsund', 'talvimaa'],
        heroRegions:    ['volensk', 'mittelreich'],
        nobleRegions:   ['toscavar', 'pelascos'],
      },
    });
    expect(state.regions.norrsund!.tokens).toContain('peasant');
    expect(state.regions.volensk!.tokens).toContain('hero');
    expect(state.regions.toscavar!.tokens).toContain('noble');
  });

  test('the_crusade_is_come accepts a short final bucket when fewer than 6 regions remain (regression)', () => {
    // Ruin 4 regions so only 5 non-ruined remain. legalActions splits 2+2+1;
    // validator must accept that rather than demanding nobleRegions=2.
    let s = pendingFor('the_crusade_is_come');
    s = ruinRegion(s, 'mittelreich');
    s = ruinRegion(s, 'normagne');
    s = ruinRegion(s, 'almerida');
    s = ruinRegion(s, 'the_barrens');
    const { state } = applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'the_crusade_is_come',
      choices: {
        peasantRegions: ['norrsund', 'talvimaa'],
        heroRegions:    ['volensk', 'toscavar'],
        nobleRegions:   ['pelascos'],
      },
    });
    expect(state.regions.norrsund!.tokens).toContain('peasant');
    expect(state.regions.volensk!.tokens).toContain('hero');
    expect(state.regions.pelascos!.tokens).toContain('noble');
  });

  test('dwarf_trollslayers rejects bad pair', () => {
    const s = pendingFor('dwarf_trollslayers');
    expect(() => applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'dwarf_trollslayers',
      choices: { pair: 'xx' },
    })).toThrow(/"pair"/);
  });

  test('high_mage_aids_mittelreich rejects ruined region', () => {
    let s = pendingFor('high_mage_aids_mittelreich');
    s = ruinRegion(s, 'mittelreich');
    expect(() => applyWorldChoice(s, {
      kind: 'world_choice', power: 'xarm', cardId: 'high_mage_aids_mittelreich',
      choices: { regionId: 'mittelreich' },
    })).toThrow(/regionId.*must be one of/);
  });
});
