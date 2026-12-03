import type { GameState, Action, RegionId } from '@ruin/engine';
import {
  CHAOS_CARDS, REGIONS, ADJACENCY,
  followersInRegion, cardSlotsAvailable, getCardCost, isWorldCardActive,
} from '@ruin/engine';

/**
 * Hard-block "pointless" card plays — actions where the card's prerequisites
 * are clearly unmet so the effect cannot fire.
 *
 * This is NOT strategic preference shaping. Each rule encodes a card-text
 * precondition. The model can still learn its own preferences within the
 * resulting action set; we just remove the obviously dead actions so MCTS
 * doesn't waste tree expansion on them.
 */

// Cards with printed cost 0. Used alongside getCardCost for free-play checks.
const ZERO_COST_CARDS = new Set(CHAOS_CARDS.filter(c => c.cost === 0).map(c => c.id));
const ALL_REGIONS = Object.keys(REGIONS) as RegionId[];

function canPlayCardInOtherRegion(
  state: GameState,
  power: import('@ruin/engine').Power,
  cardId: string,
  excludeRegion: RegionId,
  predicate: (r: RegionId) => boolean,
): boolean {
  const pp = state.powers[power]?.powerPoints ?? 0;
  return ALL_REGIONS.some(r => {
    if (r === excludeRegion) return false;
    const reg = state.regions[r];
    if (!reg || reg.ruinationCardIndex !== null) return false;
    if (cardSlotsAvailable(state, r) === 0) return false;
    if (pp < getCardCost(state, power, cardId, r)) return false;
    return predicate(r);
  });
}

