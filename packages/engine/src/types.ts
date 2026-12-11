// ─── Core enumerations ────────────────────────────────────────────────────────

export type Power = 'xarm' | 'gormen' | 'tenzen' | 'lasha';

export type Phase =
  | 'lobby'
  | 'world'
  | 'draw'
  | 'summoning'
  | 'battle'
  | 'corruption'
  | 'end'
  | 'completed';

export type RegionId =
  | 'norrsund'
  | 'talvimaa'
  | 'volensk'
  | 'mittelreich'
  | 'normagne'
  | 'almerida'
  | 'toscavar'
  | 'pelascos'
  | 'the_barrens';

export type FollowerClass = 'cultist' | 'warrior' | 'incarnation';
export type TokenType = 'event' | 'hero' | 'noble' | 'peasant' | 'ratmen' | 'chaos_stone';
export type PlayerType = 'human' | 'ai' | 'guest';

export type WinCondition = 'threat_dial' | 'vp' | 'ruination' | 'world_exhausted';

// ─── Follower instances ────────────────────────────────────────────────────────

export interface FollowerInstance {
  id: string;           // e.g. "xarm_cultist_1"
  power: Power;
  class: FollowerClass;
  regionId: RegionId | null;  // null = in reserve
  controlledBy: Power | null; // non-null when Enthrallment/Rapture active
  controlSource?: 'musk' | 'rapture' | null; // distinguishes Narcotic Musk vs Rapture upgrade control
  tipped: boolean;            // killed this battle round, awaiting removal
  protected: boolean;         // Fate's Aegis: cannot be killed in battle this round
  warFrenzyHits: number;      // partial hits from War Frenzy; count toward Xarm's defense threshold only
  placedAt: number;           // actionCount when placed/moved to current region (0 = initial)
}

// ─── Cards ────────────────────────────────────────────────────────────────────

export interface PlayedCard {
  cardId: string;
  playedBy: Power;
  slotIndex: 0 | 1;
  persistNextRound: boolean; // Recursive Pattern
  placedAt: number;          // actionCount when played (0 = initial)
}

// ─── Regions ──────────────────────────────────────────────────────────────────

export interface RegionState {
  regionId: RegionId;
  baseValue: number;          // initial Resistance = Conquest Value
  resistance: number;         // modified by Ratmen, cards, etc.
  conquestValue: number;      // modified by Noble tokens, cards, etc.
  populous: boolean;
  tokens: TokenType[];
  chaosCards: (PlayedCard | null)[];  // length 2; null = empty slot
  ruinationCardIndex: number | null;  // 1-5 if ruined, else null
  corruptionTokens: Record<Power, number>;
  /** Powers that placed at least one corruption token in this region during
   *  the current round (any source: Depraved Infiltration, Plaguefather,
   *  Heartrippers, Death's Perfume, cultists/Ravers, Vile Consumption).
   *  Used to credit ruiners on ruination (per FAQ errata); cleared at round_start. */
  corruptionPlacedThisRound: Power[];
}

// ─── Per-power state ──────────────────────────────────────────────────────────

export interface PowerState {
  power: Power;
  playerType: PlayerType;
  victoryPoints: number;
  powerPoints: number;
  basePowerPoints: number;    // highlighted value on track (increases with upgrades)
  threatValue: number;
  dialPosition: number;       // index into static dial progression array
  dialCounters: number;       // advancement counters accumulated this round
  hand: string[];             // card IDs — hidden from opponents
  deckIds: string[];          // remaining deck (ordered)
  discardIds: string[];
  upgradesInPlay: string[];      // upgrade card IDs currently active
  availableUpgradeIds: string[]; // upgrade cards not yet played
  claimedPeasants: number;       // collected via battle (for Plunged into Chaos)
  passedSummoning: boolean;
  followers: FollowerInstance[]; // all followers (on board + reserve)
  freeRedeployIds: string[];    // follower IDs that used a free redeploy this round (Plaguecarrier upgrade)
  summoningTurnsTaken: number;   // cumulative non-pass summoning actions this game (tempo signal)
  /** Regions where this power has already earned a dial advancement counter
   *  during the current phase. Used to enforce the "one DAC per (region,
   *  phase)" rule for triggers that fire mid-phase (e.g. Plaguefather summons).
   *  Reset whenever the phase changes. */
  dacRegionsThisPhase: RegionId[];
}

