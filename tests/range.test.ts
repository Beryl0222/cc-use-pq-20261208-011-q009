import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { Ledger } from "../src/ledger/receive.js";
import { evidenceService } from "../src/service/http.js";
import { buildRangeCoverage } from "../src/ranges/coverage.js";
import { createHandoverSnapshot } from "../src/shift/handovers.js";
import { RANGE_SHEET_HEADER } from "../src/ranges/sheet.js";
import type { RangeIndexedRow } from "../src/ranges/sheet.js";
import { consolidateNumbers, mergeIntervals, subtractIntervals } from "../src/ranges/model.js";
import { chunks, csvRow, everyByte, newLedger } from "./support.js";

function requestCode(code: string) {
  return (error: unknown) => error instanceof Error && (error as { code?: string }).code === code;
}

type RangeRow = string[];

function rangeCsv(rows: RangeRow[]): Buffer {
  return Buffer.from(csvRow(RANGE_SHEET_HEADER as unknown as string[]) + rows.map(row => csvRow(row)).join(""));
}

function pageRow(seq: number, override: Partial<{
  window: string; shift: string; ticket: string; stage: string; evidence: string; note: string;
}> = {}): RangeRow {
  return [
    "page",
    override.window ?? "W1",
    String(seq), "", "",
    override.shift ?? "day",
    override.ticket ?? "",
    override.stage ?? "",
    "",
    override.evidence ?? "",
    override.note ?? "",
  ];
}

function proofRow(from: number, to: number, sealed: boolean | string, override: Partial<{
  window: string; shift: string; ticket: string; stage: string; note: string;
}> = {}): RangeRow {
  return [
    "proof",
    override.window ?? "W1",
    "",
    String(from), String(to),
    override.shift ?? "day",
    override.ticket ?? "",
    override.stage ?? "",
    typeof sealed === "boolean" ? (sealed ? "true" : "false") : sealed,
    "",
    override.note ?? "",
  ];
}

async function ingestSheet(ledger: Ledger, source: string, data: Buffer, cuts: number[] = []) {
  return await ledger.ranges.ingest(source, chunks(data, cuts), "text/csv");
}

test("区间归并只取决于编号集合：重复、乱序、部分收到得到同一可确认区间", () => {
  assert.deepEqual(consolidateNumbers([5, 1, 2, 4, 2, 3, 1]), [{ from: 1, to: 5 }]);
  assert.deepEqual(consolidateNumbers([7, 1, 2, 4, 5]), [
    { from: 1, to: 2 }, { from: 4, to: 5 }, { from: 7, to: 7 },
  ]);
  assert.deepEqual(mergeIntervals([{ from: 5, to: 6 }, { from: 1, to: 2 }, { from: 2, to: 4 }]),
    [{ from: 1, to: 6 }]);
  assert.deepEqual(subtractIntervals({ from: 1, to: 10 }, [{ from: 2, to: 3 }, { from: 7, to: 8 }]), [
    { from: 1, to: 1 }, { from: 4, to: 6 }, { from: 9, to: 10 },
  ]);
  // 空洞被证据区间完全覆盖时没有缺口。
  assert.deepEqual(subtractIntervals({ from: 1, to: 3 }, [{ from: 1, to: 3 }]), []);
});

