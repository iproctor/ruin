/**
 * Shared bootstrap: if packages/ai/data/model.json exists, load it into the
 * AI package so evaluateState uses the learned evaluator. Otherwise silently
 * do nothing (hand-tuned evaluator remains active).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Mlp, loadModel, loadModelForPower, type ModelJson } from '@ruin/ai';
import type { Power } from '@ruin/engine';

const ALL_POWERS: Power[] = ['xarm', 'gormen', 'tenzen', 'lasha'];

/** Walk up from this file's directory until we find packages/ai/data containing
 *  either model.json or any model_<power>.json, so scripts work regardless of CWD. */
function findRepoDataDir(): string | null {
  let dir: string;
  try {
    dir = path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return null;
  }
  for (let i = 0; i < 8; i++) {
    const candidateDir = path.join(dir, 'packages/ai/data');
    if (
      fs.existsSync(path.join(candidateDir, 'model.json')) ||
      ALL_POWERS.some(p => fs.existsSync(path.join(candidateDir, `model_${p}.json`)))
    ) {
      return candidateDir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function loadLearnedModelIfPresent(explicitPath?: string): boolean {
  if (explicitPath) {
    const p = path.resolve(explicitPath);
    if (!fs.existsSync(p)) {
      throw new Error(`[ai] model not found: ${explicitPath}`);
    }
    const j = JSON.parse(fs.readFileSync(p, 'utf-8')) as ModelJson;
    if (Mlp.isBundle(j)) {
      const bundle = Mlp.fromBundle(j);
      let first = true;
      for (const [power] of bundle) {
        if (first) { loadModel(j.models[power]!); first = false; }
        loadModelForPower(power as Power, j.models[power]!);
      }
      console.log(`[ai] loaded v5 per-power bundle: ${p} (${bundle.size} powers)`);
    } else {
      loadModel(j);
      console.log(`[ai] loaded learned model: ${p}`);
    }
    return true;
  }

  const repoDir = findRepoDataDir();
  const candidateDirs = [
    path.resolve('packages/ai/data'),
    path.resolve(process.cwd(), 'packages/ai/data'),
    ...(repoDir ? [repoDir] : []),
  ];
  for (const dir of candidateDirs) {
    const modelPath = path.join(dir, 'model.json');
    const hasShared = fs.existsSync(modelPath);
    const hasPerPower = ALL_POWERS.some(p => fs.existsSync(path.join(dir, `model_${p}.json`)));
    if (!hasShared && !hasPerPower) continue;

    if (hasShared) {
      const j = JSON.parse(fs.readFileSync(modelPath, 'utf-8')) as ModelJson;
      if (Mlp.isBundle(j)) {
        const bundle = Mlp.fromBundle(j);
        let first = true;
        for (const [power] of bundle) {
          if (first) { loadModel(j.models[power]!); first = false; }
          loadModelForPower(power as Power, j.models[power]!);
        }
        console.log(`[ai] loaded v5 per-power bundle: ${modelPath} (${bundle.size} powers)`);
      } else {
        loadModel(j);
        console.log(`[ai] loaded learned model: ${modelPath}`);
      }
    }
    for (const power of ALL_POWERS) {
      const ppath = path.join(dir, `model_${power}.json`);
      if (fs.existsSync(ppath)) {
        const pj = JSON.parse(fs.readFileSync(ppath, 'utf-8')) as ModelJson;
        loadModelForPower(power, pj);
        console.log(`[ai] per-power model for ${power}: ${ppath}`);
      }
    }
    return true;
  }
  return false;
}
