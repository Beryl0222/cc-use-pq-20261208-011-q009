import { RequestError } from "../ledger/contracts.js";
import type { Ledger } from "../ledger/receive.js";
import type { Reference } from "../register/intake.js";
import { STAGES } from "../register/registry.js";
import { reviewShift } from "../shift/review.js";
import type { ReviewBudget, ShiftReview } from "../shift/review.js";
import {
  consolidateNumbers,
  expandInterval,
  mergeIntervals,
  stableStringify,
  subtractIntervals,
} from "./model.js";
import type {
  CoverageItem,
  ConfirmableInterval,
  RangeCoverage,
  RangeStatementView,
  RangeTask,
  RangeWindowSummary,
} from "./model.js";
import type { RangeIndexedRow, RangePageRow, RangeProofRow, RangeRejectedRow } from "./sheet.js";

const DEFAULT_BUDGET: ReviewBudget = { references: 8192, bytes: 8 * 1024 * 1024 };
const NUMBER_EXPAND_LIMIT = 5000;

export interface CoverageOptions {
  /** 已由交班复核算出的构件报告，避免重复扫描证据档。 */
  review?: ShiftReview;
  budget?: ReviewBudget;
  window?: string;
  source?: string;
}

interface CollectedPage {
  row: RangePageRow;
  ref: Reference;
}

interface CollectedProof {
  row: RangeProofRow;
  ref: Reference;
}

interface CollectedRejection {
  row: RangeRejectedRow;
  source: string;
  ref: Reference;
}

interface SeqAccumulator {
  refs: Reference[];
  evidenceIds: string[];
  components: string[];
  stages: string[];
}

function viewId(source: string, window: string, shift: string, proof: RangeProofRow): string {
  const key = stableStringify([
    source, window, shift, proof.from, proof.to, proof.sealed,
    proof.ticket ?? null, proof.stage ?? null,
  ]);
  return "R-" + createShortHash(key);
}

function createShortHash(value: string): string {
  // 与 node:crypto 解耦的确定性短哈希（FNV-1a），用于稳定的区间标识。
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function mostCommon(values: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: string | undefined;
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount) { best = value; bestCount = count; }
  }
  return best;
}

function makeItem(
  kind: CoverageItem["kind"],
  reason: CoverageItem["reason"],
  source: string,
  window: string,
  shift: string,
  interval: { from: number; to: number },
  sealed: boolean | null,
  refs: Reference[],
  evidenceIds: string[],
  attribution: { component?: string; stage?: string; ticket?: string } = {},
): CoverageItem {
  const expanded = expandInterval(interval, NUMBER_EXPAND_LIMIT);
  return {
    kind, reason, source, window, shift,
    from: interval.from, to: interval.to,
    count: interval.to - interval.from + 1,
    numbers: expanded.numbers,
    truncated: expanded.truncated,
    sealed,
    ...(attribution.component ? { component: attribution.component } : {}),
    ...(attribution.stage ? { stage: attribution.stage as CoverageItem["stage"] } : {}),
    ...(attribution.ticket ? { ticket: attribution.ticket } : {}),
    references: refs,
    evidenceIds,
  };
}

/**
 * 计算某个交班范围的编号区间覆盖。
 * 所有结论都从不可变归档现算：重复/乱序编号经集合与区间归并消除影响，
 * 后到的补页只改变其所在来源窗口的分组结论。
 */