// ─── Pending action ───────────────────────────────────────────────────────────

export type ActionKind =
  | 'tenzen_discard'
  | 'summoning_action'         // summon figure, play card, or pass
  | 'world_choice'             // lowest-threat player must choose token placement
  | 'hero_removal'             // forced figure removal from Hero token
  | 'world_card_effect'        // world card persistent effect requiring choice
  | 'upgrade_choice'           // dial instruction: choose an upgrade card
  | 'battle_hit_assignment'    // interactive hit assignment during battle
  | 'corruption_harvest_choice'// Gormen chooses which figures to kill
  | 'card_on_play_choice'      // on-play card effect requiring player choice
  | 'forced_discard'           // player must discard N cards (deferred opponent effect)
  | 'tenzen_apprentice_choice' // Tenzen Apprentices upgrade: carry a chaos stone or leave it
  | 'rapture_choice'           // Lasha Rapture upgrade: pick which enemy to enthrall (2+ targets)
  | 'dial_place_token'         // dial reward: place a noble or chaos stone on any region
  | 'dial_remove_corruption'   // dial reward: remove a corruption token (any power's) from a region
  | 'dial_remove_world_token'  // dial reward: remove a world token from a region
  | 'companion_world_pick'     // solo-companion: human chooses the next World card from their physical deck
  | 'companion_dice_roll';     // solo-companion: human rolls physical dice and reports hits

export interface PendingAction {
  waitingFor: Power;
  actionKind: ActionKind;
  context: Record<string, unknown>;
}

// ─── Solo-mode companion options ──────────────────────────────────────────────
// Flags for playing the digital engine alongside a physical board. Each flag
// is independent and applies only to powers whose playerType is 'human'.
export interface CompanionOptions {
  humanChoosesCard: boolean; // human picks the next World card from their own physical deck
  humanPlaysFree: boolean;   // human's hand is masked in-engine; they freely pick any card to play
  humanRollsDice: boolean;   // engine does not roll dice for human; human reports the hit count
}

// ─── Battle state (transient, during battle phase) ────────────────────────────

export interface BattleRoll {
  power: Power;
  regionId: RegionId;
  dice: number[];
  hits: number;
  assignments: Array<{ followerId: string }>;
}

export type BattleNextStep =
  | { type: 'normal_battle'; powerIndex: number; clearTipped?: boolean }
  | { type: 'undying_fury';  powerIndex: number }
  | { type: 'post_normal' }
  | { type: 'post_undying' }
  | { type: 'war_frenzy_step' }
  | { type: 'post_rapture' }; // resume after a rapture_choice was made

export interface BattleState {
  regionOrder: RegionId[];          // remaining regions to resolve
  currentRegionIndex: number;
  log: string[];
  nextStep: BattleNextStep | null;  // null = not paused for hit choice
  /** Companion mode: hits reported by a human rolling physical dice. When set,
   *  the upcoming roll for this power uses this count instead of rolling. */
  companionDice?: { power: Power; kind: 'normal' | 'war_frenzy' | 'undying_fury'; hits: number } | null;
}

// ─── Dial pending rewards (queued interactive end-phase rewards) ──────────────

export type DialPendingReward =
  | { kind: 'upgrade_choice';        power: Power }
  | { kind: 'place_token';           power: Power; tokenType: 'noble' | 'chaos_stone'; remaining: number; count: number }
  | { kind: 'remove_corruption';     power: Power; remaining: number; count: number }
  | { kind: 'remove_world_tokens';   power: Power; remaining: number; count: number };

// ─── World track ──────────────────────────────────────────────────────────────

export interface WorldTrack {
  slot1: string | null;   // card ID
  slot2: string | null;
  discardCard: string | null;  // discard-timing card drawn this round (never goes on track)
}

