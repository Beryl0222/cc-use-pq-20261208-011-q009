import type { CsvRecord, CsvFault, Span } from "../tabular/csv.js";
import { isStage, isId } from "../register/registry.js";
import type { Registry, Source, Stage } from "../register/registry.js";
import type { IndexedHeader } from "../ledger/contracts.js";
import { RequestError } from "../ledger/contracts.js";
import { isValidSeq } from "./model.js";

/**
 * 编号窗口表（UTF-8 CSV，CRLF 记录，引号规则与证据表一致）。
 *
 * 同一张表可以携带两类行：
 * - page ：来源窗口实际收到的一个编号页，seq 是来源连续编号；可经 evidence
 *          关联到已归档的工序证据，或经 ticket/stage 直接定位构件与工序。
 * - proof：来源确认的连续编号范围；sealed=true 表示窗口已完整收尾。
 *
 * 列顺序即契约，表头必须逐字匹配；格式错误使整包隔离，行级错误只拒绝该行。
 */
export const RANGE_SHEET_HEADER = [
  "kind", "window", "seq", "from", "to", "shift", "ticket", "stage",
  "sealed", "evidence", "note",
] as const;

export type RangeRowKind = "page" | "proof";

export type RangeRejectionCode =
  | "range_field_count"
  | "range_field_value"
  | "range_bad_kind"
  | "range_bad_number"
  | "range_bad_span"
  | "range_bad_seal"
  | "range_unknown_shift"
  | "range_unknown_ticket"
  | "range_source_scope";

export interface RangeAnchor {
  index: number;
  span: Span;
}

export interface RangePageRow extends RangeAnchor {
  kind: "range_page";
  window: string;
  seq: number;
  shift: string;
  evidenceId?: string;
  ticket?: string;
  stage?: Stage;
  component?: string;
  note: string;
}

export interface RangeProofRow extends RangeAnchor {
  kind: "range_proof";
  window: string;
  shift: string;
  from: number;
  to: number;
  sealed: boolean;
  ticket?: string;
  stage?: Stage;
  component?: string;
  note: string;
}

export interface RangeRejectedRow extends RangeAnchor {
  kind: "range_rejected";
  code: RangeRejectionCode;
  window?: string;
  shift?: string;
  seq?: number;
  component?: string;
}

export interface RangeHeaderRow extends IndexedHeader {
  format?: "csv" | "json";
}

export type RangeIndexedRow =
  | RangeHeaderRow
  | RangePageRow
  | RangeProofRow
  | RangeRejectedRow
  | CsvFault;

export function matchesRangeHeader(fields: string[]): boolean {
  return fields.length === RANGE_SHEET_HEADER.length &&
    RANGE_SHEET_HEADER.every((name, index) => fields[index] === name);
}

function positiveInteger(text: string | undefined): number | undefined {
  if (typeof text !== "string" || !/^[0-9]+$/.test(text)) return undefined;
  const value = Number(text);
  return isValidSeq(value) ? value : undefined;
}

interface Claimed {
  window?: string;
  shift?: string;
  seq?: number;
  component?: string;
}

function reject(anchor: RangeAnchor, code: RangeRejectionCode, claimed: Claimed = {}): RangeRejectedRow {
  return { kind: "range_rejected", ...anchor, code, ...claimed };
}

function scopeComponent(
  registry: Registry,
  source: Source,
  shiftId: string,
  ticket: string | undefined,
  stage: Stage | undefined,
): { component?: string; code?: RangeRejectionCode } {
  const shift = registry.shift(shiftId);
  if (!shift) return { code: "range_unknown_shift" };
  let component: string | undefined;
  if (ticket !== undefined) {
    const registration = registry.registration(shiftId, ticket);
    if (!registration) return { code: "range_unknown_ticket" };
    component = registration.component;
  }
  if (stage !== undefined) {
    if (!source.stages.includes(stage) || !source.areas.includes(shift.area)) {
      return { component, code: "range_source_scope" };
    }
  }
  return { component };
}

