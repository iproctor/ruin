/**
 * Compact text interface for a human (or Claude) to play one power against the
 * shipped AI. State persists in a JSON file between invocations; every call
 * runs the AI powers until it is the player's decision, then prints events
 * since the last stop, a compact public board, and the player's legal moves as
 * short descriptors. Only public information + the player's own hand is shown.
 *
 *   npx tsx packages/server/src/scripts/play.ts new <seed> [--me tenzen]
 *   npx tsx packages/server/src/scripts/play.ts act "S c alm" "C Teleport nmg" ...
 *   npx tsx packages/server/src/scripts/play.ts info        # card texts (hand + world track)
 *
 * Descriptors: S <c|w|i> <reg>[<src]  summon (from reserve / from board region)
 *              C <Card> <reg>[ ...]    play card (on-play choice appended when pre-bundled)
 *              P                       pass
 *              other decisions are listed with their own descriptors.
 * Battle hit assignment and forced discards for the player are auto-chosen
 * with the AI's 1-ply greedy rule (mechanical choices).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createInitialState, applyAction, autoAdvance, GameLog, getLegalActions,
  enumerateBattleHitStrategies, getPowerDomination, getRegionResistance, followersInRegion,
  CARD_BY_ID, WORLD_CARD_BY_ID, UPGRADE_BY_ID, REGION_ORDER, THREAT_DIALS,
  type GameState, type Action, type Power, type RegionId,
} from '@ruin/engine';
import { runMcts, greedyAction, loadModelForPower, type ModelJson } from '@ruin/ai';

const ALL: Power[] = ['xarm', 'gormen', 'tenzen', 'lasha'];
const RA: Record<string, string> = {
  norrsund: 'nor', talvimaa: 'tal', volensk: 'vol', mittelreich: 'mit', normagne: 'nmg',
  almerida: 'alm', toscavar: 'tos', pelascos: 'pel', the_barrens: 'bar',
};
const PI: Record<Power, string> = { xarm: 'X', gormen: 'G', tenzen: 'T', lasha: 'L' };
const DIR = process.env.RUIN_PLAY_DIR ?? '/tmp/ruin_play';
const FILE = path.join(DIR, 'game.json');
const MODEL_DIR = path.resolve(process.env.RUIN_MODEL_DIR ?? 'packages/ai/data');
const AI_ITERS = parseInt(process.env.RUIN_AI_ITERS ?? '1000', 10);
const SUB = new Set(['battle_hit_assignment', 'tenzen_discard', 'dial_place_token', 'dial_remove_corruption',
  'dial_remove_world_token', 'upgrade_choice', 'world_choice', 'hero_removal', 'corruption_harvest_choice', 'card_on_play_choice']);
const AUTO_FOR_ME = new Set(['battle_hit_assignment', 'forced_discard']);

interface Saved { me: Power; seed: number; state: GameState; pendingEvents: string[] }

function fig(s: GameState, id: string): string {
  for (const p of ALL) {
    const f = s.powers[p].followers.find(x => x.id === id);
    if (f) return `${PI[f.power]}${f.class[0]}${f.regionId ? '@' + RA[f.regionId] : ''}`;
  }
  return id;
}

function payload(s: GameState, ch: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(ch)) {
    if (k === 'followerId' && typeof v === 'string') parts.push(fig(s, v));
    else if (k === 'followerIds' && Array.isArray(v)) parts.push(v.map(x => fig(s, String(x))).join('+'));
    else if (k === 'toRegion' || k === 'regionId' || k === 'fromRegion') parts.push(`${k === 'fromRegion' ? 'from ' : '>'}${RA[String(v)] ?? v}`);
    else if (k === 'targetPower') parts.push('@' + v);
    else if (k === 'cardId') parts.push(CARD_BY_ID[String(v)]?.shortName ?? String(v));
    else parts.push(`${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`);
  }
  return parts.join(' ');
}

function describe(s: GameState, a: Action): string {
  switch (a.kind) {
    case 'summoning_summon_figure': {
      const f = ALL.flatMap(p => s.powers[p].followers).find(x => x.id === a.followerId)!;
      const own = f.power === a.power ? '' : f.power[0]!.toUpperCase();
      return `S ${own}${f.class[0]} ${RA[a.toRegion]}${f.regionId ? '<' + RA[f.regionId] : ''}${a.carry ? ' +cs' : ''}`;
    }
    case 'summoning_play_card':
      return `C ${CARD_BY_ID[a.cardId]?.shortName ?? a.cardId} ${RA[a.toRegion]}${a.onPlayChoice ? ' ' + payload(s, a.onPlayChoice) : ''}`;
    case 'summoning_pass': return 'P';
    case 'tenzen_discard': return `D ${a.cardId ? CARD_BY_ID[a.cardId]?.shortName : 'none'}`;
    case 'card_on_play_choice': return `Ch ${payload(s, a.choices)}`;
    case 'dial_place_token': return `T ${RA[a.regionId]}`;
    case 'dial_remove_corruption': return `RC ${RA[a.regionId]} ${a.targetPower}`;
    case 'dial_remove_world_token': return `RW ${RA[a.regionId]}${'tokenType' in a ? ' ' + (a as { tokenType?: string }).tokenType : ''}`;
    case 'upgrade_choice': return `U ${UPGRADE_BY_ID[a.upgradeCardId]?.name ?? a.upgradeCardId}`;
    case 'world_choice': return `W ${payload(s, a.choices)}`;
    case 'hero_removal': return `H ${fig(s, a.followerId)}`;
    case 'world_card_effect': return `WE ${payload(s, a.choices)}`;
    case 'tenzen_apprentice_choice': return a.carry ? 'carry' : 'leave';
    default: return `${a.kind} ${JSON.stringify(a).slice(0, 80)}`;
  }
}

function legal(s: GameState, me: Power): Action[] {
  const raw = s.pendingAction?.actionKind === 'battle_hit_assignment'
    ? enumerateBattleHitStrategies(s, me) : getLegalActions(s, me);
  // No pointless-action filter: it drops magic-symbol / cost cards whose text
  // can't fire, but their cost still adds domination and the symbol still counts.
  return raw;
}

function board(s: GameState, me: Power): string {
  const L: string[] = [];
  const wt = [s.worldTrack.slot1, s.worldTrack.slot2].filter(Boolean).map(id => WORLD_CARD_BY_ID[id!]?.name ?? id);
  L.push(`R${s.round} ${s.phase} | world: ${wt.join(', ') || '-'} | ruined ${s.ruinationCardsUsed}/5 | worldDeck ${s.worldDeck.length}`);
  for (const r of REGION_ORDER as RegionId[]) {
    const reg = s.regions[r];
    if (reg.ruinationCardIndex !== null) {
      const figs = ALL.map(p => { const n = followersInRegion(s, r, p).length; return n ? `${PI[p]}${n}` : ''; }).filter(Boolean).join(' ');
      L.push(`${RA[r]} RUINED ${figs}`); continue;
    }
    let res = reg.resistance; try { res = getRegionResistance(s, r); } catch { /* */ }
    const tok = reg.tokens.length ? ' {' + reg.tokens.map(t => t === 'chaos_stone' ? 'cs' : t).join(',') + '}' : '';
    const cs = reg.tokens.filter(t => t === 'chaos_stone').length;
    const totCor = ALL.reduce((a, p) => a + reg.corruptionTokens[p], 0) + cs;
    const parts: string[] = [];
    for (const p of ALL) {
      const figs = followersInRegion(s, r, p);
      const cards = reg.chaosCards.filter(c => c && c.playedBy === p).map(c => CARD_BY_ID[c!.cardId]?.shortName);
      const cor = reg.corruptionTokens[p];
      if (!figs.length && !cards.length && !cor) continue;
      const cnt = (k: string) => figs.filter(f => f.class === k).length;
      const fs_ = ['cultist', 'warrior', 'incarnation'].map(k => cnt(k) ? `${k[0]}${cnt(k)}` : '').join('');
      let d = 0; try { d = getPowerDomination(s, r, p); } catch { /* */ }
      parts.push(`${PI[p]}:${fs_ || '-'}${cards.length ? '[' + cards.join(',') + ']' : ''}${cor ? ' k' + cor : ''} d${d}`);
    }
    L.push(`${RA[r]} r${res}/cv${reg.conquestValue} cor${totCor}${tok} ${parts.join(' | ')}`);
  }
  L.push(ALL.map(p => {
    const ps = s.powers[p];
    const dial = THREAT_DIALS[p];
    const next = dial[ps.dialPosition + 1];
    const nextS = next ? (typeof next.threat === 'number' ? `${next.threat}` : 'WIN') : '-';
    return `${PI[p]} vp${ps.victoryPoints} thr${ps.threatValue}(${ps.dialPosition}/${dial.length - 1},next ${nextS}) pp${ps.powerPoints} hand${ps.hand.length}${ps.upgradesInPlay.length ? ' up:' + ps.upgradesInPlay.map(u => String(UPGRADE_BY_ID[u]?.name ?? u).split(' ')[0]).join(',') : ''}`;
  }).join(' | '));
  const mine = s.powers[me];
  L.push(`hand: ${mine.hand.map(c => `${CARD_BY_ID[c]?.shortName}(${CARD_BY_ID[c]?.cost})`).join(' ') || '-'} | reserve: ${['cultist', 'warrior', 'incarnation'].map(k => (k[0] ?? '') + mine.followers.filter(f => f.class === k && f.regionId === null).length).join('')}`);
  return L.join('\n');
}

