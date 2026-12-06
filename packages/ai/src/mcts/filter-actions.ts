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
      if (isWorldCardActive(state, 'chaos_stone_discovery') && region.tokens.includes('chaos_stone')) return false;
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
  //    Peasant unless Peasant Uprising or Plunged into Chaos makes Peasants relevant.
  // 2) Don't self-sabotage by pulling the sole Noble/Hero out of a non-War-Cry
  //    region where Lasha has untipped corruption-laying figures unless the
  //    destination opens a fresh Lasha DAC region of equal or greater strength.
  // 3) For Noble moves, prune dead destinations (already has Noble/Hero without
  //    Sweet Lies synergy, or Lasha has 0 figures and can't reach it with remaining
  //    PP) whenever a useful Hidden Influence move exists.
  if (action.kind === 'card_on_play_choice' && action.cardId === 'lasha_hidden_influence') {
    const { token, toRegion } = (action.choices as { token?: string; toRegion?: RegionId }) ?? {};
    const reg = state.regions[action.regionId];
    if (token === 'peasant' &&
        !isWorldCardActive(state, 'peasant_uprising') &&
        !isWorldCardActive(state, 'plunged_into_chaos')) {
      if (reg && reg.tokens.some(t => t === 'noble' || t === 'hero')) return true;
    }
    const lashaPs = state.powers['lasha'];
    const lashaRavers = lashaPs?.upgradesInPlay.includes('lasha_ravers_up') ?? false;
    const countCorrFigs = (r: RegionId) =>
      followersInRegion(state, r).filter(f =>
        !f.tipped &&
        (f.controlledBy ?? f.power) === 'lasha' &&
        (f.class === 'cultist' || (lashaRavers && f.class === 'warrior' && f.power === 'lasha')),
      ).length;
    const isWarCry = (r: RegionId) => {
      const rg = state.regions[r];
      if (!rg) return false;
      const ch = rg.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
      return !ch && rg.chaosCards.some(c => c !== null && c.cardId === 'xarm_war_cry');
    };
    const remPP = lashaPs?.powerPoints ?? 0;
    const lashaOccupied = new Set<RegionId>();
    for (const f of lashaPs?.followers ?? []) {
      if (f.regionId !== null && (!f.controlledBy || f.controlledBy === 'lasha')) lashaOccupied.add(f.regionId);
    }
    const isLashaReachable = (r: RegionId): boolean => {
      if (lashaOccupied.has(r)) return true;
      if (remPP < 1) return false;
      if (lashaOccupied.size === 0) return true; // first figure can go anywhere
      return (ADJACENCY[r] ?? []).some(nb => lashaOccupied.has(nb));
    };
    const hasSweetLiesSynergy = (r: RegionId): boolean => {
      const rg = state.regions[r];
      if (!rg) return false;
      if (rg.chaosCards.some(c => c !== null && c.cardId === 'lasha_sweet_lies')) return true;
      return remPP >= 1 && cardSlotsAvailable(state, r) > 0 && (lashaPs?.hand.includes('lasha_sweet_lies') ?? false);
    };

    if ((token === 'noble' || token === 'hero') && reg && toRegion) {
      const nobleHeroCount = reg.tokens.filter(t => t === 'noble' || t === 'hero').length;
      if (nobleHeroCount === 1 && !isWarCry(action.regionId)) {
        // Never pull the sole Noble/Hero out of a region where Lasha has active Sweet Lies
        // (would self-sabotage +2 domination just played there).
        const changerHere = reg.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
        const hasSweetLiesHere = !changerHere && reg.chaosCards.some(c => c !== null && c.cardId === 'lasha_sweet_lies');
        if (hasSweetLiesHere && token === 'noble') return true;
        const srcCorr = countCorrFigs(action.regionId);
        if (srcCorr >= 1) {
          const dest = state.regions[toRegion];
          const destHasNH = dest?.tokens.some(t => t === 'noble' || t === 'hero') ?? false;
          const destCorr = countCorrFigs(toRegion);
          const minNeeded = srcCorr >= 2 ? 2 : 1;
          if (token === 'noble' && (destHasNH || isWarCry(toRegion) || destCorr < minNeeded)) return true;
        }
      }
    }
    if (token === 'noble' && toRegion) {
      const dest = state.regions[toRegion];
      if (!dest || dest.ruinationCardIndex !== null) return true;
      const destHasNH = dest.tokens.some(t => t === 'noble' || t === 'hero');
      const isGoodNobleDest = (r: RegionId): boolean => {
        const d = state.regions[r];
        if (!d || d.ruinationCardIndex !== null || isWarCry(r)) return false;
        const dHasNH = d.tokens.some(t => t === 'noble' || t === 'hero');
        if (dHasNH && !hasSweetLiesSynergy(r)) return false;
        return lashaOccupied.has(r) || (remPP >= 1 && isLashaReachable(r));
      };
      if (!isGoodNobleDest(toRegion)) {
        // Prune dead Noble destination whenever any useful Hidden Influence option exists.
        if (legalActions && legalActions.some(a => {
          if (a.kind !== 'card_on_play_choice' || a.cardId !== 'lasha_hidden_influence') return false;
          const ch = (a.choices as { token?: string; toRegion?: RegionId }) ?? {};
          if (!ch.toRegion) return false;
          if (ch.token === 'noble') return isGoodNobleDest(ch.toRegion);
          if (ch.token === 'hero') {
            return followersInRegion(state, ch.toRegion).some(f => (f.controlledBy ?? f.power) !== 'lasha');
          }
          return false;
        })) {
          return true;
        }
        // Even without legalActions, never stack a Noble into an already-Noble/Hero
        // region without Sweet Lies synergy when another open non-NH region exists.
        if (destHasNH && !hasSweetLiesSynergy(toRegion)) return true;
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
          // no peasant, no Chaos Stone Discovery stone).
          if (dest.ruinationCardIndex !== null) {
            const hasEnemies = destFigs.some(f => (f.controlledBy ?? f.power) !== 'tenzen');
            if (!hasEnemies && !dest.tokens.includes('peasant') &&
                !(isWorldCardActive(state, 'chaos_stone_discovery') && dest.tokens.includes('chaos_stone'))) {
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
  // card slot under the_rat_gods_due) exists.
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
  if (action.cardId === 'tenzen_changer_of_fate') {
    // 0-cost magic symbol: cancels all other Chaos cards in this region.
    // Avoid canceling Tenzen's own active persistent card (e.g. Stasis Web)
    // when no enemy persistent card is present here and another open region
    // has an enemy persistent card or a Chaos Stone.
    const ownPersistent = region.chaosCards.some(c =>
      c !== null && c.playedBy === power &&
      (c.cardId === 'tenzen_stasis_web' || c.cardId === 'tenzen_persistence_matrix' || c.cardId === 'tenzen_shimmer'),
    );
    const enemyPersistent = region.chaosCards.some(c =>
      c !== null && c.playedBy !== power && CHAOS_CARDS.some(def => def.id === c.cardId && def.timing === 'persistent'),
    );
    if (ownPersistent && !enemyPersistent) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r => {
        const rg = state.regions[r];
        if (!rg) return false;
        const hasEnemyPers = rg.chaosCards.some(c =>
          c !== null && c.playedBy !== power && CHAOS_CARDS.some(def => def.id === c.cardId && def.timing === 'persistent'),
        );
        return hasEnemyPers || rg.tokens.includes('chaos_stone');
      })) return true;
    }
    // 2) While Tenzen can still summon figures this round, don't blind-fire
    //    Changer of Fate into a cold empty region (0 own figures, no enemy
    //    persistent card to cancel, no Chaos Stone / magic symbol to pair for
    //    DAC, and no Fractals upgrade + reserve warrior). Summon first, or
    //    cycle for 0 PP once summoning is done.
    if (ownFigs.length === 0 && !enemyPersistent) {
      const hasMagicOrStone = region.tokens.includes('chaos_stone') ||
        region.chaosCards.some(c => c !== null && CHAOS_CARDS.some(def => def.id === c.cardId && def.hasMagicSymbol));
      const hasFractals = state.powers['tenzen']?.upgradesInPlay.includes('tenzen_fractals_up') ?? false;
      const hasReserveWarrior = hasFractals && (state.powers['tenzen']?.followers.some(
        f => f.class === 'warrior' && f.regionId === null,
      ) ?? false);
      if (!hasMagicOrStone && !hasReserveWarrior) {
        const canStillSummon = legalActions
          ? legalActions.some(a => a.kind === 'summoning_summon_figure')
          : (state.powers[power]?.powerPoints ?? 0) > 0 &&
            (state.powers[power]?.followers.some(
              f => f.regionId === null && (f.class === 'cultist' || (state.powers[power]?.powerPoints ?? 0) >= 2),
            ) ?? false);
        if (canStillSummon) return true;
      }
    }
    return false;
  }
  if (action.cardId === 'tenzen_fate_shield') {
    if (!ownFigs.some(f => !f.protected)) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
        followersInRegion(state, r, power).some(f => !f.protected),
      )) return true;
      return false;
    }
    // 2nd tier: prefer shielding an unprotected figure in a region where an
    // enemy can actually roll battle dice over a completely safe region.
    const xarmHeartseekers = state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false;
    const regionHasEnemyThreat = (r: RegionId): boolean => {
      const reg = state.regions[r];
      if (!reg) return false;
      if (isWorldCardActive(state, 'electors_sue_for_peace') && reg.tokens.includes('event')) return false;
      const changer = reg.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
      if (!changer && reg.chaosCards.some(c => c !== null && c.cardId === 'lasha_ecstasy')) return false;
      if (!changer && reg.chaosCards.some(c => c !== null && c.cardId === 'xarm_war_frenzy')) return true;
      return followersInRegion(state, r).some(f => {
        const ctrl = f.controlledBy ?? f.power;
        if (ctrl === power || f.tipped) return false;
        if (f.class === 'warrior' || f.class === 'incarnation') return true;
        return ctrl === 'xarm' && f.class === 'cultist' && xarmHeartseekers;
      });
    };
    if (!regionHasEnemyThreat(action.toRegion)) {
      // Allow shield-then-move combo: a figure on the board can be summoned to
      // ANY region Tenzen occupies or touches, so if Tenzen has >=1 PP and any
      // reachable threatened region has 0 open card slots, keep shielding legal.
      let canShieldAndMoveToFullThreat = false;
      if ((state.powers[power]?.powerPoints ?? 0) >= 1) {
        const reachable = new Set<RegionId>();
        for (const f of state.powers[power]?.followers ?? []) {
          if (f.regionId !== null && !f.tipped && (!f.controlledBy || f.controlledBy === power)) {
            reachable.add(f.regionId);
            for (const nb of ADJACENCY[f.regionId] ?? []) reachable.add(nb);
          }
        }
        for (const dest of reachable) {
          if (dest !== action.toRegion && cardSlotsAvailable(state, dest) === 0 && regionHasEnemyThreat(dest)) {
            canShieldAndMoveToFullThreat = true;
            break;
          }
        }
      }
      if (!canShieldAndMoveToFullThreat &&
          canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
            followersInRegion(state, r, power).some(f => !f.protected) && regionHasEnemyThreat(r),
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
      return false;
    }
    // 2nd tier: -1 defense (min 1) only helps Gormen kill enemies with defense >= 2
    // when Gormen actually has an attacker here (otherwise it can even help Xarm
    // kill Lasha's upgraded Addicts / Tenzen's warriors). Prefer regions where
    // Gormen has an untipped attacker AND an enemy has defense >= 2.
    const lashaAddictsUp = state.powers['lasha']?.upgradesInPlay.includes('lasha_addicts_up') ?? false;
    const isGoodTouchRegion = (r: RegionId): boolean => {
      const figs = followersInRegion(state, r);
      const hasGormenAtk = figs.some(f =>
        !f.tipped && (f.controlledBy ?? f.power) === power &&
        (f.class === 'warrior' || f.class === 'incarnation'),
      );
      if (!hasGormenAtk) return false;
      return figs.some(f => {
        if ((f.controlledBy ?? f.power) === power) return false;
        if (f.class === 'warrior' || f.class === 'incarnation') return true;
        return f.power === 'lasha' && f.class === 'cultist' && lashaAddictsUp;
      });
    };
    if (!isGoodTouchRegion(action.toRegion)) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r => isGoodTouchRegion(r))) {
        return true;
      }
    }
    return false;
  }
  if (action.cardId === 'gormen_pestilent_aura') {
    if (ownCorr === 0) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
        (state.regions[r]?.corruptionTokens[power] ?? 0) > 0,
      )) return true;
      // 2nd tier (e.g. Round 1 before any Gormen corruption exists): prefer a
      // region where Gormen actually has figures over an empty region.
      if (ownFigs.length === 0) {
        if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
          followersInRegion(state, r).some(f => (f.controlledBy ?? f.power) === power),
        )) return true;
      }
    }
    return false;
  }
  if (action.cardId === 'lasha_hollow_pact') {
    // Hollow Pact (0 PP, magic symbol): zeros enemy figure domination.
    // 0) While Lasha can still summon figures this round, don't blind-fire Hollow
    //    Pact into a region with 0 Lasha figures and no Lasha domination cards
    //    (unless only 1 card slot remains in a region with enemies to deny).
    //    Summon first, or play the 0-PP denial once summoning is done.
    const canStillSummon = legalActions
      ? legalActions.some(a => a.kind === 'summoning_summon_figure')
      : (state.powers[power]?.powerPoints ?? 0) > 0 &&
        (state.powers[power]?.followers.some(
          f => f.regionId === null && (f.class === 'cultist' || (state.powers[power]?.powerPoints ?? 0) >= 2),
        ) ?? false);
    if (ownFigs.length === 0 && canStillSummon) {
      const hasOwnCardDom = region.chaosCards.some(c => {
        if (!c || c.playedBy !== power) return false;
        if (c.cardId === 'lasha_sweet_lies') return true;
        return (CHAOS_CARDS.find(d => d.id === c.cardId)?.cost ?? 0) > 0;
      });
      if (!hasOwnCardDom && (enemyFigs.length === 0 || cardSlotsAvailable(state, action.toRegion) >= 2)) {
        return true;
      }
    }
    // 1) Prefer regions where BOTH Lasha and enemies have figures (swings dom to Lasha).
    // 2) Otherwise prefer enemyFigs > 0 while avoiding gifting Tenzen a magic symbol
    //    (regions with Tenzen figures, Chaos Stones, or existing magic symbols).
    const feedsTenzenMagic = (r: RegionId): boolean => {
      const rg = state.regions[r];
      if (!rg) return false;
      if (rg.tokens.includes('chaos_stone')) return true;
      if (rg.chaosCards.some(c => c !== null && CHAOS_CARDS.some(d => d.id === c.cardId && d.hasMagicSymbol))) return true;
      return followersInRegion(state, r).some(f => !f.tipped && (f.controlledBy ?? f.power) === 'tenzen');
    };
    const hasOwnAndEnemy = (r: RegionId): boolean => {
      const figs = followersInRegion(state, r);
      return figs.some(f => !f.tipped && (f.controlledBy ?? f.power) === power) &&
        figs.some(f => !f.tipped && (f.controlledBy ?? f.power) !== power);
    };
    const hasEnemyOnlySafe = (r: RegionId): boolean =>
      !feedsTenzenMagic(r) &&
      followersInRegion(state, r).some(f => !f.tipped && (f.controlledBy ?? f.power) !== power);

    const ownAndEnemyHere = ownFigs.length > 0 && enemyFigs.length > 0;
    if (!ownAndEnemyHere) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, hasOwnAndEnemy)) return true;
      if (enemyFigs.length === 0) {
        if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, hasEnemyOnlySafe)) return true;
        if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
          followersInRegion(state, r).some(f => (f.controlledBy ?? f.power) !== power),
        )) return true;
        if (feedsTenzenMagic(action.toRegion) &&
            canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r => !feedsTenzenMagic(r))) {
          return true;
        }
      } else if (feedsTenzenMagic(action.toRegion)) {
        if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, hasEnemyOnlySafe)) return true;
      }
    }
    return false;
  }
  if (action.cardId === 'lasha_depraved_infiltration') {
    // 0-cost corruption token (no DAC): avoid sprinkling onto a completely cold
    // region (0 Lasha figs, 0 Lasha corr, <2 total corr) while Lasha can still
    // summon figures first, or when an active region exists.
    const totCorrHere = Object.values(region.corruptionTokens).reduce((s, v) => s + v, 0);
    if (ownFigs.length === 0 && ownCorr === 0 && totCorrHere < 2) {
      const canStillSummon = legalActions
        ? legalActions.some(a => a.kind === 'summoning_summon_figure')
        : (state.powers[power]?.powerPoints ?? 0) > 0 &&
          (state.powers[power]?.followers.some(
            f => f.regionId === null && (f.class === 'cultist' || (state.powers[power]?.powerPoints ?? 0) >= 2),
          ) ?? false);
      if (canStillSummon) return true;
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r => {
        const reg = state.regions[r];
        if (!reg) return false;
        const ch = reg.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
        if (!ch && reg.chaosCards.some(c => c !== null && c.cardId === 'xarm_war_cry')) return false;
        const rc = Object.values(reg.corruptionTokens).reduce((s, v) => s + v, 0);
        return (reg.corruptionTokens[power] ?? 0) > 0 || rc >= 2 ||
          followersInRegion(state, r).some(f => (f.controlledBy ?? f.power) === power);
      })) return true;
    }
    return false;
  }
  if (action.cardId === 'lasha_debauched_royalty') {
    // 3 PP printed, 0 PP when region has >=3 total corruption tokens (without Changer of Fate).
    // 1) When a free (>=3 corruption) region is available, prune 3-PP regions so MCTS
    //    doesn't waste visits on paying 3 PP for +3 dom.
    // 2) Among free regions, prefer regions where Lasha has figures over empty ones.
    // 3) Avoid dumping free +3 dom into an ownF=0 region where a single opponent
    //    already has >=4 figures (unless Hollow Pact is active here) while Lasha still
    //    has PP to summon first or another non-hopeless free region exists.
    const costHere = getCardCost(state, power, action.cardId, action.toRegion);
    if (costHere > 0) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
        getCardCost(state, power, action.cardId, r) === 0,
      )) return true;
    } else if (ownFigs.length === 0) {
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
        getCardCost(state, power, action.cardId, r) === 0 &&
        followersInRegion(state, r).some(f => (f.controlledBy ?? f.power) === power),
      )) return true;
      const changer = region.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
      const hasHollowPact = !changer && region.chaosCards.some(c => c !== null && c.cardId === 'lasha_hollow_pact');
      if (!hasHollowPact) {
        let maxOppFigs = 0;
        for (const op of state.activePowers) {
          if (op === power) continue;
          const cnt = enemyFigs.filter(f => !f.tipped && (f.controlledBy ?? f.power) === op).length;
          if (cnt > maxOppFigs) maxOppFigs = cnt;
        }
        if (maxOppFigs >= 4 && (state.powers[power]?.powerPoints ?? 0) > 0) {
          return true;
        }
      }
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

    // Shimmer (2 PP, magic symbol): blocks 1 enemy cultist per opponent from
    // placing corruption. Prune when 0 enemy cultists are present unless it
    // immediately triggers Fractals (reserve warrior) or completes a 2+ magic
    // symbol DAC alongside own figures.
    case 'tenzen_shimmer': {
      if (enemyCultists.length > 0) return false;
      const hasFractals = state.powers['tenzen']?.upgradesInPlay.includes('tenzen_fractals_up') ?? false;
      const hasReserveWarrior = hasFractals && (state.powers['tenzen']?.followers.some(
        f => f.class === 'warrior' && f.regionId === null,
      ) ?? false);
      if (hasReserveWarrior) return false;
      const hasMagicOrStone = region.tokens.includes('chaos_stone') ||
        region.chaosCards.some(c => c !== null && CHAOS_CARDS.some(def => def.id === c.cardId && def.hasMagicSymbol));
      return !(ownFigs.length > 0 && hasMagicOrStone);
    }

    // Need own figures present
    case 'xarm_the_red_throne':
      return ownFigs.length === 0;

    // Vile Consumption (2 PP): removes all Gormen figures at end of corruption
    // phase and places 1 corruption per 2 figures removed. Pointless with 0 figs,
    // or with only 1 fig when Gormen cannot afford to summon a 2nd fig here
    // (would pay 2 PP to destroy its own figure for 0 corruption).
    case 'gormen_vile_consumption': {
      if (ownFigs.length >= 2) return false;
      if (ownFigs.length === 0) return true;
      const cardCost = getCardCost(state, power, action.cardId, action.toRegion);
      const remPP = (state.powers[power]?.powerPoints ?? 0) - cardCost;
      const changer = region.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
      const stasisTax = changer ? 0 : 2 * region.chaosCards.filter(c => c !== null && c.cardId === 'tenzen_stasis_web').length;
      return remPP < 1 + stasisTax;
    }

    // Death's Perfume (3 PP): if Gormen dominates, place 2 corruption here.
    // Pointless when War Cry blocks corruption, or when Gormen has 0 figures,
    // 0 remaining PP to summon, and cannot solo-dominate with card cost alone.
    case 'gormen_deaths_perfume': {
      const changer = region.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
      if (!changer && region.chaosCards.some(c => c !== null && c.cardId === 'xarm_war_cry')) return true;
      if (ownFigs.length === 0) {
        const cardCost = getCardCost(state, power, action.cardId, action.toRegion);
        const remPP = (state.powers[power]?.powerPoints ?? 0) - cardCost;
        if (remPP <= 0) {
          const ratmen = region.tokens.filter(t => t === 'ratmen').length;
          const resistance = region.baseValue - ratmen;
          const existingOwnCardDom = region.chaosCards.reduce((sum, c) => {
            if (!c || c.playedBy !== power) return sum;
            const def = CHAOS_CARDS.find(d => d.id === c.cardId);
            return sum + (def?.cost ?? 0);
          }, 0);
          if (existingOwnCardDom + 3 <= resistance) return true;
        }
      }
      return false;
    }

    // Need enemy figures present (any class)
    case 'xarm_carnage_trap':
    case 'tenzen_the_meddling_of_rats':
      return enemyFigs.length === 0;

    // Ritual Death (1 PP) & Bloody Rebirth (2 PP): pointless when battle is
    // suppressed, no enemy figures exist, or Xarm neither has an attacker here
    // (nor War Frenzy for Ritual Death) nor enough remaining PP to summon one.
    case 'xarm_ritual_death':
    case 'xarm_bloody_rebirth': {
      if (enemyFigs.length === 0) return true;
      if (isWorldCardActive(state, 'electors_sue_for_peace') && region.tokens.includes('event')) return true;
      const changer = region.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
      if (!changer && region.chaosCards.some(c => c !== null && c.cardId === 'lasha_ecstasy')) return true;
      const xarmHeartseekers = state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false;
      const hasXarmAttacker = ownFigs.some(f =>
        !f.tipped && (f.class === 'warrior' || f.class === 'incarnation' || (f.class === 'cultist' && xarmHeartseekers)),
      );
      if (hasXarmAttacker) return false;
      if (action.cardId === 'xarm_ritual_death' && !changer &&
          region.chaosCards.some(c => c !== null && c.cardId === 'xarm_war_frenzy')) {
        return false;
      }
      const cardCost = getCardCost(state, power, action.cardId, action.toRegion);
      const remPP = (state.powers['xarm']?.powerPoints ?? 0) - cardCost;
      const stasisTax = changer ? 0 : 2 * region.chaosCards.filter(c => c !== null && c.cardId === 'tenzen_stasis_web').length;
      const minAtkCost = (xarmHeartseekers ? 1 : 2) + stasisTax;
      return remPP < minAtkCost;
    }

    // War Cry (1 PP): blocks corruption placement this round. Keep it legal
    // whenever enemy corruption layers or corruption cards are present, OR an
    // unpassed opponent could still flash-ruin the region this turn (totCorr + stones >= 6).
    case 'xarm_war_cry': {
      const lashaRavers = state.powers['lasha']?.upgradesInPlay.includes('lasha_ravers_up') ?? false;
      const hasEnemyCorrSource = (r: RegionId): boolean => {
        const reg = state.regions[r];
        if (!reg) return false;
        const ch = reg.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
        if (!ch && reg.chaosCards.some(c => c !== null && (c.cardId === 'gormen_deaths_perfume' || c.cardId === 'gormen_vile_consumption'))) {
          return true;
        }
        return followersInRegion(state, r).some(f => {
          const ctrl = f.controlledBy ?? f.power;
          if (ctrl === power || f.tipped) return false;
          return f.class === 'cultist' || (ctrl === 'lasha' && lashaRavers && f.class === 'warrior' && f.power === 'lasha');
        });
      };
      if (hasEnemyCorrSource(action.toRegion)) return false;
      const anyOpponentCanStillAct = state.activePowers.some(
        p => p !== power && !state.powers[p]!.passedSummoning && (state.powers[p]!.powerPoints > 0 || state.powers[p]!.hand.length > 0),
      );
      if (!anyOpponentCanStillAct) return true;
      const totCorr = Object.values(region.corruptionTokens).reduce((s, v) => s + v, 0);
      const stones = region.tokens.filter(t => t === 'chaos_stone').length;
      if (totCorr + stones >= 6) return false;
      return canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r => hasEnemyCorrSource(r));
    }

    // Pandemic (1 PP): -2 resistance in this region. Avoid playing in a region
    // with 0 Gormen figures when another open region has Gormen figures, or when
    // Gormen has no PP left to summon and cannot win domination there anyway.
    case 'gormen_pandemic': {
      if (ownFigs.length > 0) return false;
      if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r =>
        followersInRegion(state, r, power).length > 0,
      )) return true;
      const cardCost = getCardCost(state, power, action.cardId, action.toRegion);
      const remPP = (state.powers[power]?.powerPoints ?? 0) - cardCost;
      if (remPP <= 0) {
        const ratmen = region.tokens.filter(t => t === 'ratmen').length;
        const reducedRes = region.baseValue - ratmen - 2;
        if (1 <= reducedRes) return true; // solo 1-cost card cannot exceed reduced resistance
        if (enemyFigs.length > 0) return true; // lowering resistance only helps enemy figs dominate
      }
      return false;
    }

    // Need enemy cultists present
    case 'lasha_narcotic_musk':
      return enemyCultists.length === 0;

    // Plane of Ecstasy (2 PP): cancels battle dice in this region. Pointless
    // if fewer than 2 powers have figures here, Electors Sue for Peace already
    // prevents battle here, nobody present can roll any battle dice, or Lasha
    // has 0 figures here and Xarm cannot roll battle dice here either (spending
    // 2 PP just to protect Gormen/Tenzen from each other).
    case 'lasha_ecstasy': {
      if (isWorldCardActive(state, 'electors_sue_for_peace') && region.tokens.includes('event')) return true;
      const powersHere = new Set(allFigs.map(f => f.controlledBy ?? f.power));
      if (powersHere.size < 2) return true;
      const xarmHeartseekers = state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false;
      const changer = region.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
      const hasWarFrenzy = !changer && region.chaosCards.some(c => c !== null && c.cardId === 'xarm_war_frenzy');
      const hasAttacker = allFigs.some(f => {
        if (f.tipped) return false;
        if (f.class === 'warrior' || f.class === 'incarnation') return true;
        return (f.controlledBy ?? f.power) === 'xarm' && f.class === 'cultist' && xarmHeartseekers;
      });
      if (!hasAttacker && !hasWarFrenzy) return true;
      if (ownFigs.length === 0) {
        const xarmAttacksHere = hasWarFrenzy || allFigs.some(f => {
          if (f.tipped || (f.controlledBy ?? f.power) !== 'xarm') return false;
          return f.class === 'warrior' || f.class === 'incarnation' || (f.class === 'cultist' && xarmHeartseekers);
        });
        if (!xarmAttacksHere) return true;
      }
      return false;
    }

    // Rain of Bile (1 PP): +1 defense to Gormen figures in this region.
    // Pointless without Gormen figures present, or if battle is suppressed, or
    // if no opponent can roll any battle dice here.
    case 'gormen_rain_of_bile': {
      if (ownFigs.length === 0) return true;
      if (isWorldCardActive(state, 'electors_sue_for_peace') && region.tokens.includes('event')) return true;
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

    // Sweet Lies (1 PP): +2 dom per Noble or Hero token in region.
    // Prune without Noble/Hero, or when Lasha has 0 figures here and either
    // another open Noble/Hero region has Lasha figures, Lasha already dominates
    // this empty region via an existing Sweet Lies copy, or Lasha has no PP left
    // to summon and cannot solo-dominate this region.
    case 'lasha_sweet_lies': {
      const nobleOrHero = region.tokens.filter(t => t === 'noble' || t === 'hero');
      if (nobleOrHero.length === 0) return true;
      if (ownFigs.length === 0) {
        if (canPlayCardInOtherRegion(state, power, action.cardId, action.toRegion, r => {
          const rg = state.regions[r];
          if (!rg || !rg.tokens.some(t => t === 'noble' || t === 'hero')) return false;
          return followersInRegion(state, r).some(f => (f.controlledBy ?? f.power) === power);
        })) return true;
        const ratmen = region.tokens.filter(t => t === 'ratmen').length;
        const resistance = region.baseValue - ratmen + (isWorldCardActive(state, 'peasant_uprising') ? region.tokens.filter(t => t === 'peasant').length : 0);
        const existingOwnCardDom = region.chaosCards.reduce((sum, c) => {
          if (!c || c.playedBy !== power) return sum;
          const def = CHAOS_CARDS.find(d => d.id === c.cardId);
          return sum + (def?.cost ?? 0);
        }, 0);
        const existingSweetCopies = region.chaosCards.filter(c => c !== null && c.cardId === 'lasha_sweet_lies').length;
        // Redundant 2nd Sweet Lies in an empty region where Lasha already exceeds resistance.
        if (enemyFigs.length === 0 && existingSweetCopies > 0 &&
            existingOwnCardDom + existingSweetCopies * 2 * nobleOrHero.length > resistance) {
          return true;
        }
        const cardCost = getCardCost(state, power, action.cardId, action.toRegion);
        const remPP = (state.powers[power]?.powerPoints ?? 0) - cardCost;
        const soloDom = existingOwnCardDom + 1 + (existingSweetCopies + 1) * 2 * nobleOrHero.length;
        if (remPP <= 0) {
          if (soloDom <= resistance) return true;
        } else if (soloDom <= resistance && cardSlotsAvailable(state, action.toRegion) >= 2) {
          // Don't spend 1 PP on Sweet Lies into a wide-open empty region that
          // it cannot solo-dominate while Lasha can still summon a figure first.
          const canStillSummon = legalActions
            ? legalActions.some(a => a.kind === 'summoning_summon_figure')
            : (state.powers[power]?.followers.some(
                f => f.regionId === null && (f.class === 'cultist' || (state.powers[power]?.powerPoints ?? 0) >= 2),
              ) ?? false);
          if (canStillSummon) return true;
        }
      }
      return false;
    }

    // Hidden Influence (1 PP): block Peasant-only regions unless Peasant Uprising
    // or Plunged into Chaos makes Peasants relevant AND the Peasant actually affects
    // a contested region (own figures here for Peasant Uprising, or enemy attacker
    // here / own attacker on board for Plunged into Chaos). For Noble-only regions
    // (no Hero, Peasants irrelevant), require at least one useful non-ruined
    // destination so Lasha doesn't pay 1 PP to toss a Noble into an empty/unreachable region.
    case 'lasha_hidden_influence': {
      const raiseMilitia = isWorldCardActive(state, 'peasant_uprising');
      const peasantHarvest = isWorldCardActive(state, 'plunged_into_chaos');
      const hasHero = region.tokens.includes('hero');
      const hasNoble = region.tokens.includes('noble');
      const hasPeasant = region.tokens.includes('peasant');
      if (!hasHero && !hasNoble) {
        if (!hasPeasant || (!raiseMilitia && !peasantHarvest)) return true;
        // Peasant-only region under Peasant Uprising / Plunged into Chaos:
        // only useful if removing the Peasant helps Lasha's figures here,
        // denies an enemy attacker (Plunged into Chaos), or moves it onto a Lasha
        // attacker on the board.
        if (raiseMilitia && ownFigs.length > 0) return false;
        if (peasantHarvest) {
          const xarmHeartseekers = state.powers['xarm']?.upgradesInPlay.includes('xarm_heartseekers_up') ?? false;
          const enemyAttackerHere = enemyFigs.some(f =>
            !f.tipped && (f.class === 'warrior' || f.class === 'incarnation' ||
              ((f.controlledBy ?? f.power) === 'xarm' && f.class === 'cultist' && xarmHeartseekers)),
          );
          if (enemyAttackerHere) return false;
          const lashaHasAttackerOnBoard = (state.powers[power]?.followers ?? []).some(f =>
            f.regionId !== null && f.regionId !== action.toRegion && !f.tipped &&
            (!f.controlledBy || f.controlledBy === power) &&
            (f.class === 'warrior' || f.class === 'incarnation'),
          );
          if (lashaHasAttackerOnBoard) return false;
        }
        return true;
      }
      if (hasHero) return false; // moving a Hero onto enemies is always potentially useful
      // Don't spend 1 PP on Hidden Influence in a sole-Noble region where Lasha already
      // played active Sweet Lies (moving the sole Noble destroys Sweet Lies' +2 dom).
      const nhCount = region.tokens.filter(t => t === 'noble' || t === 'hero').length;
      const changerHere = region.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
      if (nhCount === 1 && !changerHere && region.chaosCards.some(c => c !== null && c.cardId === 'lasha_sweet_lies')) {
        return true;
      }
      const cardCost = getCardCost(state, power, action.cardId, action.toRegion);
      const remPP = (state.powers[power]?.powerPoints ?? 0) - cardCost;
      const lashaOccupied = new Set<RegionId>();
      for (const f of state.powers[power]?.followers ?? []) {
        if (f.regionId !== null && (!f.controlledBy || f.controlledBy === power)) lashaOccupied.add(f.regionId);
      }
      const hasUsefulDest = ALL_REGIONS.some(r => {
        if (r === action.toRegion) return false;
        const rg = state.regions[r];
        if (!rg || rg.ruinationCardIndex !== null) return false;
        const ch = rg.chaosCards.some(c => c !== null && c.cardId === 'tenzen_changer_of_fate');
        if (!ch && rg.chaosCards.some(c => c !== null && c.cardId === 'xarm_war_cry')) return false;
        const destHasNH = rg.tokens.some(t => t === 'noble' || t === 'hero');
        if (destHasNH) {
          return rg.chaosCards.some(c => c !== null && c.cardId === 'lasha_sweet_lies');
        }
        if (lashaOccupied.has(r)) return true;
        if (remPP >= 1) {
          if (lashaOccupied.size === 0) return true;
          return (ADJACENCY[r] ?? []).some(nb => lashaOccupied.has(nb));
        }
        return false;
      });
      return !hasUsefulDest;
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

  // Electors Sue for Peace world card: no battles in regions with event tokens.
  const hasDiplomacy = state.worldTrack.slot1 === 'electors_sue_for_peace'
    || state.worldTrack.slot2 === 'electors_sue_for_peace';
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