export function isPointlessAction(state: GameState, action: Action, legalActions?: Action[]): boolean {
  // Pointless pass: passing while you still have plenty of PP AND an actual
  // legal reserve summon is wasteful. Saving cards in hand is legitimate.
  if (action.kind === 'summoning_pass') {
    const ps = state.powers[action.power];
    if (!ps || ps.powerPoints <= 2) return false;
    if (legalActions) {
      return legalActions.some(a => {
        if (a.kind !== 'summoning_summon_figure') return false;
        const f = ps.followers.find(x => x.id === a.followerId);
        return f !== undefined && f.regionId === null;
      });
    }
    return ps.followers.some(f => f.regionId === null);
  }

  // Summoning into a ruined region is usually pointless (no corruption, no
  // domination, no cards), EXCEPT for (a) battles / Peasant claims, (b) The
  // Exchange chaos stone draw, or (c) bridging across a ruined choke region
  // (e.g. Volensk / Pelascos) to reach non-ruined regions beyond it.
  if (action.kind === 'summoning_summon_figure') {
    const region = state.regions[action.toRegion];
    if (region && region.ruinationCardIndex !== null) {
      const hasEnemies = followersInRegion(state, action.toRegion).some(
        f => (f.controlledBy ?? f.power) !== action.power,
      );
      if (hasEnemies) return false;
      if (region.tokens.includes('peasant')) return false;
      if (isWorldCardActive(state, 'the_exchange') && region.tokens.includes('chaos_stone')) return false;
      // Bridge check: allows stepping into a ruined region if it is adjacent to
      // a non-ruined region that this power does not already occupy or touch.
      const ownRegions = new Set<RegionId>();
      for (const f of state.powers[action.power]?.followers ?? []) {
        if (f.regionId !== null && (!f.controlledBy || f.controlledBy === action.power)) {
          ownRegions.add(f.regionId);
        }
      }
      const reachableNonRuined = new Set<RegionId>();
      for (const r of ownRegions) {
        if (state.regions[r]?.ruinationCardIndex === null) reachableNonRuined.add(r);
        for (const nb of ADJACENCY[r] ?? []) {
          if (state.regions[nb]?.ruinationCardIndex === null) reachableNonRuined.add(nb);
        }
      }
      const unlocksNewRegion = (ADJACENCY[action.toRegion] ?? []).some(
        nb => state.regions[nb]?.ruinationCardIndex === null && !reachableNonRuined.has(nb),
      );
      if (unlocksNewRegion) return false;
      return true;
    }
  }

  // Xarm's first figure on the board should never start at an edge region.
  // Edges are too far from the action — xarm wants central where piles form.
  if (action.kind === 'summoning_summon_figure' && action.power === 'xarm') {
    const xarmOnBoard = state.powers['xarm']?.followers.some(f => f.regionId !== null) ?? false;
    if (!xarmOnBoard) {
      const anyEnemyOnBoard = (['gormen', 'tenzen', 'lasha'] as const).some(
        p => state.powers[p]?.followers.some(f => f.regionId !== null) ?? false,
      );
      if (!anyEnemyOnBoard) {
        const INTERIOR = new Set(['mittelreich', 'normagne', 'toscavar', 'volensk', 'pelascos', 'almerida']);
        if (!INTERIOR.has(action.toRegion)) return true;
      }
    }
  }

  // Hidden Influence follow-up choice:
  // 1) When a Noble or Hero is present, don't waste the 1-PP card moving a
  //    Peasant unless Raise the Militia or Peasant Harvest makes Peasants relevant.
  // 2) Don't self-sabotage by pulling the sole Noble out of a region where
  //    Lasha already has >=2 corruption-laying figures (no War Cry) unless the
  //    destination opens a fresh Lasha DAC region (>=2 Lasha corruption figures,
  //    no Noble/Hero yet).
  if (action.kind === 'card_on_play_choice' && action.cardId === 'lasha_hidden_influence') {
    const { token, toRegion } = (action.choices as { token?: string; toRegion?: RegionId }) ?? {};
    const reg = state.regions[action.regionId];
    if (token === 'peasant' &&
        !isWorldCardActive(state, 'raise_the_militia') &&
        !isWorldCardActive(state, 'peasant_harvest')) {
      if (reg && reg.tokens.some(t => t === 'noble' || t === 'hero')) return true;
    }
    if (token === 'noble' && reg && toRegion) {
      const nobleHeroCount = reg.tokens.filter(t => t === 'noble' || t === 'hero').length;
      const changer = reg.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
      const warCry = !changer && reg.chaosCards.some(c => c !== null && c.cardId === 'xarm_war_cry');
      if (nobleHeroCount === 1 && !warCry) {
        const lashaRavers = state.powers['lasha']?.upgradesInPlay.includes('lasha_ravers_up') ?? false;
        const countCorrFigs = (r: RegionId) =>
          followersInRegion(state, r).filter(f =>
            !f.tipped &&
            (f.controlledBy ?? f.power) === 'lasha' &&
            (f.class === 'cultist' || (lashaRavers && f.class === 'warrior' && f.power === 'lasha')),
          ).length;
        if (countCorrFigs(action.regionId) >= 2) {
          const dest = state.regions[toRegion];
          const destHasNobleOrHero = dest?.tokens.some(t => t === 'noble' || t === 'hero') ?? false;
          if (destHasNobleOrHero || countCorrFigs(toRegion) < 2) return true;
        }
      }
    }
    return false;
  }

  // Teleport follow-up choice: prune strictly dominated destinations so the
  // uniform-prior card_on_play_choice subtree doesn't waste visits on dead moves.
  if (action.kind === 'card_on_play_choice' && action.cardId === 'tenzen_teleport') {
    const { followerId, toRegion } = (action.choices as { followerId?: string; toRegion?: RegionId }) ?? {};
    if (followerId && toRegion) {
      const dest = state.regions[toRegion];
      const fig = followersInRegion(state, action.regionId).find(f => f.id === followerId);
      if (dest && fig) {
        const controller = fig.controlledBy ?? fig.power;
        const destFigs = followersInRegion(state, toRegion);
        if (controller === 'tenzen') {
          // Never teleport own figure into a dead ruined region (no enemies,
          // no peasant, no The Exchange stone).
          if (dest.ruinationCardIndex !== null) {
            const hasEnemies = destFigs.some(f => (f.controlledBy ?? f.power) !== 'tenzen');
            if (!hasEnemies && !dest.tokens.includes('peasant') &&
                !(isWorldCardActive(state, 'the_exchange') && dest.tokens.includes('chaos_stone'))) {
              return true;
            }
          }
        } else {
          // Never drop an enemy attacker into a region where ONLY Tenzen has
          // unprotected figures (pure self-sabotage: feeds battle kills / DACs).
          const isAttacker = fig.class === 'warrior' || fig.class === 'incarnation' ||
            (controller === 'xarm' && fig.class === 'cultist' &&
              (state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false));
          if (isAttacker) {
            const hasUnprotectedTenzen = destFigs.some(f => (f.controlledBy ?? f.power) === 'tenzen' && !f.protected);
            const hasOtherNonAttacker = destFigs.some(f => {
              const c = f.controlledBy ?? f.power;
              return c !== 'tenzen' && c !== controller;
            });
            if (hasUnprotectedTenzen && !hasOtherNonAttacker) return true;
          }
        }
      }
    }
    return false;
  }

  if (action.kind !== 'summoning_play_card') return false;

  const region = state.regions[action.toRegion];
  if (!region) return false;

  const power = action.power;
  const allFigs = followersInRegion(state, action.toRegion);
  const ownFigs = allFigs.filter(f => (f.controlledBy ?? f.power) === power);
  const enemyFigs = allFigs.filter(f => (f.controlledBy ?? f.power) !== power);
  const enemyCultists = enemyFigs.filter(f => f.class === 'cultist');
  const ownCorr = region.corruptionTokens[power] ?? 0;

  // Soft filters for 0-cost cards with no magic symbol: only filter regions
  // lacking a valid target when an affordable region WITH a target (and open
  // card slot under ratmens_price) exists.
  if (action.cardId === 'tenzen_siphon_power') {
    const hasDrainableHere = enemyCultists.some(f => {
      const ctrl = f.controlledBy ?? f.power;
      return (state.powers[ctrl]?.powerPoints ?? 0) > 0;
    });
    if (!hasDrainableHere) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
        followersInRegion(state, r).some(f => {
          const ctrl = f.controlledBy ?? f.power;
          return ctrl !== power && f.class === 'cultist' && (state.powers[ctrl]?.powerPoints ?? 0) > 0;
        }),
      )) return true;
    }
    return false;
  }
  if (action.cardId === 'tenzen_fate_shield') {
    if (!ownFigs.some(f => !f.protected)) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
        followersInRegion(state, r, power).some(f => !f.protected),
      )) return true;
    }
    return false;
  }
  if (action.cardId === 'xarm_war_frenzy') {
    const hasTargetHere = enemyFigs.length > 0 || region.tokens.includes('peasant');
    if (!hasTargetHere) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
        followersInRegion(state, r).some(f => (f.controlledBy ?? f.power) !== power) ||
        (state.regions[r]?.tokens.includes('peasant') ?? false),
      )) return true;
    }
    return false;
  }
  if (action.cardId === 'gormen_pestilent_touch') {
    if (enemyFigs.length === 0) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
        followersInRegion(state, r).some(f => (f.controlledBy ?? f.power) !== power),
      )) return true;
    }
    return false;
  }
  if (action.cardId === 'gormen_pestilent_aura') {
    if (ownCorr === 0) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
        (state.regions[r]?.corruptionTokens[power] ?? 0) > 0,
      )) return true;
    }
    return false;
  }
  if (action.cardId === 'lasha_hollow_pact') {
    if (enemyFigs.length === 0) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
        followersInRegion(state, r).some(f => (f.controlledBy ?? f.power) !== power),
      )) return true;
    }
    return false;
  }
  if (action.cardId === 'lasha_debauched_royalty') {
    // 3 PP printed, 0 PP when region has >=3 total corruption tokens (without Changer of Fate).
    // When a free (>=3 corruption) region is available, prune 3-PP regions so MCTS
    // doesn't waste visits on paying 3 PP for +3 dom.
    const costHere = getCardCost(state, power, action.cardId, action.toRegion);
    if (costHere > 0) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
        getCardCost(state, power, action.cardId, r) === 0,
      )) return true;
    }
  }

  // Truly 0-cost plays (honoring Stasis Web +2 tax) cycle the hand for free
  // and occupy a card slot (e.g. Changer of Fate, Hollow Pact, Pestilent Aura).
  if (getCardCost(state, power, action.cardId, action.toRegion) === 0) return false;

  switch (action.cardId) {
    // Persistence Matrix: needs own figures present (or Fractals upgrade +
    // reserve warrior, which immediately summons a Fractal here on play, OR an
    // existing chaos stone / magic symbol so it completes Tenzen's 2+ symbol DAC).
    case 'tenzen_persistence_matrix': {
      if (ownFigs.length > 0) return false;
      const hasFractals = state.powers['tenzen']?.upgradesInPlay.includes('tenzen_fractals_up') ?? false;
      const hasReserveWarrior = hasFractals && (state.powers['tenzen']?.followers.some(
        f => f.class === 'warrior' && f.regionId === null,
      ) ?? false);
      if (hasReserveWarrior) return false;
      const hasMagicOrStone = region.tokens.includes('chaos_stone') ||
        region.chaosCards.some(c => c !== null && CHAOS_CARDS.some(def => def.id === c.cardId && def.hasMagicSymbol));
      return !hasMagicOrStone;
    }

    // Need own figures present
    case 'xarm_the_red_throne':
    case 'gormen_vile_consumption':
      return ownFigs.length === 0;

    // Need enemy figures present (any class)
    case 'xarm_carnage_trap':
    case 'tenzen_the_meddling_of_rats':
      return enemyFigs.length === 0;

    // Need enemy cultists present
    case 'lasha_narcotic_musk':
      return enemyCultists.length === 0;

    // Plane of Ecstasy (2 PP): cancels battle dice in this region. Pointless
    // if fewer than 2 powers have figures here, Mittelreich Diplomacy already
    // prevents battle here, or nobody present can roll any battle dice.
    case 'lasha_ecstasy': {
      if (isWorldCardActive(state, 'mittelreich_diplomacy') && region.tokens.includes('event')) return true;
      const powersHere = new Set(allFigs.map(f => f.controlledBy ?? f.power));
      if (powersHere.size < 2) return true;
      const xarmHeartseekers = state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false;
      const hasAttacker = allFigs.some(f => {
        if (f.class === 'warrior' || f.class === 'incarnation') return true;
        return (f.controlledBy ?? f.power) === 'xarm' && f.class === 'cultist' && xarmHeartseekers;
      });
      const hasWarFrenzy = region.chaosCards.some(c => c !== null && c.cardId === 'xarm_war_frenzy');
      return !hasAttacker && !hasWarFrenzy;
    }

    // Rain of Bile (1 PP): +1 defense to Gormen figures in this region.
    // Pointless without Gormen figures present, or if battle is suppressed, or
    // if no opponent can roll any battle dice here.
    case 'gormen_rain_of_bile': {
      if (ownFigs.length === 0) return true;
      if (isWorldCardActive(state, 'mittelreich_diplomacy') && region.tokens.includes('event')) return true;
      const changer = region.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
      if (!changer && region.chaosCards.some(c => c !== null && c.cardId === 'lasha_ecstasy')) return true;
      const xarmHeartseekers = state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false;
      const hasEnemyAttacker = enemyFigs.some(f => {
        if (f.class === 'warrior' || f.class === 'incarnation') return true;
        return (f.controlledBy ?? f.power) === 'xarm' && f.class === 'cultist' && xarmHeartseekers;
      });
      const hasWarFrenzy = !changer && region.chaosCards.some(c => c !== null && c.cardId === 'xarm_war_frenzy');
      return !hasEnemyAttacker && !hasWarFrenzy;
    }

    // Decay: removes 1 corruption token (preferring enemies) — pointless if no
    // opponent has corruption in this region.
    case 'gormen_decay': {
      const hasEnemyCorr = state.activePowers.some(
        p => p !== power && (region.corruptionTokens[p] ?? 0) > 0,
      );
      return !hasEnemyCorr;
    }

    // Inevitable Rot kills enemy Cultists/Warriors based on own corruption.
    // Allow when Gormen has Plaguefather upgrade (can drop +2 corruption right after).
    case 'gormen_inevitable_rot': {
      const hasKillableEnemy = enemyFigs.some(f => (f.class === 'cultist' || f.class === 'warrior') && !f.protected);
      if (!hasKillableEnemy) return true;
      const hasPlaguefather = state.powers['gormen']?.upgradesInPlay.includes('gormen_plaguefather_up') ?? false;
      return ownCorr === 0 && !hasPlaguefather;
    }

    // Teleport: needs a movable figure (cultist or warrior) of any power in region
    case 'tenzen_teleport': {
      const movable = followersInRegion(state, action.toRegion).filter(
        f => f.class === 'cultist' || f.class === 'warrior',
      );
      return movable.length === 0;
    }

    // Sweet Lies: +2 dom per Noble or Hero token in region — useless without
    case 'lasha_sweet_lies': {
      const nobleOrHero = region.tokens.filter(t => t === 'noble' || t === 'hero');
      return nobleOrHero.length === 0;
    }

    // Hidden Influence: block Peasant-only regions unless Raise the Militia or
    // Peasant Harvest makes Peasants valuable to move.
    case 'lasha_hidden_influence': {
      if (isWorldCardActive(state, 'raise_the_militia') || isWorldCardActive(state, 'peasant_harvest')) {
        return !region.tokens.some(t => t === 'noble' || t === 'hero' || t === 'peasant');
      }
      const movable = region.tokens.filter(t => t === 'noble' || t === 'hero');
      return movable.length === 0;
    }

    // Call to War: moves up to 2 own (non-musked) figures into this region
    case 'xarm_call_to_war': {
      const own = state.powers[power];
      if (!own) return true;
      const elsewhere = own.followers.filter(
        f => f.regionId !== null && f.regionId !== action.toRegion && (!f.controlledBy || f.controlledBy === power),
      );
      return elsewhere.length === 0;
    }

    default:
      return false;
  }
}

