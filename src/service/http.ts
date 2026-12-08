import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { RequestError } from "../ledger/contracts.js";
import type { Ledger } from "../ledger/receive.js";
import { isId } from "../register/registry.js";
import { reviewShift } from "../shift/review.js";
import type { ComponentReview } from "../shift/review.js";
import { deskReport } from "../shift/desk.js";
import { createHandoverSnapshot } from "../shift/handovers.js";
import { buildHandoverReport, buildRangeCoverage } from "../ranges/coverage.js";
import { describeDocument, summarizeEntries } from "../ledger/audit.js";
import { verifyArchive } from "../ledger/verify.js";
import type { Span } from "../tabular/csv.js";

function send(response: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data) + "\n";
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function safeInteger(value: string, min: number, max: number): number {
  const parsed = Number(value);
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(parsed) ||
      parsed < min || parsed > max) {
    throw new RequestError(400, "number_format", "索引或范围参数无效");
  }
  return parsed;
}

function queryKeys(url: URL, keys: string[]): void {
  for (const key of url.searchParams.keys()) {
    if (!keys.includes(key) || url.searchParams.getAll(key).length !== 1) {
      throw new RequestError(400, "query_fields", "存在重复或未识别的查询参数");
    }
  }
}

function spanParameter(url: URL): Span | undefined {
  const { searchParams } = url;
  const start = searchParams.get("start");
  const end = searchParams.get("end");
  if (start === null && end === null) return undefined;
  if (start === null || end === null) {
    throw new RequestError(400, "span_pair", "预期字节范围需要同时给出 start 和 end");
  }
  const from = safeInteger(start, 0, Number.MAX_SAFE_INTEGER);
  return { start: from, end: safeInteger(end, from + 1, Number.MAX_SAFE_INTEGER) };
}

function method(request: IncomingMessage, response: ServerResponse, expected: string): void {
  if (request.method === expected) return;
  response.setHeader("Allow", expected);
  throw new RequestError(405, "method", "请求方法不适用于此入口");
}