test("未收尾范围的断号列为等待确认，补页只更新受影响窗口", async t => {
  const { ledger } = await newLedger(t);
  const sheet = rangeCsv([
    pageRow(1, { evidence: "E17-L", ticket: "T17", stage: "lift" }),
    pageRow(2, { evidence: "E17-O", ticket: "T17", stage: "observe" }),
    pageRow(4, { ticket: "T28", stage: "lift" }),
    pageRow(1, { note: "同一编号重复一页" }),
    proofRow(1, 5, false, { ticket: "T17", stage: "lift" }),
  ]);
  const first = await ingestSheet(ledger, "field", sheet);
  assert.equal(first.manifest.status, "indexed");
  assert.equal(first.manifest.counts.pages, 4);
  assert.equal(first.manifest.counts.proofs, 1);

  let coverage = await buildRangeCoverage(ledger, "day");
  assert.deepEqual(coverage.evidence.map(item => [item.from, item.to]), [[1, 2], [4, 4]]);
  assert.deepEqual(coverage.pending.map(item => [item.from, item.to]), [[3, 3], [5, 5]]);
  assert.equal(coverage.missing.length, 0);
  assert.equal(coverage.pending[0]!.reason, "missing_page");
  assert.equal(coverage.pending[0]!.component, "A17");
  assert.equal(coverage.pending[0]!.stage, "lift");
  assert.deepEqual(coverage.complete, []);
  const openView = coverage.ranges[0]!;
  assert.equal(openView.sealed, false);
  assert.equal(openView.complete, false);
  assert.equal(openView.status, "awaiting_page");
  assert.deepEqual(coverage.confirmable.map(i => [i.from, i.to]), [[1, 2], [4, 4]]);
  // 重复编号保留全部原档引用，但不改变区间。
  const firstEvidence = coverage.evidence.find(item => item.from === 1 && item.to === 2)!;
  assert.equal(firstEvidence.references.length, 3); // seq1 两页 + seq2 一页

  // 第二个独立窗口完整收尾且编号齐全 -> 可宣布齐备。
  const windowTwo = rangeCsv([
    pageRow(20, { window: "W2", ticket: "T28", stage: "lift" }),
    pageRow(21, { window: "W2", ticket: "T28", stage: "lift" }),
    pageRow(22, { window: "W2", ticket: "T28", stage: "lift" }),
    proofRow(20, 22, true, { window: "W2", ticket: "T28", stage: "lift" }),
  ]);
  await ingestSheet(ledger, "field", windowTwo);
  const before = await buildRangeCoverage(ledger, "day");
  const w2Before = before.windows.find(w => w.window === "W2")!;
  assert.ok(before.complete.some(item => item.window === "W2" && item.from === 20 && item.to === 22));

  // 给 W1 补一张重复编号页；W2 的独立结论必须原样保留。
  await ingestSheet(ledger, "field", rangeCsv([pageRow(2, { note: "乱序后补的重复页" })]));
  const after = await buildRangeCoverage(ledger, "day");
  assert.deepEqual(after.windows.find(w => w.window === "W2"), w2Before);
  assert.ok(!after.complete.some(item => item.window === "W1"));
  assert.deepEqual(after.confirmable.filter(i => i.window === "W1").map(i => [i.from, i.to]), [[1, 2], [4, 4]]);
});

test("完整收尾后空洞转为明确缺少工序，补来一页只收窄对应构件的缺口", async t => {
  const { ledger } = await newLedger(t);
  await ingestSheet(ledger, "field", rangeCsv([
    pageRow(1, { ticket: "T17", stage: "lift" }),
    pageRow(2, { ticket: "T17", stage: "lift" }),
    pageRow(4, { ticket: "T17", stage: "lift" }),
    proofRow(1, 5, false, { ticket: "T17", stage: "lift" }),
  ]));
  assert.deepEqual((await buildRangeCoverage(ledger, "day")).pending.map(i => i.numbers), [[3], [5]]);

  // 收尾证明跨另一份包到达（跨分块/跨收件），封存后分类翻转。
  const seal = rangeCsv([proofRow(1, 5, true, { ticket: "T17", stage: "lift", note: "窗口完整收尾" })]);
  const sealed = await ingestSheet(ledger, "field", seal, everyByte(seal));
  assert.equal(sealed.manifest.status, "indexed");
  let coverage = await buildRangeCoverage(ledger, "day");
  assert.deepEqual(coverage.pending, []);
  assert.deepEqual(coverage.missing.map(i => i.numbers), [[3], [5]]);
  assert.equal(coverage.missing[0]!.reason, "explicit_absent");
  assert.equal(coverage.missing[0]!.component, "A17");
  const sealedView = coverage.ranges.find(view => view.sealed)!;
  assert.equal(sealedView.status, "missing_process");
  assert.equal(sealedView.complete, false);
  assert.ok(coverage.tasks.some(task => task.task === "obtain-process-evidence" && task.numbers?.includes(5)));

  // 后来补来第 3 页：受影响的 A17 缺口只剩 5。
  await ingestSheet(ledger, "field", rangeCsv([pageRow(3, { ticket: "T17", stage: "lift", note: "缺页补到" })]));
  coverage = await buildRangeCoverage(ledger, "day");
  assert.deepEqual(coverage.missing.map(i => i.numbers), [[5]]);
  assert.deepEqual(coverage.evidence.map(i => [i.from, i.to]), [[1, 4]]);
  const task = coverage.tasks.find(item => item.task === "obtain-process-evidence")!;
  assert.deepEqual(task.numbers, [5]);
  assert.equal(task.component, "A17");
});