const KEEP = /kills|dominates|places .* corruption|earns DAC|ruin|advances threat|scores .* VP|World card|plays |summons |passes|Hero removes|discard|upgrade|Game over|Winners/i;

function loadModels(): void {
  for (const p of ALL) loadModelForPower(p, JSON.parse(fs.readFileSync(path.join(MODEL_DIR, `model_${p}.json`), 'utf-8')) as ModelJson);
}

function step(sv: Saved, a: Action): void {
  const res = applyAction(sv.state, a);
  sv.state = res.state;
  for (const e of res.log.entries) if (KEEP.test(e) && !/rolls/.test(e)) sv.pendingEvents.push(e);
}

function runUntilMe(sv: Saved): void {
  let guard = 0;
  while (sv.state.winners === null && sv.state.phase !== 'completed' && guard++ < 3000) {
    const pend = sv.state.pendingAction;
    if (!pend) break;
    const who = pend.waitingFor;
    if (who === sv.me && !AUTO_FOR_ME.has(pend.actionKind)) return;
    let a: Action;
    if (who === sv.me) a = greedyAction(sv.state, who);
    else if (pend.actionKind === 'summoning_action' || SUB.has(pend.actionKind)) a = runMcts(sv.state, who, { iterations: AI_ITERS, timeMs: 600000 });
    else a = greedyAction(sv.state, who);
    step(sv, a);
  }
}

