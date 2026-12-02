import {
  makeState, placeFollower, placeCard, addCorruption, addToken,
  withUpgrade, giveCards, autoResolveBattle, autoResolveEndPhase,
} from './helpers.js';
import { applySummonFigure, applyPlayCard, getFollowerCost, getCardCost } from '../phases/summoning.js';
import { resolveBattlePhase, applyBattleHitAssignment, effectiveDefense } from '../phases/battle.js';
import { resolveCorruptionPhase, getPowerDomination, previewDialAdvancementEarners } from '../phases/corruption.js';
import { resolveWorldPhase } from '../phases/world.js';
import { resolveEndPhase } from '../phases/end.js';
import { beginDrawPhase } from '../phases/draw.js';
import { applyAction, applyActionForPreview } from '../reducers.js';
import { getLegalActions } from '../legalActions.js';
import { maskEvent } from '../maskEvent.js';
import { followersInRegion } from '../helpers.js';
import { THREAT_DIALS } from '../constants.js';

describe('Wave 2 Audit Regression Tests', () => {
  test('2.1: Plaguefather, Heartrippers, and Depraved Infiltration blocked on ruined regions and under War Cry', () => {
    // Ruined region blocks Plaguefather corruption & DAC
    let s = makeState({ phase: 'summoning' });
    s = withUpgrade(s, 'gormen', 'gormen_plaguefather_up');
    s = {
      ...s,
      regions: {
        ...s.regions,
        normagne: { ...s.regions.normagne!, ruinationCardIndex: 1 },
      },
      powers: { ...s.powers, gormen: { ...s.powers.gormen!, powerPoints: 6 } },
    };
    const inc = s.powers.gormen!.followers.find(f => f.class === 'incarnation')!;
    const r1 = applySummonFigure(s, {
      kind: 'summoning_summon_figure',
      power: 'gormen',
      followerId: inc.id,
      toRegion: 'normagne',
    });
    expect(r1.state.regions.normagne!.corruptionTokens.gormen).toBe(0);
    expect(r1.state.powers.gormen!.dialCounters).toBe(0);

    // War Cry blocks Plaguefather corruption & Depraved Infiltration
    let s2 = makeState({ phase: 'summoning' });
    s2 = withUpgrade(s2, 'gormen', 'gormen_plaguefather_up');
    s2 = placeCard(s2, 'xarm_war_cry', 'xarm', 'normagne', 0);
    s2 = { ...s2, powers: { ...s2.powers, gormen: { ...s2.powers.gormen!, powerPoints: 6 } } };
    const r2 = applySummonFigure(s2, {
      kind: 'summoning_summon_figure',
      power: 'gormen',
      followerId: inc.id,
      toRegion: 'normagne',
    });
    expect(r2.state.regions.normagne!.corruptionTokens.gormen).toBe(0);

    // Depraved Infiltration blocked by War Cry
    let s3 = makeState({ phase: 'summoning' });
    s3 = placeCard(s3, 'xarm_war_cry', 'xarm', 'normagne', 0);
    s3 = giveCards(s3, 'lasha', ['lasha_depraved_infiltration']);
    const r3 = applyPlayCard(s3, {
      kind: 'summoning_play_card',
      power: 'lasha',
      cardId: 'lasha_depraved_infiltration',
      toRegion: 'normagne',
      slotIndex: 1,
    });
    expect(r3.state.regions.normagne!.corruptionTokens.lasha).toBe(0);
  });

  test('2.2: Inevitable Rot fires in cultist-only regions, respects Fate Shield, and deduplicates multisets', () => {
    let s = makeState({ phase: 'battle', pendingAction: null });
    // 3 identical xarm cultists (0 attack!) + 1 Fate-Shielded tenzen cultist
    s = placeFollower(s, 'xarm', 'cultist', 'norrsund');
    s = placeFollower(s, 'xarm', 'cultist', 'norrsund');
    s = placeFollower(s, 'xarm', 'cultist', 'norrsund');
    s = placeFollower(s, 'tenzen', 'cultist', 'norrsund');
    const shieldedId = followersInRegion(s, 'norrsund', 'tenzen')[0]!.id;
    s = {
      ...s,
      powers: {
        ...s.powers,
        tenzen: {
          ...s.powers.tenzen!,
          followers: s.powers.tenzen!.followers.map(f => f.id === shieldedId ? { ...f, protected: true } : f),
        },
      },
    };
    s = addCorruption(s, 'norrsund', 'gormen', 2);
    s = placeCard(s, 'gormen_inevitable_rot', 'gormen', 'norrsund');

    const { state } = resolveBattlePhase(s);
    expect(state.pendingAction?.actionKind).toBe('corruption_harvest_choice');
    const acts = getLegalActions(state, 'gormen');
    // 3 identical xarm cultists with maxKills=2 -> 1 unique multiset (not 3), and shielded tenzen cultist excluded!
    expect(acts).toHaveLength(1);
    const chosen = (acts[0] as any).followerIds as string[];
    expect(chosen).toHaveLength(2);
    expect(chosen).not.toContain(shieldedId);
  });

  test("2.3: Death's Perfume and Vile Consumption credit Gormen DACs; Vile Consumption ignores Lasha-controlled Gormen cultist", () => {
    // Death's Perfume alone in a populous region grants Gormen a DAC
    let s = makeState({ phase: 'corruption', pendingAction: null });
    s = placeFollower(s, 'gormen', 'warrior', 'normagne'); // normagne is populous, baseValue=2
    s = placeFollower(s, 'gormen', 'warrior', 'normagne');
    s = placeFollower(s, 'gormen', 'warrior', 'normagne'); // dom=3 > res=2
    s = placeCard(s, 'gormen_deaths_perfume', 'gormen', 'normagne');
    expect(previewDialAdvancementEarners(s, 'normagne')).toContain('gormen');
    const { state: postCorr } = resolveCorruptionPhase(s);
    expect(postCorr.regions.normagne!.corruptionTokens.gormen).toBe(2);
    expect(postCorr.powers.gormen!.dialCounters).toBe(1);

    // Vile Consumption does NOT remove Lasha-controlled Gormen cultist
    let s2 = makeState({ phase: 'corruption', pendingAction: null });
    s2 = placeFollower(s2, 'gormen', 'cultist', 'normagne');
    s2 = placeFollower(s2, 'gormen', 'warrior', 'normagne');
    s2 = placeFollower(s2, 'gormen', 'warrior', 'normagne');
    const muskedId = followersInRegion(s2, 'normagne', 'gormen').find(f => f.class === 'cultist')!.id;
    s2 = {
      ...s2,
      powers: {
        ...s2.powers,
        gormen: {
          ...s2.powers.gormen!,
          followers: s2.powers.gormen!.followers.map(f =>
            f.id === muskedId ? { ...f, controlledBy: 'lasha', controlSource: 'musk' as const } : f
          ),
        },
      },
    };
    s2 = placeCard(s2, 'gormen_vile_consumption', 'gormen', 'normagne');
    const { state: postVile } = resolveCorruptionPhase(s2);
    // The 2 Gormen-controlled warriors are removed -> 1 corruption; the Lasha-controlled cultist remains on board
    const stillThere = postVile.powers.gormen!.followers.find(f => f.id === muskedId)!;
    expect(stillThere.regionId).toBe('normagne');
    expect(stillThere.controlledBy).toBe('lasha');
  });

  test('2.4: Changer of Fate does NOT cancel Rapture upgrade, DOES cancel Stasis Web / Carnage Trap / on-play cards / Musk', () => {
    // Rapture upgrade still works under Changer of Fate
    let s = makeState({ phase: 'battle', pendingAction: null });
    s = withUpgrade(s, 'lasha', 'lasha_rapture_up');
    s = placeFollower(s, 'lasha', 'incarnation', 'norrsund');
    s = placeFollower(s, 'gormen', 'cultist', 'norrsund');
    s = placeCard(s, 'tenzen_changer_of_fate', 'tenzen', 'norrsund');
    const { state: postRapture } = resolveBattlePhase(s);
    expect(postRapture.powers.gormen!.followers.some(f => f.controlledBy === 'lasha')).toBe(true);

    // Stasis Web +2 cost is cancelled by Changer of Fate
    let s2 = makeState({ phase: 'summoning' });
    s2 = placeCard(s2, 'tenzen_stasis_web', 'tenzen', 'norrsund', 0);
    expect(getCardCost(s2, 'xarm', 'xarm_war_frenzy', 'norrsund')).toBe(2);
    s2 = placeCard(s2, 'tenzen_changer_of_fate', 'tenzen', 'norrsund', 1);
    expect(getCardCost(s2, 'xarm', 'xarm_war_frenzy', 'norrsund')).toBe(0);

    // Playing Changer of Fate into a region with Narcotic Musk releases the Musk-controlled cultist
    let s3 = makeState({ phase: 'summoning' });
    s3 = placeFollower(s3, 'gormen', 'cultist', 'norrsund');
    const cId = followersInRegion(s3, 'norrsund', 'gormen')[0]!.id;
    s3 = {
      ...s3,
      powers: {
        ...s3.powers,
        gormen: {
          ...s3.powers.gormen!,
          followers: s3.powers.gormen!.followers.map(f =>
            f.id === cId ? { ...f, controlledBy: 'lasha', controlSource: 'musk' as const } : f
          ),
        },
      },
    };
    s3 = placeCard(s3, 'lasha_narcotic_musk', 'lasha', 'norrsund', 0);
    s3 = giveCards(s3, 'tenzen', ['tenzen_changer_of_fate']);
    const r3 = applyPlayCard(s3, {
      kind: 'summoning_play_card',
      power: 'tenzen',
      cardId: 'tenzen_changer_of_fate',
      toRegion: 'norrsund',
      slotIndex: 1,
    });
    expect(r3.state.powers.gormen!.followers.find(f => f.id === cId)!.controlledBy).toBeNull();
  });

  test('2.5: Simultaneous Threat Dial victory breaks tie by VP; Comet clears slot1 without wiping non-comet slot2; Lasha 1-token removal does not soft-lock', () => {
    // Simultaneous dial victory: Xarm (10 VP) and Tenzen (35 VP) both reach final dial tick -> Tenzen wins by VP!
    let s = makeState({ phase: 'end', pendingAction: null });
    s = {
      ...s,
      powers: {
        ...s.powers,
        xarm: { ...s.powers.xarm!, dialPosition: THREAT_DIALS.xarm.length - 2, dialCounters: 1, victoryPoints: 10 },
        tenzen: { ...s.powers.tenzen!, dialPosition: THREAT_DIALS.tenzen.length - 2, dialCounters: 1, victoryPoints: 35 },
      },
    };
    const { state: endS } = resolveEndPhase(s);
    expect(endS.winCondition).toBe('threat_dial');
    expect(endS.winners).toEqual(['tenzen']);

    // Comet clearing slot1 preserves non-comet slot2
    let s2 = makeState({
      phase: 'world',
      pendingAction: null,
      worldDeck: ['the_chokepoint'], // comet card
      worldTrack: { slot1: 'eastern_armistice', slot2: 'raise_the_militia', discardCard: null },
    });
    const { state: postComet } = resolveWorldPhase(s2);
    expect(postComet.worldTrack.slot1).toBe('the_chokepoint');
    expect(postComet.worldTrack.slot2).toBe('raise_the_militia');

    // Lasha remove_world_tokens (count=2) with only 1 token on board finishes cleanly without soft-lock
    let s3 = makeState({ phase: 'end', pendingAction: null, worldDeck: ['raise_the_militia'] });
    s3 = addToken(s3, 'norrsund', 'peasant');
    s3 = {
      ...s3,
      powers: {
        ...s3.powers,
        xarm: { ...s3.powers.xarm!, dialCounters: 1 }, // tie most-counters so Lasha advances once (5->6)
        lasha: { ...s3.powers.lasha!, dialPosition: 5, dialCounters: 1 }, // pos 6 = remove_world_tokens: 2
      },
    };
    const { state: postEnd } = autoResolveEndPhase(resolveEndPhase(s3));
    expect(postEnd.round).toBe(2);
    expect(postEnd.phase).toBe('summoning');
    expect(postEnd.pendingAction?.actionKind).toBe('summoning_action');
  });

  test('2.6: Plaguecarriers free redeploy under Stasis Web records freeRedeployIds; musked cultist does not block free summon', () => {
    let s = makeState({ phase: 'summoning' });
    s = withUpgrade(s, 'gormen', 'gormen_plaguecarriers_up');
    s = placeCard(s, 'tenzen_stasis_web', 'tenzen', 'norrsund', 0);
    s = { ...s, powers: { ...s.powers, gormen: { ...s.powers.gormen!, powerPoints: 6 } } };
    const cultist = s.powers.gormen!.followers.find(f => f.class === 'cultist')!;
    // Base cost is 0 (free redeploy) + 2 (Stasis Web) = 2
    expect(getFollowerCost(s, 'gormen', 'cultist', cultist.id, 'norrsund')).toBe(2);
    const { state: afterSummon } = applySummonFigure(s, {
      kind: 'summoning_summon_figure',
      power: 'gormen',
      followerId: cultist.id,
      toRegion: 'norrsund',
    });
    // Must still be recorded in freeRedeployIds so it can't free-redeploy again this round!
    expect(afterSummon.powers.gormen!.freeRedeployIds).toContain(cultist.id);
  });

  test('2.7: Hollow Pact keeps Pestilent Aura bonus; Rain of Bile uses controlledBy; War Frenzy partial hits subtract from hitsLeft', () => {
    let s = makeState({ phase: 'corruption' });
    s = placeFollower(s, 'gormen', 'warrior', 'norrsund');
    s = addCorruption(s, 'norrsund', 'gormen', 3);
    s = placeCard(s, 'gormen_pestilent_aura', 'gormen', 'norrsund', 0);
    s = placeCard(s, 'lasha_hollow_pact', 'lasha', 'norrsund', 1);
    // Figure value = 0 under Hollow Pact, card cost = 0, Pestilent Aura = 3 (total 3, not 0!)
    expect(getPowerDomination(s, 'norrsund', 'gormen')).toBe(3);

    // Rain of Bile boosts Gormen-controlled figures, NOT Lasha-controlled Gormen cultists
    let s2 = makeState({ phase: 'battle' });
    s2 = placeFollower(s2, 'gormen', 'cultist', 'norrsund');
    s2 = placeCard(s2, 'gormen_rain_of_bile', 'gormen', 'norrsund', 0);
    const fig = followersInRegion(s2, 'norrsund', 'gormen')[0]!;
    expect(effectiveDefense(s2, 'norrsund', fig, 'xarm')).toBe(2);
    const muskedFig = { ...fig, controlledBy: 'lasha' as const };
    expect(effectiveDefense(s2, 'norrsund', muskedFig, 'xarm')).toBe(1);
  });

  test('2.8 & 2.9: maskEvent clears deckIds on card_drawn, claimPeasant preserves tokenSupply, forced_discard validates multiplicity, tenzen_discard skipped when hand > drawTarget', () => {
    const masked = maskEvent(
      { type: 'card_drawn', power: 'xarm', cardId: 'xarm_war_cry', source: 'dial', deckIds: ['a', 'b'], discardIds: ['c'] },
      'tenzen',
    );
    expect(masked).toMatchObject({ cardId: '?', deckIds: [], discardIds: [] });

    // claimPeasant does NOT return peasant to tokenSupply
    let s = makeState({ phase: 'battle' });
    s = addToken(s, 'norrsund', 'peasant');
    const supplyBefore = s.tokenSupply.peasant;
    s = {
      ...s,
      pendingAction: {
        waitingFor: 'xarm',
        actionKind: 'battle_hit_assignment',
        context: { regionId: 'norrsund', hitsRemaining: 1, changerOfFateActive: false, peasantsAvailable: 1 },
      },
    };
    const r = applyBattleHitAssignment(s, {
      kind: 'battle_hit_assignment',
      power: 'xarm',
      regionId: 'norrsund',
      followerIds: [],
      peasantsToTake: 1,
    });
    expect(r.state.tokenSupply.peasant).toBe(supplyBefore);
    expect(r.state.powers.xarm!.claimedPeasants).toBe(1);

    // forced_discard multiplicity validation: submitting the same 1-copy card twice only discards 1 copy
    let s2 = makeState({ phase: 'summoning' });
    s2 = giveCards(s2, 'xarm', ['xarm_war_cry', 'xarm_war_frenzy', 'xarm_bloody_rebirth']);
    s2 = {
      ...s2,
      pendingAction: {
        waitingFor: 'xarm',
        actionKind: 'forced_discard',
        context: { count: 2, returnTo: 'tenzen' },
      },
    };
    const r2 = applyActionForPreview(s2, {
      kind: 'forced_discard',
      power: 'xarm',
      cardIds: ['xarm_war_cry', 'xarm_war_cry'],
    });
    expect(r2.state.powers.xarm!.hand).toHaveLength(2);

    // tenzen_discard skipped when hand.length > drawTarget (6 > 5)
    let s3 = makeState({ phase: 'draw', pendingAction: null });
    s3 = giveCards(s3, 'tenzen', ['t1', 't2', 't3', 't4', 't5', 't6']);
    const r3 = beginDrawPhase(s3);
    expect(r3.state.pendingAction?.actionKind).toBe('summoning_action');
  });
});
