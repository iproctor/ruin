/**
 * Compare MCTS at 1k / 3k / 5k iter budgets across many states. Reports
 * max depth, time, and whether the chosen action changed.
 *
 * Walks an AI-vs-AI game forward; at every summoning_action decision point,
 * runs probeMctsSearch at each iter cap on the same state. Same MCTS uses
 * same RNG (state.rngSeed) so 1k/3k/5k results are directly comparable.
 *
 * Usage:
 *   pnpm tsx packages/server/src/scripts/iter-compare.ts \
 *     [--seed 9999] [--probe-power tenzen] [--max-states 20]
 */

import {
  createInitialState, autoAdvance, applyAction, GameLog,
  type GameState, type Action, type Power,
} from '@ruin/engine';
import { runMcts, runMctsWithStats, probeMctsSearch } from '@ruin/ai';
import { loadLearnedModelIfPresent } from './load-model.js';

loadLearnedModelIfPresent();

function getArg(flag: string, def: string): string {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1]! : def;
}
const seed = parseInt(getArg('--seed', '9999'), 10);
const probePower = getArg('--probe-power', '') as Power | '';
const maxStates = parseInt(getArg('--max-states', '20'), 10);

function actionLabel(a: Action): string {
  if (a.kind === 'summoning_pass') return `pass (${a.power})`;
  if (a.kind === 'summoning_summon_figure') return `${a.power} summon→${(a as any).toRegion}/${(a as any).followerId}`;
  if (a.kind === 'summoning_play_card') return `${a.power} play ${(a as any).cardId}→${(a as any).toRegion}`;
  return a.kind;
}

const POWERS: Power[] = ['xarm', 'gormen', 'tenzen', 'lasha'];
let { state } = autoAdvance({
  state: createInitialState({
    gameId: 'iter-compare',
    activePowers: POWERS,
    playerTypes: Object.fromEntries(POWERS.map(p => [p, 'ai'])) as any,
    seed,
  }),
  log: new GameLog(),
});

const caps = [1000, 3000, 5000];
const tableHeader =
  `r${' '}phase${' '.repeat(20)}power${' '} | `
  + caps.map(c => `${c}: depth/ms/action`).join('  | ');
console.log(tableHeader);
console.log('-'.repeat(140));

let probedStates = 0;
let actionsExplored = 0;
const summary = {
  total: 0,
  agree_1_3: 0,
  agree_3_5: 0,
  agree_1_5: 0,
};

while (state.winners === null && state.phase !== 'completed' && actionsExplored < 500) {
  const pending = state.pendingAction;
  if (!pending) break;

  const isSummon = pending.actionKind === 'summoning_action';
  const focusOk = !probePower || pending.waitingFor === probePower;
  const shouldProbe = isSummon && focusOk && probedStates < maxStates;

  let action: Action;
  if (shouldProbe) {
    probedStates++;
    const results: { iters: number; depth: number; ms: number; action: Action }[] = [];
    for (const cap of caps) {
      const t0 = Date.now();
      const probe = probeMctsSearch(state, pending.waitingFor, { iterations: cap, timeMs: 60000 });
      const ms = Date.now() - t0;
      results.push({ iters: cap, depth: probe.maxDepth, ms, action: probe.action });
    }
    const labels = results.map(r => `${r.depth.toString().padStart(2)}/${r.ms.toString().padStart(4)}ms/${actionLabel(r.action).slice(0, 22).padEnd(22)}`);
    const tag = `r${state.round} ${state.phase.padEnd(20).slice(0, 20)} ${pending.waitingFor.padEnd(7)}`;
    console.log(`${tag} | ${labels.join('  | ')}`);

    summary.total++;
    if (JSON.stringify(results[0]!.action) === JSON.stringify(results[1]!.action)) summary.agree_1_3++;
    if (JSON.stringify(results[1]!.action) === JSON.stringify(results[2]!.action)) summary.agree_3_5++;
    if (JSON.stringify(results[0]!.action) === JSON.stringify(results[2]!.action)) summary.agree_1_5++;

    // Use the 5k action to drive the game forward (best effort).
    action = results[2]!.action;
  } else {
    // Cheap action selection — match training (MCTS for summoning, greedy
    // otherwise). Use 1k iters to keep this fast.
    if (isSummon) {
      const stats = runMctsWithStats(state, pending.waitingFor, { iterations: 1000, timeMs: 5000 });
      action = stats.action;
    } else {
      action = runMcts(state, pending.waitingFor, { iterations: 1000, timeMs: 5000 });
    }
  }

  state = applyAction(state, action).state;
  actionsExplored++;
}

console.log(`\nProbed ${summary.total} states.`);
console.log(`  1k → 3k action agreement: ${summary.agree_1_3}/${summary.total} (${(100*summary.agree_1_3/summary.total).toFixed(0)}%)`);
console.log(`  3k → 5k action agreement: ${summary.agree_3_5}/${summary.total} (${(100*summary.agree_3_5/summary.total).toFixed(0)}%)`);
console.log(`  1k → 5k action agreement: ${summary.agree_1_5}/${summary.total} (${(100*summary.agree_1_5/summary.total).toFixed(0)}%)`);
