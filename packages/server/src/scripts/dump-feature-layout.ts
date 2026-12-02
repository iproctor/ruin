import { CHAOS_CARDS, UPGRADES } from '@ruin/engine';
import {
  POWERS, FEATURE_DIM, HAND_BLOCK_OFFSET,
} from '@ruin/ai';
// Re-declare what isn't re-exported. These match features.ts.
const REGION_ORDER = [
  'norrsund','talvimaa','volensk','mittelreich','normagne',
  'almerida','toscavar','pelascos','the_barrens',
];
const TOKEN_TYPES = ['peasant','noble','event','hero','ratmen','chaos_stone'];
const PERSISTENT_EFFECT_IDS = [
  'gormen_deaths_perfume',
  'gormen_pestilent_aura',
  'lasha_ecstasy',
  'lasha_hollow_pact',
  'tenzen_changer_of_fate',
  'tenzen_persistence_matrix',
  'tenzen_stasis_web',
  'xarm_bloody_rebirth',
  'xarm_carnage_trap',
  'xarm_ritual_death',
  'xarm_the_red_throne',
  'xarm_war_cry',
];

const CHAOS_CARD_IDS = CHAOS_CARDS.map(c => c.id).sort();
const UPGRADE_IDS = UPGRADES.map(u => u.id).sort();
// World card IDs aren't directly exported; reconstruct from features.ts logic
// is hard. Instead infer count from FEATURE_DIM math.

// Component sizes from features.ts:
const GLOBAL_DIMS = 4;
const PER_POWER_BASIC = 20;
const PER_POWER = PER_POWER_BASIC + UPGRADE_IDS.length;
const REGION_BASIC = 5;
const PER_REGION_PER_POWER = 5;
const CARD_SLOT_DIMS = 2 * (1 + POWERS.length);
const TOKEN_DIMS = TOKEN_TYPES.length;
const MAGIC_SYMBOL_DIMS = 1;
const PERSISTENT_EFFECT_DIMS = PERSISTENT_EFFECT_IDS.length;
const PER_REGION =
  REGION_BASIC + POWERS.length * PER_REGION_PER_POWER + CARD_SLOT_DIMS +
  TOKEN_DIMS + MAGIC_SYMBOL_DIMS + PERSISTENT_EFFECT_DIMS;
const VIEWPOINT_HAND_DIMS = CHAOS_CARD_IDS.length;
const PROTECTED_PER_CLASS_DIMS = 3 * REGION_ORDER.length;
const PROTECTED_LASHA_DIMS = REGION_ORDER.length;
const POTENTIAL_CORRUPTION_DIMS = POWERS.length * REGION_ORDER.length;
const EXPECTED_RUIN_DIMS = REGION_ORDER.length;
const DOMINATION_LEADER_DIMS = (POWERS.length + 1) * REGION_ORDER.length;
const SUMMONING_TURNS_DIMS = POWERS.length;
const DOUBLE_TICK_DIMS = POWERS.length;
const EXPECTED_DAC_DIMS = POWERS.length;
const EXPECTED_DOUBLE_TICK_DIMS = POWERS.length;
const ACTING_POWER_DIMS = POWERS.length;

// Compute WORLD_TRACK_DIMS from FEATURE_DIM
const head =
  GLOBAL_DIMS +
  POWERS.length * PER_POWER +
  REGION_ORDER.length * PER_REGION;
const tail =
  VIEWPOINT_HAND_DIMS + PROTECTED_PER_CLASS_DIMS + PROTECTED_LASHA_DIMS +
  POTENTIAL_CORRUPTION_DIMS + EXPECTED_RUIN_DIMS + DOMINATION_LEADER_DIMS +
  SUMMONING_TURNS_DIMS + DOUBLE_TICK_DIMS +
  EXPECTED_DAC_DIMS + EXPECTED_DOUBLE_TICK_DIMS + ACTING_POWER_DIMS;
const WORLD_TRACK_DIMS = FEATURE_DIM - head - tail;
const WORLD_CARDS = WORLD_TRACK_DIMS / 2;

// Build per-dim labels
type Range = { start: number; end: number; group: string; details?: string };
const ranges: Range[] = [];
let i = 0;

ranges.push({ start: i, end: i+1, group: 'global', details: 'round/10' }); i++;
ranges.push({ start: i, end: i+1, group: 'global', details: 'ruination_cards_used/5' }); i++;
ranges.push({ start: i, end: i+1, group: 'global', details: 'world_slot1_filled' }); i++;
ranges.push({ start: i, end: i+1, group: 'global', details: 'world_slot2_filled' }); i++;

