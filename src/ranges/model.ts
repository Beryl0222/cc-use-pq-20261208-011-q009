import type { Reference } from "../register/intake.js";
import type { Stage } from "../register/registry.js";
import type { DocumentId } from "../ledger/contracts.js";

/**
 * 编号区间领域模型。
 *
 * 现场每一类材料都有来源自己的连续编号（页码/序号）。来源会提交它能确认的
 * 连续编号范围（范围证明），窗口收尾时证明的封存状态决定断号的含义：
 * - 未收尾（open）范围内的空洞：缺页可能仍在路上 -> 等待确认；
 * - 已完整收尾（closed）范围内的空洞：编号区间已被来源确认闭合 -> 明确缺少工序。
 */

export type SealState = "open" | "closed";

/** 闭区间 [from, to]，两端均为安全正整数。 */
export interface Interval {
  from: number;
  to: number;
}

export function intervalSize(interval: Interval): number {
  return interval.to - interval.from + 1;
}

export function isValidSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function normalizeInterval(from: number, to: number): Interval {
  if (!isValidSeq(from) || !isValidSeq(to) || from > to) {
    throw new RangeError("编号区间无效");
  }
  return { from, to };
}

/** 排序并合并相交或首尾相接的区间；不修改入参。 */
export function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = intervals
    .filter(interval => interval.from <= interval.to)
    .map(interval => ({ ...interval }))
    .sort((a, b) => (a.from === b.from ? a.to - b.to : a.from - b.from));
  const merged: Interval[] = [];
  for (const interval of sorted) {
    const last = merged.at(-1);
    if (last && interval.from <= last.to + 1) {
      if (interval.to > last.to) last.to = interval.to;
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

/**
 * 把任意收到的编号集合（允许重复、乱序、部分收到）归并成极大连续区间。
 * 结果只取决于编号本身，与到达顺序和重复次数无关。
 */
export function consolidateNumbers(numbers: readonly number[]): Interval[] {
  const unique = [...new Set(numbers)].filter(isValidSeq).sort((a, b) => a - b);
  const runs: Interval[] = [];
  for (const seq of unique) {
    const last = runs.at(-1);
    if (last && seq === last.to + 1) {
      last.to = seq;
    } else {
      runs.push({ from: seq, to: seq });
    }
  }
  return runs;
}

/** 从 span 中去掉 covered 覆盖的部分，返回剩余的空洞区间（均为闭区间）。 */
export function subtractIntervals(span: Interval, covered: readonly Interval[]): Interval[] {
  const pieces = mergeIntervals(covered).filter(
    interval => interval.to >= span.from && interval.from <= span.to,
  );
  const gaps: Interval[] = [];
  let cursor = span.from;
  for (const piece of pieces) {
    const start = Math.max(piece.from, span.from);
    const end = Math.min(piece.to, span.to);
    if (start > cursor) gaps.push({ from: cursor, to: start - 1 });
    cursor = Math.max(cursor, end + 1);
    if (cursor > span.to) break;
  }
  if (cursor <= span.to) gaps.push({ from: cursor, to: span.to });
  return gaps;
}

/** 把区间裁剪到 span 内。 */
export function clipInterval(interval: Interval, span: Interval): Interval | null {
  const from = Math.max(interval.from, span.from);
  const to = Math.min(interval.to, span.to);
  return from <= to ? { from, to } : null;
}

/** 展开小区间为逐个编号；超过上限时只返回压缩区间（truncated）。 */
export function expandInterval(interval: Interval, limit: number): { numbers: number[]; truncated: boolean } {
  const size = intervalSize(interval);
  if (size > limit) return { numbers: [], truncated: true };
  const numbers: number[] = [];
  for (let seq = interval.from; seq <= interval.to; seq++) numbers.push(seq);
  return { numbers, truncated: false };
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return item;
  });
}