function print(sv: Saved): void {
  if (sv.pendingEvents.length) console.log(sv.pendingEvents.map(e => e.replace(/ \(cost (\d+)\)/, '($1)')).join('\n'));
  sv.pendingEvents = [];
  const s = sv.state;
  if (s.winners !== null || s.phase === 'completed') {
    console.log(`GAME OVER winners=${s.winners?.join(',')} (${s.winCondition}) round ${s.round}`);
    console.log(ALL.map(p => `${p} vp${s.powers[p].victoryPoints} thr${s.powers[p].threatValue}`).join(' | '));
    return;
  }
  console.log('---');
  console.log(board(s, sv.me));
  const pend = s.pendingAction!;
  const acts = legal(s, sv.me);
  const seen = new Set<string>();
  const ds = acts.map(a => describe(s, a)).filter(d => (seen.has(d) ? false : (seen.add(d), true)));
  const shown = ds.length > 40 ? [...ds.slice(0, 40), `… (${ds.length} total)`] : ds;
  console.log(`YOUR MOVE (${pend.actionKind}${pend.context && Object.keys(pend.context).length ? ' ' + JSON.stringify(pend.context).slice(0, 120) : ''}): ${shown.join(' | ')}`);
}

function save(sv: Saved): void {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(sv));
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'new') {
  loadModels();
  const seed = parseInt(rest[0] ?? '1', 10);
  const mi = rest.indexOf('--me');
  const me = (mi >= 0 ? rest[mi + 1] : 'tenzen') as Power;
  const { state, log } = autoAdvance({ state: createInitialState({ gameId: `play-${seed}`, activePowers: ALL,
    playerTypes: Object.fromEntries(ALL.map(p => [p, p === me ? 'human' : 'ai'])) as Record<Power, 'ai'>, seed }), log: new GameLog() });
  const sv: Saved = { me, seed, state, pendingEvents: log.entries.filter(e => KEEP.test(e)) };
  runUntilMe(sv); print(sv); save(sv);
} else if (cmd === 'act') {
  loadModels();
  const sv = JSON.parse(fs.readFileSync(FILE, 'utf-8')) as Saved;
  for (const want of rest) {
    if (sv.state.winners !== null) break;
    const pend = sv.state.pendingAction;
    if (!pend || pend.waitingFor !== sv.me) break;
    const acts = legal(sv.state, sv.me);
    const a = acts.find(x => describe(sv.state, x).toLowerCase() === want.trim().toLowerCase());
    if (!a) { sv.pendingEvents.push(`!! no legal move "${want}" — stopped`); break; }
    sv.pendingEvents.push(`> ${want}`);
    step(sv, a);
    runUntilMe(sv);
  }
  print(sv); save(sv);
} else if (cmd === 'info') {
  const sv = JSON.parse(fs.readFileSync(FILE, 'utf-8')) as Saved;
  const s = sv.state;
  for (const c of [...new Set(s.powers[sv.me].hand)]) console.log(`${CARD_BY_ID[c]?.shortName}(${CARD_BY_ID[c]?.cost}${CARD_BY_ID[c]?.hasMagicSymbol ? ',magic' : ''}): ${CARD_BY_ID[c]?.effect}`);
  for (const id of [s.worldTrack.slot1, s.worldTrack.slot2].filter(Boolean)) {
    const w = WORLD_CARD_BY_ID[id!] as unknown as Record<string, unknown>;
    console.log(`WORLD ${w?.name}: ${JSON.stringify(Object.fromEntries(Object.entries(w ?? {}).filter(([k]) => /text|effect|desc/i.test(k))))}`);
  }
} else {
  console.log('usage: play.ts new <seed> [--me tenzen] | act "<move>" ... | info');
}