/** 解释一条编号窗口 CSV 记录；行级问题返回 range_rejected，不抛异常。 */
export function interpretRangeRow(record: CsvRecord, source: Source, registry: Registry): RangePageRow | RangeProofRow | RangeRejectedRow {
  const [kindRaw, windowRaw, seqRaw, fromRaw, toRaw, shiftRaw, ticketRaw, stageRaw, sealedRaw, evidenceRaw, noteRaw] = record.fields;
  const anchor: RangeAnchor = { index: record.index, span: record.span };
  if (record.fields.length !== RANGE_SHEET_HEADER.length) {
    return reject(anchor, "range_field_count");
  }
  const window = windowRaw ?? "";
  const shift = shiftRaw ?? "";
  const claimed: Claimed = {
    ...(isId(window) ? { window } : {}),
    ...(isId(shift) ? { shift } : {}),
  };
  if (kindRaw !== "page" && kindRaw !== "proof") {
    return reject(anchor, "range_bad_kind", claimed);
  }
  if (!isId(window) || !isId(shift)) {
    return reject(anchor, "range_field_value", claimed);
  }
  if (!registry.shift(shift)) {
    return reject(anchor, "range_unknown_shift", claimed);
  }
  const ticket = ticketRaw && ticketRaw !== "" ? ticketRaw : undefined;
  if (ticket !== undefined && !isId(ticket)) {
    return reject(anchor, "range_field_value", { ...claimed });
  }
  const stage = stageRaw && stageRaw !== "" ? stageRaw : undefined;
  if (stage !== undefined && !isStage(stage)) {
    return reject(anchor, "range_field_value", claimed);
  }
  const scope = scopeComponent(registry, source, shift, ticket, stage);
  if (scope.code) {
    return reject(anchor, scope.code, { ...claimed, ...(scope.component ? { component: scope.component } : {}) });
  }
  const note = noteRaw ?? "";

  if (kindRaw === "page") {
    const seq = positiveInteger(seqRaw);
    if (seq === undefined) return reject(anchor, "range_bad_number", claimed);
    const evidenceId = evidenceRaw && evidenceRaw !== "" ? evidenceRaw : undefined;
    if (evidenceId !== undefined && !isId(evidenceId)) {
      return reject(anchor, "range_field_value", { ...claimed, seq });
    }
    return {
      kind: "range_page", ...anchor, window, seq, shift, note,
      ...(evidenceId ? { evidenceId } : {}),
      ...(ticket ? { ticket } : {}),
      ...(stage ? { stage } : {}),
      ...(scope.component ? { component: scope.component } : {}),
    };
  }

  const from = positiveInteger(fromRaw);
  const to = positiveInteger(toRaw);
  if (from === undefined || to === undefined) {
    return reject(anchor, "range_bad_number", claimed);
  }
  if (from > to) return reject(anchor, "range_bad_span", claimed);
  if (sealedRaw !== "true" && sealedRaw !== "false") {
    return reject(anchor, "range_bad_seal", claimed);
  }
  return {
    kind: "range_proof", ...anchor, window, shift, from, to,
    sealed: sealedRaw === "true", note,
    ...(ticket ? { ticket } : {}),
    ...(stage ? { stage } : {}),
    ...(scope.component ? { component: scope.component } : {}),
  };
}

/** JSON 编号包的输入形状；字段全部可选但至少要有 pages/proofs 之一。 */
export interface RangePackageInput {
  shift?: string;
  window?: string;
  note?: string;
  pages?: Array<{
    seq: unknown;
    window?: unknown;
    shift?: unknown;
    ticket?: unknown;
    stage?: unknown;
    evidence?: unknown;
    note?: unknown;
  }>;
  proofs?: Array<{
    from: unknown;
    to: unknown;
    sealed?: unknown;
    window?: unknown;
    shift?: unknown;
    ticket?: unknown;
    stage?: unknown;
    note?: unknown;
  }>;
}

export type JsonRangeRow = RangePageRow | RangeProofRow | RangeRejectedRow;

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * 把 JSON 编号包规范化为带锚点的索引行。JSON 没有逐记录字节边界，
 * 所有行的 span 统一指向整包原字节（由调用方填入包长）。
 * 包结构本身非法时抛 400；单行问题降级为 range_rejected。
 */
