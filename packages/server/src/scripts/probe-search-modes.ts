/**
 * Step 4 low-scale search benchmark: compare K=4 split trees, K=2 split trees,
 * and shared-tree SO-IS-MCTS at the same 1000-iter budget against a deep
 * reference search (4000 iters, K=8), measuring ref-agreement, tree depth,
 * and wall-clock latency.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInitialState, applyAction, autoAdvance, GameLog, type Power, type Action } from '@ruin/engine';
import { runMcts, probeMctsSearch, greedyAction, loadModelForPower, type ModelJson } from '@ruin/ai';

const ALL: Power[] = ['xarm', 'gormen', 'tenzen', 'lasha'];
const dataDir = path.resolve('packages/ai/data');
for (const p of ALL) {
  loadModelForPower(p, JSON.parse(fs.readFileSync(path.join(dataDir, `model_${p}.json`), 'utf-8')) as ModelJson);
}

const key = (a: Action) => JSON.stringify(a);
const stats: Record<string, { n: number; matchRef: number; maxDepthSum: number; avgDepthSum: number; msSum: number; klSum: number }> = {
  k4_1000:     { n: 0, matchRef: 0, maxDepthSum: 0, avgDepthSum: 0, msSum: 0, klSum: 0 },
  k2_1000:     { n: 0, matchRef: 0, maxDepthSum: 0, avgDepthSum: 0, msSum: 0, klSum: 0 },
  ismcts_1000: { n: 0, matchRef: 0, maxDepthSum: 0, avgDepthSum: 0, msSum: 0, klSum: 0 },
};

let sampled = 0;
const targetSamples = parseInt(process.argv[2] ?? '32', 10);

for (let seed = 880001; seed <= 880020 && sampled < targetSamples; seed++) {
  let { state } = autoAdvance({
    state: createInitialState({
      gameId: `p-${seed}`,
      activePowers: ALL,
      playerTypes: { xarm: 'ai', gormen: 'ai', tenzen: 'ai', lasha: 'ai' },
      seed,
    }),
    log: new GameLog(),
  });
  let ply = 0;
  while (state.winners === null && state.phase !== 'completed' && ply < 400 && sampled < targetSamples) {
    const pending = state.pendingAction;
    if (!pending) break;
    const who = pending.waitingFor;
    if (pending.actionKind === 'summoning_action' && ply % 5 === 2 && state.powers[who].powerPoints >= 2) {
      const ref = probeMctsSearch(state, who, { iterations: 4000, timeMs: 60000, determinizations: 8, rolloutDepth: -1 });
      if (ref.rootLegalActions >= 5) {
        const refKey = key(ref.action);
        const arms: Array<[string, Parameters<typeof probeMctsSearch>[2]]> = [
          ['k4_1000',     { iterations: 1000, timeMs: 60000, determinizations: 4, rolloutDepth: -1 }],
          ['k2_1000',     { iterations: 1000, timeMs: 60000, determinizations: 2, rolloutDepth: -1 }],
          ['ismcts_1000', { iterations: 1000, timeMs: 60000, sharedTreeDeterminize: true, rolloutDepth: -1 }],
        ];
        for (const [name, opts] of arms) {
          const r = probeMctsSearch(state, who, opts);
          const s = stats[name]!;
          s.n++;
          if (key(r.action) === refKey) s.matchRef++;
          s.maxDepthSum += r.maxDepth;
          s.avgDepthSum += r.avgLeafDepth;
          s.msSum += r.timeMs;
          if (Number.isFinite(r.klVisitToPrior)) s.klSum += r.klVisitToPrior;
        }
        sampled++;
      }
      state = applyAction(state, ref.action).state;
    } else if (pending.actionKind === 'summoning_action') {
      const a = runMcts(state, who, { iterations: 200, timeMs: 10000, rolloutDepth: -1 });
      state = applyAction(state, a).state;
    } else {
      state = applyAction(state, greedyAction(state, who)).state;
    }
    ply++;
  }
}

console.log(`\nSampled ${sampled} non-trivial summoning decisions (ref = 4000 iters, K=8):`);
for (const [name, s] of Object.entries(stats)) {
  console.log(
    `  ${name.padEnd(12)} | ref-agree: ${s.matchRef}/${s.n} (${(100 * s.matchRef / s.n).toFixed(1)}%)`
    + ` | maxDepth: ${(s.maxDepthSum / s.n).toFixed(2)}`
    + ` | avgLeafDepth: ${(s.avgDepthSum / s.n).toFixed(2)}`
    + ` | KL(v||p): ${(s.klSum / s.n).toFixed(3)}`
    + ` | avgMs: ${(s.msSum / s.n).toFixed(0)}ms`,
  );
}