test("即使编号全部收到，未收尾证明也不能宣布区间齐备", async t => {
  const { ledger } = await newLedger(t);
  await ingestSheet(ledger, "field", rangeCsv([
    pageRow(1), pageRow(2), pageRow(3), proofRow(1, 3, false),
  ]));
  let coverage = await buildRangeCoverage(ledger, "day");
  assert.equal(coverage.ranges[0]!.status, "open");
  assert.equal(coverage.ranges[0]!.complete, false);
  assert.deepEqual(coverage.complete, []);
  assert.deepEqual(coverage.pending, []);

  await ingestSheet(ledger, "field", rangeCsv([proofRow(1, 3, true)]));
  coverage = await buildRangeCoverage(ledger, "day");
  assert.equal(coverage.ranges.find(r => r.sealed)!.complete, true);
  assert.deepEqual(coverage.complete.map(c => c.from + "-" + c.to), ["1-3"]);
});

test("不同交班的范围互不混淆，来源作业段与登记票号分别生效", async t => {
  const { ledger } = await newLedger(t);
  const daySheet = rangeCsv([
    pageRow(1, { shift: "day", ticket: "T17", stage: "lift" }),
    pageRow(2, { shift: "day", ticket: "T17", stage: "lift" }),
    proofRow(1, 2, true, { shift: "day", ticket: "T17", stage: "lift" }),
  ]);
  await ingestSheet(ledger, "field", daySheet);
  const nightSheet = rangeCsv([
    pageRow(9, { shift: "night", ticket: "T17", stage: "lift" }),
    proofRow(9, 10, false, { shift: "night", ticket: "T17", stage: "lift" }),
  ]);
  await ingestSheet(ledger, "field", nightSheet);

  const day = await buildRangeCoverage(ledger, "day");
  assert.deepEqual(day.windows.map(w => w.shift), ["day"]);
  assert.deepEqual(day.complete.map(c => [c.from, c.to]), [[1, 2]]);
  const night = await buildRangeCoverage(ledger, "night");
  assert.deepEqual(night.windows.map(w => w.shift), ["night"]);
  assert.deepEqual(night.pending.map(i => i.numbers), [[10]]);

  // field 来源只许可 yard 作业段；给 annex 交班的证明应被行级拒绝。
  const badScope = rangeCsv([proofRow(1, 1, true, { shift: "annex", ticket: "TX", stage: "lift" })]);
  const badResult = await ingestSheet(ledger, "field", badScope);
  assert.equal(badResult.manifest.status, "indexed");
  const annex = await buildRangeCoverage(ledger, "annex");
  assert.deepEqual(annex.windows, []);
  const rejectedDay = await buildRangeCoverage(ledger, "day");
  // 该行 shift=annex，不出现在 day 报告；直接按 digest 查归档索引确认拒绝原因。
  const badId = { source: "field", digest: badResult.manifest.digest };
  const rows: RangeIndexedRow[] = [];
  for await (const raw of ledger.ranges.documents.rows(badId)) rows.push(raw as RangeIndexedRow);
  assert.equal(rows.some(r => r.kind === "range_rejected" && r.code === "range_source_scope"), true);
  assert.ok(rejectedDay.basis.rangeDocuments.length >= 3);

  // annex 来源在 annex 作业段可以登记 TX/D50 的 lift 范围。
  const annexOk = rangeCsv([
    pageRow(1, { shift: "annex", ticket: "TX", stage: "lift" }),
    proofRow(1, 1, true, { shift: "annex", ticket: "TX", stage: "lift" }),
  ]);
  await ingestSheet(ledger, "annex", annexOk);
  const annexCoverage = await buildRangeCoverage(ledger, "annex");
  assert.equal(annexCoverage.complete.length, 1);
  assert.equal(annexCoverage.ranges[0]!.component, "D50");
  await assert.rejects(buildRangeCoverage(ledger, "missing"), requestCode("shift_missing"));
});

test("逐字节分块接收与整块接收得到完全一致的覆盖结论，原文字节可定位", async t => {
  const first = await newLedger(t);
  const second = await newLedger(t);
  const sheet = rangeCsv([
    pageRow(1, { ticket: "T17", stage: "lift" }),
    pageRow(2, { ticket: "T17", stage: "lift" }),
    pageRow(4, { ticket: "T17", stage: "lift" }),
    proofRow(1, 5, true, { ticket: "T17", stage: "lift" }),
  ]);
  await ingestSheet(first.ledger, "field", sheet);
  await ingestSheet(second.ledger, "field", sheet, everyByte(sheet));
  const a = await buildRangeCoverage(first.ledger, "day");
  const b = await buildRangeCoverage(second.ledger, "day");
  assert.deepEqual(b, a);

  // 收尾证明与缺项引用都能按字节范围回读原始记录。
  const missing = a.missing[0]!;
  const proofRef = missing.references[0]!;
  const proofBytes = await first.ledger.ranges.documents.original(proofRef, proofRef.index, proofRef.span);
  assert.deepEqual(proofBytes.bytes, sheet.subarray(proofRef.span.start, proofRef.span.end));
  assert.match(proofBytes.bytes.toString("utf8"), /^proof,W1,/);
  const evidenceItem = a.evidence[0]!;
  const pageRef = evidenceItem.references[0]!;
  const pageBytes = await first.ledger.ranges.documents.original(pageRef, pageRef.index, pageRef.span);
  assert.deepEqual(pageBytes.bytes, sheet.subarray(pageRef.span.start, pageRef.span.end));
  assert.match(pageBytes.bytes.toString("utf8"), /^page,W1,/);
});