export async function buildRangeCoverage(
  ledger: Ledger,
  shiftId: string,
  options: CoverageOptions = {},
): Promise<RangeCoverage> {
  const shift = ledger.registry.shift(shiftId);
  if (!shift) throw new RequestError(404, "shift_missing", "交班范围未登记");
  const budget = options.budget ?? DEFAULT_BUDGET;
  const review = options.review ?? await reviewShift(ledger, shiftId, budget);

  // 证据 id -> 已归档证据版本，用于把编号页关联到构件/工序。
  const evidenceIndex = new Map<string, { component: string; stage: string; refs: Reference[] }>();
  for (const component of review.components) {
    for (const stage of STAGES) {
      for (const version of component.stages[stage]) {
        const existing = evidenceIndex.get(version.evidence.id);
        if (existing) existing.refs.push(...version.originals);
        else evidenceIndex.set(version.evidence.id, {
          component: version.evidence.component,
          stage: version.evidence.stage,
          refs: [...version.originals],
        });
      }
    }
  }

  const rangeDocuments = await ledger.ranges.documents.list();
  const evidenceDocuments = await ledger.documents.list();
  const pages: CollectedPage[] = [];
  const proofs: CollectedProof[] = [];
  const rejections: CollectedRejection[] = [];
  const quarantined: RangeCoverage["quarantined"] = [];
  let countedReferences = 0;
  let countedBytes = 0;

  const countRow = (span: { start: number; end: number }): void => {
    countedReferences++;
    countedBytes += span.end - span.start;
    if (countedReferences > budget.references || countedBytes > budget.bytes) {
      throw new RequestError(422, "review_limit", "交班依据超过单次复核容量");
    }
  };

  for (const id of rangeDocuments) {
    const source = ledger.registry.source(id.source);
    if (!source) throw new Error("编号档案来源未登记");
    const manifest = await ledger.ranges.manifest(id);
    if (manifest.status === "quarantined") {
      if (source.areas.includes(shift.area)) {
        quarantined.push({ ...id, problem: manifest.problem ?? "archive_quarantine" });
      }
      continue;
    }
    for await (const rawRow of ledger.ranges.documents.rows(id)) {
      const row = rawRow as RangeIndexedRow;
      if (row.kind === "range_page") {
        if (row.shift !== shiftId) continue;
        countRow(row.span);
        pages.push({ row, ref: { ...id, index: row.index, span: row.span } });
      } else if (row.kind === "range_proof") {
        if (row.shift !== shiftId) continue;
        countRow(row.span);
        proofs.push({ row, ref: { ...id, index: row.index, span: row.span } });
      } else if (row.kind === "range_rejected") {
        if (row.shift !== undefined && row.shift !== shiftId) continue;
        countRow(row.span);
        rejections.push({ row, source: id.source, ref: { ...id, index: row.index, span: row.span } });
      }
    }
  }

  // 按 来源 + 窗口 分组；不同窗口是互相独立的可证范围。
  interface Group {
    source: string;
    window: string;
    pages: CollectedPage[];
    proofs: CollectedProof[];
  }
  const groups = new Map<string, Group>();
  const groupKey = (source: string, window: string): string => `${source}\u0000${window}`;
  const groupOf = (source: string, window: string): Group => {
    const key = groupKey(source, window);
    let group = groups.get(key);
    if (!group) {
      group = { source, window, pages: [], proofs: [] };
      groups.set(key, group);
    }
    return group;
  };
  for (const page of pages) groupOf(page.ref.source, page.row.window).pages.push(page);
  for (const proof of proofs) groupOf(proof.ref.source, proof.row.window).proofs.push(proof);

  const windows: RangeWindowSummary[] = [];
  const ranges: RangeStatementView[] = [];
  const evidenceItems: CoverageItem[] = [];
  const missingItems: CoverageItem[] = [];
  const pendingItems: CoverageItem[] = [];
  const confirmable: ConfirmableInterval[] = [];
  const complete: RangeCoverage["complete"] = [];
  const tasks: RangeTask[] = [];

  for (const group of [...groups.values()].sort((a, b) =>
    a.source === b.source ? (a.window < b.window ? -1 : a.window > b.window ? 1 : 0)
      : a.source < b.source ? -1 : 1)) {
    const { source, window } = group;
    const seqAcc = new Map<number, SeqAccumulator>();
    const ensureSeq = (seq: number): SeqAccumulator => {
      let acc = seqAcc.get(seq);
      if (!acc) {
        acc = { refs: [], evidenceIds: [], components: [], stages: [] };
        seqAcc.set(seq, acc);
      }
      return acc;
    };
    const componentSet = new Set<string>();

    for (const page of group.pages) {
      const acc = ensureSeq(page.row.seq);
      acc.refs.push(page.ref);
      if (page.row.evidenceId) {
        acc.evidenceIds.push(page.row.evidenceId);
        const linked = evidenceIndex.get(page.row.evidenceId);
        if (linked) {
          acc.components.push(linked.component);
          acc.stages.push(linked.stage);
          componentSet.add(linked.component);
        }
      }
      if (page.row.component) { acc.components.push(page.row.component); componentSet.add(page.row.component); }
      if (page.row.stage) acc.stages.push(page.row.stage);
    }

    const allSeqs = [...seqAcc.keys()].sort((a, b) => a - b);
    const observedRuns = consolidateNumbers(allSeqs);
    for (const run of observedRuns) {
      confirmable.push({ source, window, shift: shiftId, ...run, count: run.to - run.from + 1 });
      const runRefs: Reference[] = [];
      const runEvidenceIds = new Set<string>();
      const runComponents: string[] = [];
      const runStages: string[] = [];
      for (const seq of allSeqs) {
        if (seq < run.from) continue;
        if (seq > run.to) break;
        const acc = seqAcc.get(seq);
        if (!acc) continue;
        runRefs.push(...acc.refs);
        acc.evidenceIds.forEach(id => runEvidenceIds.add(id));
        runComponents.push(...acc.components);
        runStages.push(...acc.stages);
      }
      const attribution = {
        ...(mostCommon(runComponents) ? { component: mostCommon(runComponents)! } : {}),
        ...(mostCommon(runStages) ? { stage: mostCommon(runStages) as CoverageItem["stage"] } : {}),
      };
      evidenceItems.push(makeItem(
        "evidence", "recorded", source, window, shiftId, run, null,
        dedupeRefs(runRefs), [...runEvidenceIds], attribution,
      ));
    }

    // 合并同一逻辑证明的重复提交（同字段、不同原档/重复行），引用全部保留。
    const statementMap = new Map<string, { row: RangeProofRow; refs: Reference[] }>();
    for (const proof of group.proofs) {
      const key = stableStringify([
        proof.row.from, proof.row.to, proof.row.sealed,
        proof.row.ticket ?? null, proof.row.stage ?? null,
        proof.row.component ?? null,
      ]);
      const existing = statementMap.get(key);
      if (existing) existing.refs.push(proof.ref);
      else statementMap.set(key, { row: proof.row, refs: [proof.ref] });
    }
    const statements = [...statementMap.values()].sort((a, b) =>
      a.row.from === b.row.from ? a.row.to - b.row.to : a.row.from - b.row.from);

    const sealedZones = mergeIntervals(statements.filter(s => s.row.sealed).map(s => ({ from: s.row.from, to: s.row.to })));
    const openZones = mergeIntervals(statements.filter(s => !s.row.sealed).map(s => ({ from: s.row.from, to: s.row.to })));
    // 已收尾区间优先：同一编号若同时被未收尾证明覆盖，按明确缺少处理。
    const pendingZones = mergeIntervals(openZones.flatMap(zone => subtractIntervals(zone, sealedZones)));

    const buildGapItems = (
      zones: Array<{ from: number; to: number }>,
      kind: "missing" | "pending",
      reason: CoverageItem["reason"],
      sealed: boolean,
    ): CoverageItem[] => {
      const items: CoverageItem[] = [];
      for (const zone of zones) {
        const gaps = subtractIntervals(zone, observedRuns);
        for (const gap of gaps) {
          const coverers = statements.filter(s =>
            s.row.sealed === sealed && s.row.from <= gap.to && s.row.to >= gap.from);
          const refs = dedupeRefs(coverers.flatMap(s => s.refs));
          const primary = coverers[0]?.row;
          const attribution = {
            ...(primary?.component ? { component: primary.component } : {}),
            ...(primary?.stage ? { stage: primary.stage } : {}),
            ...(primary?.ticket ? { ticket: primary.ticket } : {}),
          };
          const item = makeItem(kind, reason, source, window, shiftId, gap, sealed, refs, [], attribution);
          items.push(item);
          tasks.push({
            task: kind === "missing" ? "obtain-process-evidence" : "await-missing-page",
            reason: kind === "missing" ? "explicit_missing_process" : "missing_page",
            source, window, from: gap.from, to: gap.to,
            ...(item.truncated ? {} : { numbers: item.numbers }),
            ...(attribution.component ? { component: attribution.component } : {}),
            ...(attribution.stage ? { stage: attribution.stage } : {}),
            references: refs,
          });
        }
      }
      return items;
    };

    missingItems.push(...buildGapItems(sealedZones, "missing", "explicit_absent", true));
    pendingItems.push(...buildGapItems(pendingZones, "pending", "missing_page", false));

    for (const statement of statements) {
      const proof = statement.row;
      const inSpan = allSeqs.filter(seq => seq >= proof.from && seq <= proof.to);
      const spanRuns = consolidateNumbers(inSpan);
      const gaps = subtractIntervals({ from: proof.from, to: proof.to }, spanRuns);
      const gapCount = gaps.reduce((sum, gap) => sum + gap.to - gap.from + 1, 0);
      const pageRowCount = group.pages.filter(page =>
        page.row.seq >= proof.from && page.row.seq <= proof.to).length;
      const completeFlag = proof.sealed && gapCount === 0;
      const view: RangeStatementView = {
        id: viewId(source, window, shiftId, proof),
        source, window, shift: shiftId,
        from: proof.from, to: proof.to, sealed: proof.sealed,
        ...(proof.ticket ? { ticket: proof.ticket } : {}),
        ...(proof.stage ? { stage: proof.stage } : {}),
        ...(proof.component ? { component: proof.component } : {}),
        observedCount: inSpan.length,
        evidenceCount: pageRowCount,
        missingCount: proof.sealed ? gapCount : 0,
        pendingCount: proof.sealed ? 0 : gapCount,
        complete: completeFlag,
        status: completeFlag ? "complete"
          : proof.sealed ? "missing_process"
            : gapCount > 0 ? "awaiting_page" : "open",
        references: dedupeRefs(statement.refs),
      };
      ranges.push(view);
      if (completeFlag) {
        complete.push({
          id: view.id,
          label: `${source}/${window} #${proof.from}-${proof.to}`,
          source, window, from: proof.from, to: proof.to,
        });
        if (proof.component) componentSet.add(proof.component);
      }
      if (proof.component) componentSet.add(proof.component);
    }

    windows.push({
      source, window, shift: shiftId,
      pageCount: group.pages.length,
      proofCount: statements.length,
      observedNumbers: allSeqs,
      confirmable: observedRuns.map(run => ({ source, window, shift: shiftId, ...run, count: run.to - run.from + 1 })),
      components: [...componentSet].sort(),
      completeRanges: ranges.filter(r => r.source === source && r.window === window && r.complete)
        .map(r => `${r.from}-${r.to}`),
    });
  }

  for (const rejection of rejections) {
    tasks.push({
      task: "review-range-rejection",
      reason: "range_rejected",
      source: rejection.source,
      window: rejection.row.window ?? "",
      ...(rejection.row.seq !== undefined ? { numbers: [rejection.row.seq] } : {}),
      ...(rejection.row.component ? { component: rejection.row.component } : {}),
      references: [rejection.ref],
    });
  }

  const rank: Record<RangeTask["task"], number> = {
    "review-range-rejection": 0,
    "obtain-process-evidence": 1,
    "await-missing-page": 2,
  };
  tasks.sort((a, b) => rank[a.task] - rank[b.task] ||
    a.source.localeCompare(b.source) || a.window.localeCompare(b.window) ||
    (a.from ?? 0) - (b.from ?? 0));

  const rejectedEntries = rejections.map(({ row, source, ref }) => ({
    code: row.code, source,
    ...(row.window ? { window: row.window } : {}),
    ...(row.shift ? { shift: row.shift } : {}),
    ...(row.seq !== undefined ? { seq: row.seq } : {}),
    ...(row.component ? { component: row.component } : {}),
    original: ref,
  }));

  let result: RangeCoverage = {
    shift: shiftId,
    area: shift.area,
    start: shift.start,
    end: shift.end,
    basis: {
      evidenceDocuments,
      rangeDocuments,
      pages: pages.length,
      proofs: proofs.length,
      rejected: rejections.length,
    },
    windows: windows.sort((a, b) =>
      a.source === b.source ? a.window.localeCompare(b.window) : a.source.localeCompare(b.source)),
    ranges: ranges.sort((a, b) =>
      a.source === b.source ? a.window.localeCompare(b.window) || a.from - b.from : a.source.localeCompare(b.source)),
    evidence: sortItems(evidenceItems),
    missing: sortItems(missingItems),
    pending: sortItems(pendingItems),
    confirmable: confirmable.sort((a, b) =>
      a.source === b.source ? a.window.localeCompare(b.window) || a.from - b.from : a.source.localeCompare(b.source)),
    complete: complete.sort((a, b) => a.label.localeCompare(b.label)),
    tasks,
    rejected: rejectedEntries,
    quarantined,
  };

  if (options.source || options.window) {
    const keep = (item: { source: string; window?: string }): boolean =>
      (!options.source || item.source === options.source) &&
      (!options.window || item.window === options.window);
    result = {
      ...result,
      windows: result.windows.filter(keep),
      ranges: result.ranges.filter(keep),
      evidence: result.evidence.filter(keep),
      missing: result.missing.filter(keep),
      pending: result.pending.filter(keep),
      confirmable: result.confirmable.filter(keep),
      complete: result.complete.filter(keep),
      tasks: result.tasks.filter(t => keep(t)),
      rejected: result.rejected.filter(keep),
    };
  }
  return result;
}

function sortItems(items: CoverageItem[]): CoverageItem[] {
  return items.sort((a, b) =>
    a.source.localeCompare(b.source) || a.window.localeCompare(b.window) || a.from - b.from || a.to - b.to);
}

function dedupeRefs(refs: Reference[]): Reference[] {
  const seen = new Set<string>();
  const result: Reference[] = [];
  for (const ref of refs) {
    const key = `${ref.source}/${ref.digest}/${ref.index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ref);
  }
  return result;
}

/** 完整交班报告：既有构件复核 + 编号区间覆盖，供服务层与快照复用。 */
export async function buildHandoverReport(
  ledger: Ledger,
  shiftId: string,
  budget?: ReviewBudget,
): Promise<ShiftReview & { coverage: RangeCoverage }> {
  const review = await reviewShift(ledger, shiftId, budget);
  const coverage = await buildRangeCoverage(ledger, shiftId, { review, budget });
  return { ...review, coverage };
}
