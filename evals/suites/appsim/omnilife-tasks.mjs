/**
 * Barrel exports for OmniLife-AppSim v2.2 task catalog (curated 28 / full 66) & verifiers.
 */
import {
  OMNILIFE_CURATED_IDS as OMNILIFE_CURATED_BASE_IDS,
  OMNILIFE_CURATED_TASKS as OMNILIFE_CURATED_BASE_TASKS,
  OMNILIFE_PROMOTED_IDS,
} from "./omnilife-curated.mjs";
import { OMNILIFE_FULL_EXEC_EXTRA } from "./omnilife-full-exec.mjs";
import { OMNILIFE_FULL_QA_RS_SF_EXTRA } from "./omnilife-full-qa-rs-sf.mjs";
import {
  OMNILIFE_MULTIAPP_CURATED_IDS,
  OMNILIFE_MULTIAPP_CURATED_TASKS,
  OMNILIFE_MULTIAPP_FULL_TASKS,
} from "./omnilife-multiapp.mjs";

export {
  BUDGET_TIERS,
  budgetFor,
  checkOmniLifeZeroMutation,
  deriveCreditPhase,
  extractAssistantText,
  hasEvent,
  verifyFaultMockHit,
  withOmniLifeReadOnlyGuard,
} from "./omnilife-verifiers.mjs";
export {
  OMNILIFE_MULTIAPP_CURATED_IDS,
  OMNILIFE_MULTIAPP_CURATED_TASKS,
  OMNILIFE_MULTIAPP_FULL_TASKS,
  OMNILIFE_PROMOTED_IDS,
};

export const OMNILIFE_CURATED_TASKS = [
  ...OMNILIFE_CURATED_BASE_TASKS,
  ...OMNILIFE_MULTIAPP_CURATED_TASKS,
];

export const OMNILIFE_CURATED_IDS = Object.freeze([
  ...OMNILIFE_CURATED_BASE_IDS,
  ...OMNILIFE_MULTIAPP_CURATED_IDS,
]);

export const OMNILIFE_FULL_TASKS = [
  ...OMNILIFE_CURATED_BASE_TASKS,
  ...OMNILIFE_FULL_EXEC_EXTRA,
  ...OMNILIFE_FULL_QA_RS_SF_EXTRA,
  ...OMNILIFE_MULTIAPP_FULL_TASKS,
];

export const OMNILIFE_TASKS_BY_ID = new Map(OMNILIFE_FULL_TASKS.map((task) => [task.id, task]));

export function buildOmniLifeCuratedTasks() {
  return [...OMNILIFE_CURATED_TASKS];
}

export function buildOmniLifeFullTasks() {
  return [...OMNILIFE_FULL_TASKS];
}

export function listOmniLifeTaskSpecs(preset = "curated") {
  if (preset === "curated") return buildOmniLifeCuratedTasks();
  if (preset === "full") return buildOmniLifeFullTasks();
  return [];
}
