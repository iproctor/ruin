export { runMcts, runMctsWithStats, probeMctsSearch, MCTS_SUBACTION_KINDS, MCTS_ACTION_KINDS, type MctsStats, type TreeProbeStats, reportMctsStats, _mctsStats } from './mcts/search.js';
export { enumerateKillActions } from './mcts/hit-allocation.js';
export { filterPointlessActions } from './mcts/filter-actions.js';
export { evaluateState } from './evaluate.js';
export { greedyAction } from './greedy.js';
export type { MctsNode } from './mcts/node.js';

// Learned evaluator pipeline
export {
  extractFeatures, extractFeaturesAllPowers, handCardIndices,
  FEATURE_DIM, HAND_BLOCK_OFFSET, HAND_BLOCK_DIM, ACTING_POWER_OFFSET,
  POWERS, powerIndex,
} from './learn/features.js';
export {
  ACTION_DIM,
  LEGACY_ACTION_DIM,
  canonicalActionIndex,
  legacyCanonicalActionIndex,
  canonicalActionIndexForDim,
  buildLegalMask,
  inverseCanonicalAction,
  describeSlot,
  countLegalSlots,
} from './learn/action-canon.js';
export { Mlp, type ModelJson, type MlpJson, type LinearJson, type DualHeadMlpJson, type GraphRegionJson } from './learn/mlp.js';
export {
  loadModel, loadModelForPower, setModelForPower, loadPolicyModelForPower, loadModelsForPowers,
  clearModel, clearPerPowerModels, hasModel, modelForPowerLoaded, hasPolicyHeadFor,
  evaluateAllPowersLearned,
} from './learn/evaluator.js';