export function interpretRangePackage(
  input: unknown,
  source: Source,
  registry: Registry,
  packageSpan: Span,
): JsonRangeRow[] {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new RequestError(400, "range_package", "编号包应为 JSON 对象");
  }
  const data = input as Record<string, unknown>;
  const pages = data.pages;
  const proofs = data.proofs;
  if ((pages !== undefined && !Array.isArray(pages)) || (proofs !== undefined && !Array.isArray(proofs))) {
    throw new RequestError(400, "range_package", "pages 与 proofs 应为数组");
  }
  if ((!pages || pages.length === 0) && (!proofs || proofs.length === 0)) {
    throw new RequestError(400, "range_package", "编号包至少包含一条 page 或 proof");
  }
  const defaultShift = asString(data.shift);
  const defaultWindow = asString(data.window);
  const rows: JsonRangeRow[] = [];
  let index = 2;
  const anchor = (): RangeAnchor => ({ index: index++, span: { ...packageSpan } });

  for (const item of pages ?? []) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      rows.push(reject(anchor(), "range_field_value"));
      continue;
    }
    const row = item as Record<string, unknown>;
    const seq = isValidSeq(row.seq) ? row.seq : undefined;
    const window = asString(row.window) ?? defaultWindow;
    const shift = asString(row.shift) ?? defaultShift;
    const ticket = asString(row.ticket);
    const stageRaw = asString(row.stage);
    const stage = stageRaw && isStage(stageRaw) ? stageRaw : undefined;
    const evidenceId = asString(row.evidence);
    const note = asString(row.note) ?? asString(data.note) ?? "";
    const claimed: Claimed = {
      ...(window && isId(window) ? { window } : {}),
      ...(shift && isId(shift) ? { shift } : {}),
      ...(seq !== undefined ? { seq } : {}),
    };
    if (seq === undefined) { rows.push(reject(anchor(), "range_bad_number", claimed)); continue; }
    if (!window || !isId(window) || !shift || !isId(shift)) {
      rows.push(reject(anchor(), "range_field_value", claimed)); continue;
    }
    if (!registry.shift(shift)) { rows.push(reject(anchor(), "range_unknown_shift", claimed)); continue; }
    if (ticket !== undefined && ticket !== "" && !isId(ticket)) {
      rows.push(reject(anchor(), "range_field_value", claimed)); continue;
    }
    if (stageRaw !== undefined && stageRaw !== "" && stage === undefined) {
      rows.push(reject(anchor(), "range_field_value", claimed)); continue;
    }
    const scope = scopeComponent(registry, source, shift, ticket && ticket !== "" ? ticket : undefined, stage);
    if (scope.code) {
      rows.push(reject(anchor(), scope.code, { ...claimed, ...(scope.component ? { component: scope.component } : {}) }));
      continue;
    }
    if (evidenceId !== undefined && evidenceId !== "" && !isId(evidenceId)) {
      rows.push(reject(anchor(), "range_field_value", claimed)); continue;
    }
    rows.push({
      kind: "range_page", ...anchor(), window, seq, shift, note,
      ...(evidenceId ? { evidenceId } : {}),
      ...(ticket ? { ticket } : {}),
      ...(stage ? { stage } : {}),
      ...(scope.component ? { component: scope.component } : {}),
    });
  }

  for (const item of proofs ?? []) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      rows.push(reject(anchor(), "range_field_value"));
      continue;
    }
    const row = item as Record<string, unknown>;
    const from = isValidSeq(row.from) ? row.from : undefined;
    const to = isValidSeq(row.to) ? row.to : undefined;
    const window = asString(row.window) ?? defaultWindow;
    const shift = asString(row.shift) ?? defaultShift;
    const ticket = asString(row.ticket);
    const stageRaw = asString(row.stage);
    const stage = stageRaw && isStage(stageRaw) ? stageRaw : undefined;
    const sealed = row.sealed === true || row.sealed === "true";
    const hasSeal = row.sealed === true || row.sealed === false || row.sealed === "true" || row.sealed === "false";
    const note = asString(row.note) ?? asString(data.note) ?? "";
    const claimed: Claimed = {
      ...(window && isId(window) ? { window } : {}),
      ...(shift && isId(shift) ? { shift } : {}),
    };
    if (from === undefined || to === undefined) { rows.push(reject(anchor(), "range_bad_number", claimed)); continue; }
    if (from > to) { rows.push(reject(anchor(), "range_bad_span", claimed)); continue; }
    if (!window || !isId(window) || !shift || !isId(shift)) {
      rows.push(reject(anchor(), "range_field_value", claimed)); continue;
    }
    if (!registry.shift(shift)) { rows.push(reject(anchor(), "range_unknown_shift", claimed)); continue; }
    if (ticket !== undefined && ticket !== "" && !isId(ticket)) {
      rows.push(reject(anchor(), "range_field_value", claimed)); continue;
    }
    if (stageRaw !== undefined && stageRaw !== "" && stage === undefined) {
      rows.push(reject(anchor(), "range_field_value", claimed)); continue;
    }
    const scope = scopeComponent(registry, source, shift, ticket && ticket !== "" ? ticket : undefined, stage);
    if (scope.code) {
      rows.push(reject(anchor(), scope.code, { ...claimed, ...(scope.component ? { component: scope.component } : {}) }));
      continue;
    }
    if (!hasSeal) { rows.push(reject(anchor(), "range_bad_seal", claimed)); continue; }
    rows.push({
      kind: "range_proof", ...anchor(), window, shift, from, to, sealed, note,
      ...(ticket ? { ticket } : {}),
      ...(stage ? { stage } : {}),
      ...(scope.component ? { component: scope.component } : {}),
    });
  }
  return rows;
}