/** 交班报告里的一条三分项：已有证据 / 明确缺少工序 / 等待确认。 */
export type CoverageBucketKind = "evidence" | "missing" | "pending";

export type GapReason = "recorded" | "explicit_absent" | "missing_page";

export interface CoverageItem {
  kind: CoverageBucketKind;
  reason: GapReason;
  source: string;
  window: string;
  shift: string;
  /** 该分项覆盖的连续编号段（压缩显示用）。 */
  from: number;
  to: number;
  count: number;
  /** 段内逐个编号；段过大时为空且 truncated=true。 */
  numbers: number[];
  truncated: boolean;
  /** 证明是否已完整收尾；证据项继承其所在证明的状态，独立页可能没有证明。 */
  sealed: boolean | null;
  component?: string;
  stage?: Stage;
  ticket?: string;
  /** 证据项：编号页/原档引用；缺项：范围证明行引用。 */
  references: Reference[];
  evidenceIds: string[];
}

/** 一条范围证明（同一逻辑证明在多份原档/重复提交中只计一次，引用合并）。 */
export interface RangeStatementView {
  id: string;
  source: string;
  window: string;
  shift: string;
  from: number;
  to: number;
  sealed: boolean;
  ticket?: string;
  stage?: Stage;
  component?: string;
  observedCount: number;
  evidenceCount: number;
  missingCount: number;
  pendingCount: number;
  /** complete 仅当证明已收尾且区间内每个编号都有证据。 */
  complete: boolean;
  status: "complete" | "missing_process" | "awaiting_page" | "open";
  references: Reference[];
}

export interface ConfirmableInterval extends Interval {
  source: string;
  window: string;
  shift: string;
  count: number;
}

export interface RangeWindowSummary {
  source: string;
  window: string;
  shift: string;
  pageCount: number;
  proofCount: number;
  observedNumbers: number[];
  /** 不受到达顺序/重复影响的可确认连续区间。 */
  confirmable: ConfirmableInterval[];
  components: string[];
  completeRanges: string[];
}

export type RangeTaskKind =
  | "obtain-process-evidence"
  | "await-missing-page"
  | "review-range-rejection";

export interface RangeTask {
  task: RangeTaskKind;
  reason: "explicit_missing_process" | "missing_page" | "range_rejected";
  source: string;
  window: string;
  from?: number;
  to?: number;
  numbers?: number[];
  component?: string;
  stage?: Stage;
  references: Reference[];
}

export interface RangeRejectionEntry {
  code: string;
  source: string;
  window?: string;
  shift?: string;
  seq?: number;
  component?: string;
  original: Reference;
}

export interface RangeQuarantineEntry extends DocumentId {
  problem: string;
}

export interface RangeBasis {
  evidenceDocuments: DocumentId[];
  rangeDocuments: DocumentId[];
  pages: number;
  proofs: number;
  rejected: number;
}

/** 一次交班时点的编号区间覆盖全貌。 */
export interface RangeCoverage {
  shift: string;
  area: string;
  start: string;
  end: string;
  basis: RangeBasis;
  /** 按来源窗口分组的独立可证范围。 */
  windows: RangeWindowSummary[];
  /** 每条范围证明的状态（只有 sealed 且无空洞才 complete）。 */
  ranges: RangeStatementView[];
  /** 已有证据（按连续编号段）。 */
  evidence: CoverageItem[];
  /** 完整收尾范围内的空洞：明确缺少工序。 */
  missing: CoverageItem[];
  /** 未收尾范围内的空洞：因缺页而等待确认。 */
  pending: CoverageItem[];
  /** 所有窗口归并出的可确认区间。 */
  confirmable: ConfirmableInterval[];
  /** 可宣布齐备的区间标识。 */
  complete: Array<{ id: string; label: string; source: string; window: string; from: number; to: number }>;
  tasks: RangeTask[];
  rejected: RangeRejectionEntry[];
  quarantined: RangeQuarantineEntry[];
}
