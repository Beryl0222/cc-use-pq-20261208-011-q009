/**
 * 交班台的编号区间视图（shift 层门面）。
 *
 * 实现位于 ../ranges/ 子系统；本模块按交班复核的命名习惯重新导出，
 * 供服务层、测试与外部复核脚本以 `../src/shift/ranges.js` 引入。
 */
export {
  buildRangeCoverage,
  buildHandoverReport,
} from "../ranges/coverage.js";
export type { CoverageOptions } from "../ranges/coverage.js";
export {
  createHandoverSnapshot,
  HandoverStore,
  snapshotIdFor,
} from "./handovers.js";
export type { HandoverSnapshot, HandoverMetadata } from "./handovers.js";
export { RangeLedger } from "../ranges/store.js";
export { RANGE_SHEET_HEADER } from "../ranges/sheet.js";
export {
  consolidateNumbers,
  mergeIntervals,
  subtractIntervals,
  normalizeInterval,
} from "../ranges/model.js";
export type {
  RangeCoverage,
  RangeStatementView,
  RangeWindowSummary,
  CoverageItem,
  CoverageBucketKind,
  RangeTask,
  RangeTaskKind,
  Interval,
  SealState,
} from "../ranges/model.js";

// 语义别名：交班时的区间复核/报告。
export { buildRangeCoverage as reviewRanges } from "../ranges/coverage.js";
export { buildRangeCoverage as rangeReport } from "../ranges/coverage.js";
export { buildHandoverReport as handoverReport } from "../ranges/coverage.js";
export { createHandoverSnapshot as saveHandoverSnapshot } from "./handovers.js";
