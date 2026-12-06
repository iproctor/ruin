import { migrateLegacyIds, LEGACY_WORLD_CARD_IDS } from '../legacyIds.js';
import { WORLD_CARD_BY_ID } from '../constants.js';

describe('migrateLegacyIds', () => {
  test('every legacy card id maps to a current world card (or a known event subtype)', () => {
    for (const [oldId, newId] of Object.entries(LEGACY_WORLD_CARD_IDS)) {
      if (/_(discard|figures|events|empty)$/.test(oldId)) continue;
      expect(WORLD_CARD_BY_ID[newId]?.id).toBe(newId);
    }
  });

  test('rewrites ids in deck, track, pending context and event subtypes', () => {
    const saved = {
      worldDeck: ['the_chokepoint', 'chaos_storm'],
      worldTrack: { slot1: 'ratmens_price', slot2: null },
      pendingAction: { context: { cardId: 'normagne_heir' } },
      events: [{ type: 'world_card_effect', subtype: 'great_exorcism_figures' }],
      note: 'the_chokepoint is untouched inside prose',
    };
    expect(migrateLegacyIds(saved)).toEqual({
      worldDeck: ['orcs_invade', 'meteor_showers'],
      worldTrack: { slot1: 'the_rat_gods_due', slot2: null },
      pendingAction: { context: { cardId: 'normagne_knights' } },
      events: [{ type: 'world_card_effect', subtype: 'high_mage_aids_mittelreich_figures' }],
      note: 'the_chokepoint is untouched inside prose',
    });
  });

  test('returns the same object when nothing needs migrating', () => {
    const s = { worldDeck: ['orcs_invade'] };
    expect(migrateLegacyIds(s)).toBe(s);
  });
});