// ─── Token supply ─────────────────────────────────────────────────────────────

export type TokenSupply = Record<TokenType, number>;

// ─── Game state ───────────────────────────────────────────────────────────────

export interface GameState {
  gameId: string;
  round: number;
  phase: Phase;
  playerCount: 2 | 3 | 4;
  activePowers: Power[];

  regions: Record<RegionId, RegionState>;
  powers: Record<Power, PowerState>;

  worldDeck: string[];      // remaining card IDs, face-down
  worldTrack: WorldTrack;
  ruinationCardsUsed: number; // 0–5

  tokenSupply: TokenSupply;

  // Turn coordination
  pendingAction: PendingAction | null;
  summoningOrder: Power[];  // active powers in power order
  summoningIndex: number;   // index into summoningOrder for current turn

  // Transient
  battleState: BattleState | null;
  pendingDialRewards: DialPendingReward[] | null; // queue of end-phase dial rewards awaiting player choices

  // Replay / RNG
  rngSeed: number;
  actionCount: number;      // incremented per action, used as RNG offset

  // Structured event history (append-only, never mutated)
  events: GameEvent[];

  // Result
  winners: Power[] | null;
  winCondition: WinCondition | null;

  // Solo-mode companion options (null for non-companion games)
  companionOptions?: CompanionOptions;
}