async function readOptionalJsonObject(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.byteLength;
    if (size > 1024 * 1024) throw new RequestError(413, "body_limit", "请求体超过 1 MiB");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "json_body", "请求体不是有效 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RequestError(400, "json_body", "请求体应为 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

function summarizeRangePage(rows: Array<{ kind: string }>): { pages: number; proofs: number; rejected: number } {
  const summary = { pages: 0, proofs: 0, rejected: 0 };
  for (const row of rows) {
    if (row.kind === "range_page") summary.pages++;
    else if (row.kind === "range_proof") summary.proofs++;
    else if (row.kind === "range_rejected") summary.rejected++;
  }
  return summary;
}

async function route(
  ledger: Ledger,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const target = request.url;
  if (!target?.startsWith("/") || target.startsWith("//")) {
    throw new RequestError(400, "request_target", "请求路径无效");
  }
  const url = new URL(target, "http://127.0.0.1");
  const parts = url.pathname.split("/").slice(1);
  const [resource, id, digest, detail, row] = parts;
  if (resource === "health" && parts.length === 1) {
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, { ready: true });
    return;
  }

  if (!isId(id)) throw new RequestError(404, "route", "入口不存在");
  if (resource === "shifts" && parts.length === 3 && digest === "desk") {
    method(request, response, "GET");
    queryKeys(url, ["contains", "status", "after", "limit"]);
    const status = url.searchParams.get("status");
    const contains = url.searchParams.get("contains") ?? undefined;
    if (status !== null && !["complete", "incomplete", "blocked"].includes(status)) {
      throw new RequestError(400, "desk_status", "未知的复核状态");
    }
    if (contains !== undefined && !isId(contains)) {
      throw new RequestError(400, "desk_filter", "构件筛选值无效");
    }
    const after = url.searchParams.get("after") ?? undefined;
    const limit = safeInteger(url.searchParams.get("limit") ?? "20", 1, 100);
    send(response, 200, deskReport(await reviewShift(ledger,id), {
      status: status as ComponentReview["status"] | undefined ?? undefined,
      contains, after, limit,
    }));
    return;
  }
  if (resource === "shifts" && parts.length === 3 && digest === "coverage") {
    method(request, response, "GET");
    queryKeys(url, ["window", "source"]);
    const window = url.searchParams.get("window") ?? undefined;
    const source = url.searchParams.get("source") ?? undefined;
    if (window !== undefined && !isId(window)) {
      throw new RequestError(400, "coverage_filter", "材料窗口编号无效");
    }
    if (source !== undefined && !isId(source)) {
      throw new RequestError(400, "coverage_filter", "来源编号无效");
    }
    send(response, 200, await buildRangeCoverage(ledger, id, { window, source }));
    return;
  }
  if (resource === "shifts" && parts.length === 3 && digest === "handovers") {
    queryKeys(url, []);
    if (request.method === "GET") {
      send(response, 200, { shift: id, handovers: await ledger.handovers.list(id) });
      return;
    }
    if (request.method === "POST") {
      const body = await readOptionalJsonObject(request);
      const note = body.note;
      if (note !== undefined && typeof note !== "string") {
        throw new RequestError(400, "handover_note", "交班备注应为字符串");
      }
      const result = await createHandoverSnapshot(ledger, id, typeof note === "string" ? note : undefined);
      send(response, result.replay ? 200 : 201, result.snapshot);
      return;
    }
    response.setHeader("Allow", "GET, POST");
    throw new RequestError(405, "method", "请求方法不适用于此入口");
  }
  if (resource === "shifts" && parts.length === 4 && digest === "handovers" && detail) {
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, await ledger.handovers.get(id, detail));
    return;
  }
  if (resource === "shifts" && parts.length === 2) {
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, await buildHandoverReport(ledger, id));
    return;
  }

  if (resource === "range-imports" && parts.length === 2) {
    method(request, response, "POST");
    queryKeys(url, []);
    const media = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (media !== "text/csv" && media !== "application/json") {
      throw new RequestError(415, "media_type", "请上传 text/csv 编号窗口表或 application/json 编号包");
    }
    if (request.headers["content-encoding"]) {
      throw new RequestError(415, "media_type", "请上传未压缩的编号材料");
    }
    const length = request.headers["content-length"];
    if (length !== undefined && Number(length) > ledger.limits.uploadBytes) {
      throw new RequestError(413, "upload_limit", "材料包超过接收字节上限");
    }
    const intake = await ledger.ranges.ingest(
      id, request.iterator({ destroyOnReturn: false }),
      media === "application/json" ? "application/json" : "text/csv",
    );
    send(response, intake.replay ? 200 : 201, intake);
    return;
  }
  if (resource === "range-imports" && parts.length >= 3) {
    method(request, response, "GET");
    const document = { source: id, digest: digest ?? "" };
    if (parts.length === 3) {
      queryKeys(url, []);
      send(response, 200, await ledger.ranges.manifest(document));
      return;
    }
    if (parts.length === 4 && detail === "rows") {
      queryKeys(url, ["after", "limit"]);
      const after = safeInteger(url.searchParams.get("after") ?? "0", 0, Number.MAX_SAFE_INTEGER);
      const limit = safeInteger(url.searchParams.get("limit") ?? "20", 1, 100);
      const page = await ledger.ranges.documents.page(document, after, limit);
      send(response, 200, { ...page, decisionCounts: summarizeRangePage(page.rows) });
      return;
    }
    if (parts.length === 5 && detail === "raw" && row) {
      queryKeys(url, ["start", "end"]);
      const index = safeInteger(row, 1, Number.MAX_SAFE_INTEGER);
      const { span, bytes } = await ledger.ranges.documents.original(document, index, spanParameter(url));
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": bytes.length,
        "X-Record-Start": span.start,
        "X-Record-End": span.end,
        "Cache-Control": "no-store",
      });
      response.end(bytes);
      return;
    }
  }

  if (resource !== "imports") throw new RequestError(404, "route", "入口不存在");
  if (parts.length === 2) {
    method(request, response, "POST");
    queryKeys(url, []);
    const media = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (media !== "text/csv" || request.headers["content-encoding"]) {
      throw new RequestError(415, "media_type", "请上传未压缩的 text/csv");
    }
    const length = request.headers["content-length"];
    if (length !== undefined && Number(length) > ledger.limits.uploadBytes) {
      throw new RequestError(413, "upload_limit", "材料包超过接收字节上限");
    }
    const intake = await ledger.ingest(id, request.iterator({ destroyOnReturn: false }));
    send(response, intake.replay ? 200 : 201, intake);
    return;
  }

  method(request, response, "GET");
  const document = { source: id, digest: digest ?? "" };
  if (parts.length === 3) {
    queryKeys(url, []);
    send(response, 200, await ledger.documents.manifest(document));
    return;
  }
  if (parts.length === 4 && detail === "audit") {
    queryKeys(url, []);
    send(response, 200, await describeDocument(ledger, document));
    return;
  }
  if (parts.length === 4 && detail === "verify") {
    queryKeys(url, []);
    send(response, 200, await verifyArchive(ledger, document));
    return;
  }
  if (parts.length === 4 && detail === "rows") {
    queryKeys(url, ["after", "limit"]);
    const after = safeInteger(url.searchParams.get("after") ?? "0", 0, Number.MAX_SAFE_INTEGER);
    const limit = safeInteger(url.searchParams.get("limit") ?? "20", 1, 100);
    const page = await ledger.documents.page(document, after, limit);
    send(response, 200, {...page, decisionCounts: summarizeEntries(page.rows)});
    return;
  }
  if (parts.length === 5 && detail === "raw" && row) {
    queryKeys(url, ["start", "end"]);
    const index = safeInteger(row, 1, Number.MAX_SAFE_INTEGER);
    const { span, bytes } = await ledger.documents.original(document, index, spanParameter(url));
    response.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": bytes.length,
      "X-Record-Start": span.start,
      "X-Record-End": span.end,
      "Cache-Control": "no-store",
    });
    response.end(bytes);
    return;
  }
  throw new RequestError(404, "route", "入口不存在");
}

export function evidenceService(
  ledger: Ledger,
  onError: (error: unknown) => void = error => console.error("交班服务异常", error),
): Server {
  const server = createServer({
    requestTimeout: 120_000,
    keepAliveTimeout: 3_000,
    maxHeaderSize: 8 * 1024,
  }, (request, response) => {
    void route(ledger, request, response).catch(error => {
      if (!(error instanceof RequestError)) onError(error);
      if (!request.complete) request.resume();
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (!request.complete) response.setHeader("Connection", "close");
      if (error instanceof RequestError) {
        send(response, error.status, { code: error.code, message: error.message });
      } else {
        send(response, 500, { code: "internal", message: "档案服务暂时无法处理请求" });
      }
    });
  });
  server.headersTimeout = 15_000;
  server.maxRequestsPerSocket = 200;
  return server;
}