for (const p of POWERS) {
  const start = i;
  const fields = [
    'vp', 'dialPos', 'optimisticDac', 'ppFrac', 'basePP',
    'hand', 'deck', 'discard', 'figuresOnBoard', 'figuresReserve',
    'cultistCount', 'warriorCount', 'incarnationCount', 'passedSummoning',
    'canAffordCultist', 'canAffordWarrior', 'canAffordIncarnation',
    'pp_threshold_1', 'pp_threshold_2', 'pp_threshold_3',
  ];
  for (const f of fields) { ranges.push({ start: i, end: i+1, group: `${p}_basic`, details: f }); i++; }
  for (const u of UPGRADE_IDS) { ranges.push({ start: i, end: i+1, group: `${p}_upgrade`, details: u }); i++; }
}

for (const r of REGION_ORDER) {
  const baseFields = ['resistance', 'conquestValue', 'populous', 'ruined', 'ruinationCardIndex'];
  for (const f of baseFields) { ranges.push({ start: i, end: i+1, group: `region_${r}_basic`, details: f }); i++; }
  for (const p of POWERS) {
    for (const f of ['corruption', 'totalFigures', 'cultistCount', 'warriorCount', 'incarnationCount']) {
      ranges.push({ start: i, end: i+1, group: `region_${r}_${p}`, details: f }); i++;
    }
  }
  // Intra-region order MUST match features.ts exactly:
  // magic_symbol_count -> PERSISTENT_EFFECT_IDS -> card slots -> tokens
  ranges.push({ start: i, end: i+1, group: `region_${r}_magic`, details: 'magic_symbol_count' }); i++;
  for (const e of PERSISTENT_EFFECT_IDS) { ranges.push({ start: i, end: i+1, group: `region_${r}_persistent`, details: e }); i++; }
  for (let s = 0; s < 2; s++) {
    ranges.push({ start: i, end: i+1, group: `region_${r}_slot${s}`, details: 'filled' }); i++;
    for (const p of POWERS) {
      ranges.push({ start: i, end: i+1, group: `region_${r}_slot${s}`, details: `playedBy_${p}` }); i++;
    }
  }
  for (const t of TOKEN_TYPES) { ranges.push({ start: i, end: i+1, group: `region_${r}_tokens`, details: t }); i++; }
}

// World track: 2 slots × WORLD_CARDS one-hots
for (let s = 0; s < 2; s++) {
  for (let w = 0; w < WORLD_CARDS; w++) {
    ranges.push({ start: i, end: i+1, group: `world_slot${s}`, details: `card_${w}` }); i++;
  }
}

// Hand block (viewpoint-dependent)
for (const c of CHAOS_CARD_IDS) {
  ranges.push({ start: i, end: i+1, group: 'hand', details: c }); i++;
}

// Protected per class (9 regions × 3 classes — region-major, matches features.ts!)
for (const r of REGION_ORDER) {
  for (const cls of ['cultist','warrior','incarnation']) {
    ranges.push({ start: i, end: i+1, group: 'protected', details: `${r}_${cls}` }); i++;
  }
}
// Protected lasha (9)
for (const r of REGION_ORDER) {
  ranges.push({ start: i, end: i+1, group: 'protected_lasha', details: r }); i++;
}
// Potential corruption (4 powers × 9 regions — power-major, matches features.ts!)
for (const p of POWERS) {
  for (const r of REGION_ORDER) {
    ranges.push({ start: i, end: i+1, group: 'potential_corruption', details: `${p}_${r}` }); i++;
  }
}
// Expected ruin (9)
for (const r of REGION_ORDER) {
  ranges.push({ start: i, end: i+1, group: 'expected_ruin', details: r }); i++;
}
// Domination leader: 9 regions × 5 (powers + tied — region-major, matches features.ts!)
for (const r of REGION_ORDER) {
  for (const p of [...POWERS, 'tied']) {
    ranges.push({ start: i, end: i+1, group: 'domination_leader', details: `${r}_${p}` }); i++;
  }
}
// Summoning turns (4)
for (const p of POWERS) {
  ranges.push({ start: i, end: i+1, group: 'summoning_turns', details: p }); i++;
}
// Double-tick leader one-hot (4)
for (const p of POWERS) {
  ranges.push({ start: i, end: i+1, group: 'double_tick_leader', details: p }); i++;
}
// Expected DAC per power (4)
for (const p of POWERS) {
  ranges.push({ start: i, end: i+1, group: 'expected_dac', details: p }); i++;
}
// Expected double-tick leader one-hot (4)
for (const p of POWERS) {
  ranges.push({ start: i, end: i+1, group: 'expected_double_tick_leader', details: p }); i++;
}
// Acting power one-hot (4)
for (const p of POWERS) {
  ranges.push({ start: i, end: i+1, group: 'acting_power', details: p }); i++;
}

console.log(`FEATURE_DIM=${FEATURE_DIM}, computed=${i}, WORLD_CARDS=${WORLD_CARDS}`);
if (i !== FEATURE_DIM) console.error(`MISMATCH: ${i} != ${FEATURE_DIM}`);

const labels = ranges.map(r => `${r.group}.${r.details}`);
console.log(JSON.stringify(labels));