test("错误表头隔离整包，行级坏编号只拒绝该行且不改变区间", async t => {
  const { ledger } = await newLedger(t);
  const wrongHeader = Buffer.from("kind,window,seq\r\npage,W1,1\r\n");
  const broken = await ledger.ranges.ingest("field", chunks(wrongHeader), "text/csv");
  assert.equal(broken.manifest.status, "quarantined");
  assert.equal(broken.manifest.problem, "incorrect_header");
  assert.equal(broken.manifest.counts.indexed, 1);

  const badRows = rangeCsv([
    pageRow(0),
    pageRow("x" as unknown as number),
    proofRow(5, 2, true),
    proofRow(1, 2, "maybe" as unknown as boolean),
    proofRow(1, 2, true, { ticket: "unregistered" }),
    pageRow(1, { stage: "weld" }), // field 来源不含 weld
  ]);
  const accepted = await ingestSheet(ledger, "field", badRows);
  assert.equal(accepted.manifest.status, "indexed");
  const coverage = await buildRangeCoverage(ledger, "day");
  const codes = coverage.rejected.map(item => item.code).sort();
  assert.deepEqual(codes, [
    "range_bad_number", "range_bad_number", "range_bad_seal",
    "range_bad_span", "range_source_scope", "range_unknown_ticket",
  ]);
  assert.ok(coverage.tasks.some(task => task.task === "review-range-rejection"));
  // 唯一可能有效的编号页都被拒，窗口没有可确认区间。
  assert.deepEqual(coverage.confirmable, []);
  assert.deepEqual(coverage.quarantined.map(q => q.problem), ["incorrect_header"]);
  for (const rejection of coverage.rejected) {
    const original = await ledger.ranges.documents.original(rejection.original, rejection.original.index, rejection.original.span);
    assert.ok(original.bytes.length > 0);
  }
});

test("交班快照固化当时的范围结论，后续补页与收尾不改写旧快照，重启后保留", async t => {
  const { ledger, root, registry } = await newLedger(t);
  await ingestSheet(ledger, "field", rangeCsv([
    pageRow(1, { ticket: "T17", stage: "lift" }),
    pageRow(2, { ticket: "T17", stage: "lift" }),
    pageRow(4, { ticket: "T17", stage: "lift" }),
    proofRow(1, 5, false, { ticket: "T17", stage: "lift" }),
  ]));
  const first = await createHandoverSnapshot(ledger, "day", "第一次交班");
  assert.equal(first.replay, false);
  assert.equal(first.snapshot.report.coverage.pending.length, 2);
  assert.equal(first.snapshot.basis.rangeDocuments.length, 1);

  // 相同内容重复交班返回同一份快照。
  const repeat = await createHandoverSnapshot(ledger, "day", "第一次交班");
  assert.equal(repeat.replay, true);
  assert.equal(repeat.snapshot.id, first.snapshot.id);

  // 后来收尾并补页：实时结论改变。
  await ingestSheet(ledger, "field", rangeCsv([proofRow(1, 5, true, { ticket: "T17", stage: "lift" })]));
  await ingestSheet(ledger, "field", rangeCsv([pageRow(3, { ticket: "T17", stage: "lift" })]));
  const live = await buildRangeCoverage(ledger, "day");
  assert.deepEqual(live.pending, []);
  assert.deepEqual(live.missing.map(i => i.numbers), [[5]]);

  // 按旧快照重新查看：待定项仍因缺页而未确认。
  const old = await ledger.handovers.get("day", first.snapshot.id);
  assert.equal(old.note, "第一次交班");
  assert.deepEqual(old.report.coverage.pending.map(i => i.numbers), [[3], [5]]);
  assert.equal(old.report.coverage.pending[0]!.reason, "missing_page");
  const list = await ledger.handovers.list("day");
  assert.equal(list.length, 1);
  assert.equal(list[0]!.pendingCount, 2);

  const second = await createHandoverSnapshot(ledger, "day", "第二次交班");
  assert.notEqual(second.snapshot.id, first.snapshot.id);
  assert.equal((await ledger.handovers.list("day")).length, 2);

  // 重启后快照与编号归档都在。
  const restarted = new Ledger(registry, root);
  await restarted.initialize();
  const restoredOld = await restarted.handovers.get("day", first.snapshot.id);
  assert.deepEqual(restoredOld.report.coverage, old.report.coverage);
  const restoredLive = await buildRangeCoverage(restarted, "day");
  assert.deepEqual(restoredLive.missing.map(i => i.numbers), [[5]]);
});

