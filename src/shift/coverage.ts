/**
 * 交班区间覆盖视图门面：与 review.ts（构件复核）、desk.ts（待办）并列。
 * 实现位于 ../ranges/，这里按交班层命名导出。
 */
export {
  buildRangeCoverage,
  buildHandoverReport,
} from "../ranges/coverage.js";
export type { CoverageOptions } from "../ranges/coverage.js";
export {
  createHandoverSnapshot,
  HandoverStore,
} from "./handovers.js";
export type { HandoverSnapshot, HandoverMetadata } from "./handovers.js";
export type {
  RangeCoverage,
  RangeStatementView,
  RangeWindowSummary,
  CoverageItem,
  RangeTask,
} from "../ranges/model.js";
export { consolidateNumbers } from "../ranges/model.js";
