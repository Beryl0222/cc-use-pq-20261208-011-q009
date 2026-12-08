/**
 * 编号区间材料的归档接收门面（ledger 层）。
 * 与证据材料的 Ledger/Documents 并列：RangeLedger 复用同一套不可变原档、
 * 索引、摘要回执与并发发布机制，归档在独立的 range-archive 目录下。
 */
export { RangeLedger } from "../ranges/store.js";
export type { RangeManifest, RangeImportResult } from "../ranges/store.js";
export {
  RANGE_SHEET_HEADER,
  matchesRangeHeader,
  interpretRangeRow,
  interpretRangePackage,
} from "../ranges/sheet.js";
export type {
  RangeIndexedRow,
  RangePageRow,
  RangeProofRow,
  RangeRejectedRow,
  RangeRejectionCode,
  RangePackageInput,
} from "../ranges/sheet.js";
export {
  consolidateNumbers,
  mergeIntervals,
  subtractIntervals,
  normalizeInterval,
  expandInterval,
} from "../ranges/model.js";
export { buildRangeCoverage } from "../ranges/coverage.js";
export type { RangeCoverage } from "../ranges/model.js";