export function filterPointlessActions(state: GameState, actions: Action[]): Action[] {
  const filtered = actions.filter(a => !isPointlessAction(state, a, actions));
  // Safety: if the filter removes everything (unlikely but possible in
  // edge cases — e.g. no reserve, no useful cards, but PP remaining),
  // fall back to the unfiltered set so MCTS has something to expand.
  return filtered.length > 0 ? filtered : actions;
}

/**
 * Returns true if `action` plays a 0-cost chaos card whose preconditions are
 * met. 0-cost cards are essentially free utility — they cost no PP, occupy a
 * card slot the opponent can't reuse, and (when their preconditions hold)
 * have a real positive effect.
 */
export function isZeroCostCardPlay(state: GameState, action: Action): boolean {
  if (action.kind !== 'summoning_play_card') return false;
  if (!ZERO_COST_CARDS.has(action.cardId)) return false;
  if (getCardCost(state, action.power, action.cardId, action.toRegion) !== 0) return false;
  return !isPointlessAction(state, action);
}

/**
 * Can xarm deal battle damage in this region? Checks figures (warriors,
 * incarnation, upgraded cultists) plus War Frenzy card presence.
 */
function xarmCanAttackInRegion(state: GameState, regionId: string): boolean {
  const region = state.regions[regionId as import('@ruin/engine').RegionId];
  if (!region) return false;

  // Battle-suppressing effects: Ecstasy (no dice rolled) and Mittelreich
  // Diplomacy world card + event token (no battle at all).
  const hasEcstasy = region.chaosCards.some(c => c !== null && c.cardId === 'lasha_ecstasy');
  if (hasEcstasy) return false;

  // Mittelreich Diplomacy world card: no battles in regions with event tokens.
  const hasDiplomacy = state.worldTrack.slot1 === 'mittelreich_diplomacy'
    || state.worldTrack.slot2 === 'mittelreich_diplomacy';
  if (hasDiplomacy && region.tokens.includes('event')) return false;

  const hasWarFrenzy = region.chaosCards.some(
    c => c !== null && c.cardId === 'xarm_war_frenzy',
  );
  if (hasWarFrenzy) return true;

  const xarmHasHeartseekers =
    state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false;

  return followersInRegion(state, regionId as import('@ruin/engine').RegionId).some(f => {
    if (f.tipped) return false;
    if ((f.controlledBy ?? f.power) !== 'xarm') return false;
    if (f.class === 'warrior' || f.class === 'incarnation') return true;
    if (f.class === 'cultist' && xarmHasHeartseekers) return true;
    return false;
  });
}

