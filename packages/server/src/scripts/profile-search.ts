/**
 * Profile a single MCTS search, with the option to skip profiling the
 * first N iters (so we focus on the "slow tail" of late iters).
 *
 * Usage:
 *   pnpm tsx packages/server/src/scripts/profile-search.ts \
 *     [--seed 9999] [--iters 5000] [--skip 2500] [--out /tmp/search.cpuprofile]
 *
 * Skips `skip` iters with profiler off, then turns it on for the rest.
 */

import { Session } from 'node:inspector/promises';
import * as fs from 'node:fs';
import {
  createInitialState, autoAdvance, applyAction, GameLog, getLegalActions,
  enumerateBattleHitStrategies, makeRng, sampleLegalSummoningAction,
  type GameState, type Action, type Power,
} from '@ruin/engine';
import {
  runMcts, runMctsWithStats, greedyAction,
} from '@ruin/ai';
import { loadLearnedModelIfPresent } from './load-model.js';

loadLearnedModelIfPresent();

function getArg(flag: string, def: string): string {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1]! : def;
}
const seed = parseInt(getArg('--seed', '9999'), 10);
const itersTotal = parseInt(getArg('--iters', '5000'), 10);
const skip = parseInt(getArg('--skip', '0'), 10);
const outPath = getArg('--out', '/tmp/search.cpuprofile');

// Drive an AI-vs-AI game for a few rounds to land in a mid-tree state where
// MCTS has interesting branching. Tenzen waiting on summoning_action is the
// most expensive case (1024/256 model + many legal actions).
async function setupState(): Promise<{ state: GameState; power: Power }> {
  const POWERS: Power[] = ['xarm', 'gormen', 'tenzen', 'lasha'];
  let { state } = autoAdvance({
    state: createInitialState({
      gameId: 'profile',
      activePowers: POWERS,
      playerTypes: Object.fromEntries(POWERS.map(p => [p, 'ai'])) as any,
      seed,
    }),
    log: new GameLog(),
  });

  // Walk forward until we hit round 4 with a tenzen summoning decision.
  // Use cheap MCTS (250 iters, 100ms cap) so setup is fast.
  let actions = 0;
  while (
    state.winners === null
    && state.phase !== 'completed'
    && actions < 600
    && !(state.round >= 4 && state.pendingAction?.actionKind === 'summoning_action' && state.pendingAction.waitingFor === 'tenzen')
  ) {
    const pending = state.pendingAction;
    if (!pending) break;
    let action: Action;
    try {
      const stats = runMctsWithStats(state, pending.waitingFor, { iterations: 250, timeMs: 1000 });
      action = stats.action;
    } catch {
      break;
    }
    state = applyAction(state, action).state;
    actions++;
  }
  if (!state.pendingAction) throw new Error(`No pending action after setup (round ${state.round}, phase ${state.phase})`);
  return { state, power: state.pendingAction.waitingFor };
}

(async () => {
  const { state, power } = await setupState();
  console.log(`Setup state: round=${state.round}  phase=${state.phase}  power=${power}  actionKind=${state.pendingAction!.actionKind}`);
  console.log(`Profiling ${itersTotal} iters; skip-warmup ${skip} iters\n`);

  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Profiler.setSamplingInterval', { interval: 100 }); // 100µs = 10kHz

  // Warmup phase (no profile): run `skip` iters first to fill the tree.
  if (skip > 0) {
    const t0 = Date.now();
    runMcts(state, power, { iterations: skip, timeMs: 60000 });
    console.log(`Warmup ${skip} iters: ${Date.now() - t0}ms (no profile)`);
  }

  // Profiled phase: run remaining iters with profiler on.
  const remaining = itersTotal - skip;
  await session.post('Profiler.start');
  const t1 = Date.now();
  runMcts(state, power, { iterations: remaining, timeMs: 60000 });
  const elapsed = Date.now() - t1;
  const result = await session.post('Profiler.stop');
  console.log(`Profiled ${remaining} iters: ${elapsed}ms (${(elapsed / remaining * 1000).toFixed(1)}µs/iter)`);

  fs.writeFileSync(outPath, JSON.stringify(result.profile));
  console.log(`Wrote ${outPath}`);
  process.exit(0);
})();