export type GameEvent =
  // ── Lifecycle ────────────────────────────────────────────────────────────────
  | { type: 'phase_start'; phase: Phase; round: number }
  | { type: 'round_start'; round: number }
  | { type: 'game_over'; winners: Power[]; condition: WinCondition }
  | { type: 'awaiting_action'; power: Power; actionKind: ActionKind; context: Record<string, unknown>; description: string }
  /** Emitted at the start of every applyAction so event replay can keep
   *  state.actionCount in sync without inferring it from event count. */
  | { type: 'action_applied'; actionCount: number }

  // ── World ────────────────────────────────────────────────────────────────────
  | { type: 'world_card_drawn'; cardId: string; cardName: string }
  | { type: 'comet_removed'; cardIds: string[] }
  | { type: 'world_card_choice'; cardId: string; cardName: string; description: string }
  | { type: 'token_supply_exhausted'; tokenType: TokenType }
  | { type: 'token_placed'; regionId: RegionId; tokenType: TokenType }
  | { type: 'token_removed'; regionId: RegionId; tokenType: TokenType }
  | { type: 'world_track_update'; slot1: string | null; slot2: string | null; discardCard?: string | null }

  // ── Draw ─────────────────────────────────────────────────────────────────────
  | { type: 'tenzen_discard'; cardId: string | null }
  | { type: 'power_draw'; power: Power; drawn: number; handSize: number; powerPoints: number; basePowerPoints: number; drawnCardIds: string[]; deckIds: string[]; discardIds: string[] }


  // ── Summoning ────────────────────────────────────────────────────────────────
  | { type: 'summon_figure'; power: Power; followerId: string; followerClass: FollowerClass; toRegion: RegionId; fromRegion: RegionId | null; cost: number; usedFreeRedeploy?: boolean }
  | { type: 'play_card'; power: Power; cardId: string; cardName: string; toRegion: RegionId; slotIndex: 0 | 1; cost: number }
  | { type: 'summoning_pass'; power: Power }
  | { type: 'apprentice_choice'; followerId: string; fromRegion: RegionId; toRegion: RegionId; carry: boolean }
  | { type: 'card_effect'; subtype: 'plaguefather_corruption'; power: Power; regionId: RegionId; tokens: number }
  | { type: 'card_effect'; subtype: 'fractals_summon'; regionId: RegionId; followerName: string; followerId: string }
  | { type: 'card_effect'; subtype: 'call_to_war'; power: Power; followerId: string; fromRegion: RegionId; toRegion: RegionId }
  | { type: 'card_effect'; subtype: 'teleport'; power: Power; targetPower: Power; followerId: string; followerClass: FollowerClass; fromRegion: RegionId; toRegion: RegionId }
  | { type: 'card_effect'; subtype: 'meddling_of_rats'; targetPower: Power }
  | { type: 'card_effect'; subtype: 'fate_shield'; followerId: string }
  | { type: 'card_effect'; subtype: 'hidden_influence'; tokenType: TokenType; fromRegion: RegionId; toRegion: RegionId }
  | { type: 'card_effect'; subtype: 'narcotic_musk'; power: Power; followerId: string }
  | { type: 'card_effect'; subtype: 'decay'; power: Power; regionId: RegionId }
  | { type: 'card_effect'; subtype: 'siphon_power'; power: Power; regionId: RegionId; stolenFrom: Power[] }
  | { type: 'card_effect'; subtype: 'depraved_infiltration'; regionId: RegionId }
  | { type: 'card_effect'; subtype: 'persistence_matrix_marked'; regionId: RegionId; slotIndex: 0 | 1 }
  | { type: 'card_effect'; subtype: 'persistence_matrix_reset'; regionId: RegionId; slotIndex: 0 | 1 }

  // ── Battle ───────────────────────────────────────────────────────────────────
  | { type: 'battle_region_start'; regionId: RegionId }
  | { type: 'battle_roll'; regionId: RegionId; power: Power; dice: number[]; hits: number; kind: 'normal' | 'war_frenzy' | 'undying_fury' }
  | { type: 'battle_kill'; regionId: RegionId; attacker: Power; targetPower: Power; targetClass: FollowerClass; targetId: string }
  | { type: 'figure_removed'; regionId: RegionId; power: Power; followerId: string }
  | { type: 'protected_cleared'; followerIds: string[] }
  | { type: 'control_released'; followerId: string; power: Power }
  | { type: 'chaos_card_discarded'; regionId: RegionId; slotIndex: number; cardId: string; playedBy: Power }
  | { type: 'battle_cleanup'; clearedWarFrenzyHits: string[]; resetDialCounters: boolean }
  | { type: 'peasant_claimed'; regionId: RegionId; power: Power; total: number }
  | { type: 'rapture_control'; regionId: RegionId; targetPower: Power; targetClass: FollowerClass; targetId: string }
  | { type: 'heartrippers_corruption'; regionId: RegionId; tokens: number }
  | { type: 'war_frenzy_partial'; regionId: RegionId; followerId: string; hits: number }

  // ── Corruption ───────────────────────────────────────────────────────────────
  | { type: 'domination_result'; regionId: RegionId; power: Power | null; value: number; resistance: number; conquered: boolean; vp: number }
  | { type: 'domination_failed'; regionId: RegionId; power: Power; value: number; resistance: number }
  | { type: 'corruption_placement'; regionId: RegionId; power: Power; tokens: number }
  | { type: 'war_cry_block'; regionId: RegionId }
  | { type: 'deaths_perfume'; regionId: RegionId; tokens: number }
  | { type: 'vile_consumption'; regionId: RegionId; figuresRemoved: number; tokensPlaced: number }
  | { type: 'ruination'; regionId: RegionId; cardIndex: number; ruiners: Power[]; ruinerVP: number }
  | { type: 'ruination_blocked'; regionId: RegionId }
  | { type: 'dial_counter'; regionId: RegionId; power: Power }
  | { type: 'provender_score'; power: Power; vp: number }

  // ── End ──────────────────────────────────────────────────────────────────────
  | { type: 'narcotic_release'; power: Power; followerId: string }
  | { type: 'hero_removal'; regionId: RegionId; power: Power; followerClass: FollowerClass; followerId: string }
  | { type: 'world_card_effect'; subtype: 'normagne_knights_discard'; power: Power; cardId: string }
  | { type: 'world_card_effect'; subtype: 'dwarf_trollslayers'; power: Power; regionId: RegionId }
  | { type: 'world_card_effect'; subtype: 'road_wardens'; power: Power; regionId: RegionId }
  | { type: 'world_card_effect'; subtype: 'ratmen_scavengers'; power: Power; regionId: RegionId }
  | { type: 'world_card_effect'; subtype: 'great_exorcism_figures'; regionId: RegionId }
  | { type: 'world_card_effect'; subtype: 'great_exorcism_events'; regionId: RegionId; eventsMoved: number }
  | { type: 'world_card_effect'; subtype: 'norse_reavers'; regionId: RegionId }
  | { type: 'world_card_effect'; subtype: 'the_grail_is_found'; regionId: RegionId }
  | { type: 'world_card_effect'; subtype: 'witch_hunters'; power: Power; regionId: RegionId }
  | { type: 'world_card_effect'; subtype: 'dark_elf_corsairs'; power: Power; regionId: RegionId; followerClass: FollowerClass; followerId: string }
  | { type: 'world_card_effect'; subtype: 'plunged_into_chaos'; power: Power; vp: number; claimed: number }
  | { type: 'world_card_effect'; subtype: 'the_kaisers_decree' }
  | { type: 'world_card_effect'; subtype: 'forward_scouts_empty' }
  | { type: 'ruination_scoring'; regionId: RegionId; cardIndex: number; first: Power[]; firstVP: number; second: Power[]; secondVP: number }
  | { type: 'dial_advance'; power: Power; position: number; threat: number | 'victory' }
  | { type: 'dial_vp'; power: Power; vp: number }
  | { type: 'dial_victory'; power: Power }
  | { type: 'card_drawn'; power: Power; cardId: string; source: string; deckIds: string[]; discardIds: string[] }

  // ── Reducers (interactive action results) ────────────────────────────────────
  | { type: 'forced_discard'; power: Power; count: number; cardIds: string[] }
  | { type: 'upgrade_taken'; power: Power; upgradeCardId: string; powerPoints: number; basePowerPoints: number }
  | { type: 'dial_place_token'; power: Power; regionId: RegionId; tokenType: 'noble' | 'chaos_stone' }
  | { type: 'dial_remove_corruption'; power: Power; regionId: RegionId; targetPower: Power }
  | { type: 'dial_remove_world_token'; power: Power; regionId: RegionId; tokenType: TokenType }
  | { type: 'hero_forced_removal'; power: Power; regionId: RegionId; followerClass: FollowerClass; followerId: string }
  | { type: 'harvest_kill'; regionId: RegionId; killedBy: Power; targetPower: Power; targetClass: FollowerClass; followerId: string };

