// Pre-rename world card ids (Dec 2026: cards renamed to the original game's
// titles). Games persisted before the rename still carry the old ids in their
// state (worldDeck, worldTrack, pendingAction context) and event log
// (world_card_effect subtypes). Run anything read back from storage through
// `migrateLegacyIds` so it resolves against the current WORLD_CARDS table.
export const LEGACY_WORLD_CARD_IDS: Record<string, string> = {
  normagne_heir: 'normagne_knights',
  normagne_heir_discard: 'normagne_knights_discard',
  eastern_armistice: 'dark_elf_corsairs',
  northern_heir: 'dwarf_trollslayers',
  mittelreich_diplomacy: 'electors_sue_for_peace',
  accelerating_doom: 'the_kaisers_decree',
  the_chokepoint: 'orcs_invade',
  chaos_storm: 'meteor_showers',
  central_overpopulation: 'norse_reavers',
  raise_the_militia: 'peasant_uprising',
  peasant_harvest: 'plunged_into_chaos',
  diplomatic_envoy: 'road_wardens',
  chaos_countermeasures: 'ratmen_scavengers',
  great_exorcism: 'high_mage_aids_mittelreich',
  great_exorcism_figures: 'high_mage_aids_mittelreich_figures',
  great_exorcism_events: 'high_mage_aids_mittelreich_events',
  grand_muster: 'the_crusade_is_come',
  ratmens_price: 'the_rat_gods_due',
  cleansing_wave: 'the_grail_is_found',
  forward_scouts: 'up_from_the_undercity',
  forward_scouts_empty: 'up_from_the_undercity_empty',
  the_exchange: 'chaos_stone_discovery',
  noble_scrutiny: 'witch_hunters',
};

const LEGACY_RE = new RegExp(`"(${Object.keys(LEGACY_WORLD_CARD_IDS).join('|')})"`, 'g');

/** Rewrite legacy world-card ids anywhere in a JSON-serialisable value. Returns the input untouched when none are present. */
export function migrateLegacyIds<T>(value: T): T {
  const json = JSON.stringify(value);
  if (json === undefined) return value;
  LEGACY_RE.lastIndex = 0;
  if (!LEGACY_RE.test(json)) return value;
  return JSON.parse(json.replace(LEGACY_RE, (_, id: string) => `"${LEGACY_WORLD_CARD_IDS[id]}"`)) as T;
}
