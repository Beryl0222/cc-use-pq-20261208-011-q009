/**
 * 编号区间覆盖子系统的统一出口。
 *
 * 领域模型与纯区间运算：./model.js
 * 编号窗口表格式与行解释：./sheet.js
 * 不可变归档与接收：./store.js（RangeLedger）
 * 交班覆盖计算：./coverage.js（buildRangeCoverage / buildHandoverReport）
 * 交班快照：../shift/handovers.js（createHandoverSnapshot / HandoverStore）
 */
export * from "./model.js";
export {
  RANGE_SHEET_HEADER,
  matchesRangeHeader,
  interpretRangeRow,
  interpretRangePackage,
} from "./sheet.js";
export type {
  RangeRowKind,
  RangeRejectionCode,
  RangeAnchor,
  RangePageRow,
  RangeProofRow,
  RangeRejectedRow,
  RangeHeaderRow,
  RangeIndexedRow,
  RangePackageInput,
  JsonRangeRow,
} from "./sheet.js";
export { RangeLedger, isRangePage, isRangeProof, isRangeRejected } from "./store.js";
export type { RangeManifest, RangeImportResult } from "./store.js";
export { buildRangeCoverage, buildHandoverReport } from "./coverage.js";
export type { CoverageOptions } from "./coverage.js";

// 便于按“区间复核”语义引用的别名。
export { buildRangeCoverage as reviewRangeCoverage } from "./coverage.js";
export { buildRangeCoverage as computeRangeCoverage } from "./coverage.js";
export { buildHandoverReport as reviewHandover } from "./coverage.js";
export { createHandoverSnapshot } from "../shift/handovers.js";
export { HandoverStore, snapshotIdFor } from "../shift/handovers.js";
export type { HandoverSnapshot, HandoverMetadata } from "../shift/handovers.js";