// ─── Win result ───────────────────────────────────────────────────────────────

export interface WinResult {
  winners: Power[];
  condition: WinCondition;
}

// ─── Actions ─────────────────────────────────────────────────────────────────

export interface TenzenDiscardAction {
  kind: 'tenzen_discard';
  power: 'tenzen';
  cardId: string | null;  // null = do not discard
}

export interface SummonFigureAction {
  kind: 'summoning_summon_figure';
  power: Power;
  followerId: string;
  toRegion: RegionId;
  /** Tenzen Apprentices: carry the chaos stone from the origin region? */
  carry?: boolean;
}

export interface PlayCardAction {
  kind: 'summoning_play_card';
  power: Power;
  cardId: string;
  toRegion: RegionId;
  slotIndex: 0 | 1;
  /**
   * For cards that normally pause for a follow-up choice (Meddling of Rats,
   * Fate Shield, Teleport, etc), when the set of legal choices has only one
   * option, the enumeration bundles it here so the card resolves without
   * pausing. Shape matches CardOnPlayChoiceAction.choices.
   */
  onPlayChoice?: Record<string, unknown>;
}

export interface SummoningPassAction {
  kind: 'summoning_pass';
  power: Power;
}

export interface WorldChoiceAction {
  kind: 'world_choice';
  power: Power;
  cardId: string;
  choices: Record<string, unknown>; // card-specific payload
}

export interface HeroRemovalAction {
  kind: 'hero_removal';
  power: Power;
  followerId: string;
  regionId: RegionId;
}