/**
 * Urgent retreat: moving a solo (≤1) cultist OUT of a region where xarm
 * can attack INTO a region where xarm can't attack. This is the "save
 * your only cultist from certain death" case — should get a very strong
 * prior boost for all non-xarm powers.
 */
export function isUrgentRetreatFromXarm(state: GameState, action: Action): boolean {
  if (action.kind !== 'summoning_summon_figure') return false;
  if (action.power === 'xarm') return false;

  const ps = state.powers[action.power];
  if (!ps) return false;
  const follower = ps.followers.find(f => f.id === action.followerId);
  if (!follower || follower.regionId === null) return false; // from reserve

  // Source region must be Xarm-threatened
  if (!xarmCanAttackInRegion(state, follower.regionId)) return false;
  // Must be moving to a DIFFERENT region
  if (action.toRegion === follower.regionId) return false;
  // Destination must be SAFE from Xarm
  if (xarmCanAttackInRegion(state, action.toRegion)) return false;

  // Only fires when this is a lone cultist (≤1 own cultists there).
  // If there's a pile, the concentration is worth more than the losses.
  const ownCultists = followersInRegion(state, follower.regionId as import('@ruin/engine').RegionId, action.power)
    .filter(f => !f.tipped && f.class === 'cultist').length;
  return ownCultists <= 1;
}