test("HTTP 入口提供覆盖、快照与编号原档回读，JSON 编号包同样生效", async t => {
  const { ledger } = await newLedger(t);
  const service = evidenceService(ledger);
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  const address = service.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const sheet = rangeCsv([
      pageRow(1, { ticket: "T17", stage: "lift" }),
      pageRow(2, { ticket: "T17", stage: "lift" }),
      proofRow(1, 3, false, { ticket: "T17", stage: "lift" }),
    ]);
    const upload = await fetch(`${base}/range-imports/field`, {
      method: "POST", headers: { "Content-Type": "text/csv" }, body: sheet,
    });
    assert.equal(upload.status, 201);
    const uploaded = await upload.json() as { manifest: { digest: string; status: string } };
    assert.equal(uploaded.manifest.status, "indexed");

    const coverage = await (await fetch(`${base}/shifts/day/coverage`)).json() as {
      pending: Array<{ numbers: number[] }>; windows: unknown[];
    };
    assert.deepEqual(coverage.pending.map(i => i.numbers), [[3]]);
    assert.equal(coverage.windows.length, 1);

    // 既有交班入口现在附带 coverage 三段结果，原有字段保留。
    const shift = await (await fetch(`${base}/shifts/day`)).json() as {
      shift: string; complete: string[]; coverage: { pending: unknown[] };
    };
    assert.equal(shift.shift, "day");
    assert.ok(Array.isArray(shift.complete));
    assert.equal(shift.coverage.pending.length, 1);

    // 快照走 HTTP。
    const created = await fetch(`${base}/shifts/day/handovers`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: "HTTP 交班" }),
    });
    assert.equal(created.status, 201);
    const snapshot = await created.json() as { id: string };
    const list = await (await fetch(`${base}/shifts/day/handovers`)).json() as {
      handovers: Array<{ id: string }>;
    };
    assert.equal(list.handovers.length, 1);
    const got = await (await fetch(`${base}/shifts/day/handovers/${snapshot.id}`)).json() as { id: string; note: string };
    assert.equal(got.id, snapshot.id);
    assert.equal(got.note, "HTTP 交班");
    const missingSnapshot = await fetch(`${base}/shifts/day/handovers/H-deadbeefdeadbeefdead`);
    assert.equal(missingSnapshot.status, 404);

    // 编号行分页与原始字节回读。
    const group = `${base}/range-imports/field/${uploaded.manifest.digest}`;
    const page = await (await fetch(`${group}/rows?limit=2`)).json() as {
      rows: Array<{ index: number; span: { start: number; end: number } }>; next: number | null;
    };
    assert.equal(page.rows.length, 2);
    const dataRow = page.rows[1]!;
    const raw = await fetch(`${group}/raw/${dataRow.index}?start=${dataRow.span.start}&end=${dataRow.span.end}`);
    assert.equal(raw.status, 200);
    const rawBytes = Buffer.from(await raw.arrayBuffer());
    assert.deepEqual(rawBytes, sheet.subarray(dataRow.span.start, dataRow.span.end));

    // JSON 编号包：desk 来源 align 工序，封闭 [1,2] 仅收到 1 -> 明确缺少 2。
    const jsonRes = await fetch(`${base}/range-imports/desk`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        shift: "day", window: "W-JSON",
        pages: [{ seq: 1, ticket: "T17", stage: "align" }],
        proofs: [{ from: 1, to: 2, sealed: true, ticket: "T17", stage: "align" }],
      }),
    });
    assert.equal(jsonRes.status, 201);
    const filtered = await (await fetch(`${base}/shifts/day/coverage?window=W-JSON`)).json() as {
      missing: Array<{ numbers: number[]; component?: string }>;
    };
    assert.deepEqual(filtered.missing.map(i => i.numbers), [[2]]);
    assert.equal(filtered.missing[0]!.component, "A17");

    // 不支持的媒体类型。
    const badMedia = await fetch(`${base}/range-imports/field`, {
      method: "POST", headers: { "Content-Type": "text/plain" }, body: "x",
    });
    assert.equal(badMedia.status, 415);
  } finally {
    service.close();
    await once(service, "close");
  }
});