export interface WorldCardEffectAction {
  kind: 'world_card_effect';
  power: Power;
  cardId: string;
  choices: Record<string, unknown>; // normagne_knights: { cardId: string }; dark_elf_corsairs: { followerId: string }
}

export interface UpgradeChoiceAction {
  kind: 'upgrade_choice';
  power: Power;
  upgradeCardId: string;
}

export interface CorruptionHarvestChoiceAction {
  kind: 'corruption_harvest_choice';
  power: 'gormen';
  regionId: RegionId;
  followerIds: string[]; // which enemy figures to kill (one per corruption token)
}

/**
 * Generic on-play card choice. `choices` payload per cardId:
 *   xarm_call_to_war:       { followerIds: string[] }          — up to 2 own figures to move in
 *   tenzen_teleport:   { followerId: string, toRegion: RegionId }
 *   tenzen_the_meddling_of_rats: { targetPower: Power }           — opponent to discard 2 cards
 *   tenzen_fate_shield:   { followerId: string }             — figure that cannot be killed
 *   lasha_hidden_influence: { token: TokenType, fromRegion: RegionId, toRegion: RegionId }
 *   lasha_narcotic_musk:   { followerId: string }             — enemy cultist to control
 */
export interface CardOnPlayChoiceAction {
  kind: 'card_on_play_choice';
  power: Power;
  cardId: string;
  regionId: RegionId;
  choices: Record<string, unknown>;
}

export interface ForcedDiscardAction {
  kind: 'forced_discard';
  power: Power;
  cardIds: string[];  // cards chosen to discard
}

export interface BattleHitAssignmentAction {
  kind: 'battle_hit_assignment';
  power: Power;
  regionId: RegionId;
  followerIds: string[]; // enemy figures the attacker chooses to kill (total defense must be <= hitsRemaining)
  peasantsToTake?: number; // number of peasant tokens to claim with remaining hits
  warFrenzyPartialHits?: Array<{ followerId: string; hits: number }>; // War Frenzy only: partial hits that don't kill
}

export interface DialPlaceTokenAction {
  kind: 'dial_place_token';
  power: Power;
  regionId: RegionId;
}

export interface DialRemoveCorruptionAction {
  kind: 'dial_remove_corruption';
  power: Power;          // the player who earned the dial reward
  regionId: RegionId;
  targetPower: Power;    // whose corruption token to remove (any power)
}

export interface DialRemoveWorldTokenAction {
  kind: 'dial_remove_world_token';
  power: Power;
  regionId: RegionId;
  tokenType: TokenType;
}

export interface CompanionWorldPickAction {
  kind: 'companion_world_pick';
  power: Power;
  cardId: string; // any world card id the human drew from their physical deck
}

export interface CompanionDiceRollAction {
  kind: 'companion_dice_roll';
  power: Power;
  hits: number;
}

export interface TenzenApprenticeChoiceAction {
  kind: 'tenzen_apprentice_choice';
  power: Power;          // always tenzen
  followerId: string;    // the apprentice that just moved
  fromRegion: RegionId;  // origin (where the chaos stone is)
  toRegion: RegionId;    // destination (where it would go if carried)
  carry: boolean;        // true = carry the chaos stone, false = leave it
}

export interface RaptureChoiceAction {
  kind: 'rapture_choice';
  power: 'lasha';
  regionId: RegionId;
  targetFollowerId: string; // enemy Cultist or Warrior to enthrall
}

export type Action =
  | TenzenDiscardAction
  | SummonFigureAction
  | PlayCardAction
  | SummoningPassAction
  | WorldChoiceAction
  | HeroRemovalAction
  | WorldCardEffectAction
  | UpgradeChoiceAction
  | CorruptionHarvestChoiceAction
  | CardOnPlayChoiceAction
  | ForcedDiscardAction
  | TenzenApprenticeChoiceAction
  | RaptureChoiceAction
  | DialPlaceTokenAction
  | DialRemoveCorruptionAction
  | DialRemoveWorldTokenAction
  | BattleHitAssignmentAction
  | CompanionWorldPickAction
  | CompanionDiceRollAction;
