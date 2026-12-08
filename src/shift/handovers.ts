import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { syncDirectory } from "../ledger/documents.js";
import { RequestError } from "../ledger/contracts.js";
import type { Ledger } from "../ledger/receive.js";
import { stableStringify } from "../ranges/model.js";
import type { RangeCoverage } from "../ranges/model.js";
import { buildHandoverReport } from "../ranges/coverage.js";
import type { ShiftReview } from "./review.js";

/**
 * 交班快照：把某一次交班实际使用的证据档与编号范围固化为不可变报告。
 * 之后补页、收尾或新范围到达都不会改写旧快照；按旧接收窗口/快照重新查看时，
 * 当时因缺页而未确认的待定项仍保持 pending / missing_page。
 */
export interface HandoverSnapshot {
  schema: 1;
  id: string;
  shift: string;
  createdAt: string;
  note?: string;
  basis: RangeCoverage["basis"];
  report: ShiftReview & { coverage: RangeCoverage };
}

export interface HandoverMetadata {
  id: string;
  shift: string;
  createdAt: string;
  note?: string;
  basis: RangeCoverage["basis"];
  complete: string[];
  missingCount: number;
  pendingCount: number;
}

const SNAPSHOT_ID_RE = /^H-[0-9a-f]{20}$/;
const NOTE_LIMIT = 500;

export class HandoverStore {
  private readonly directory: string;

  constructor(root: string) {
    this.directory = join(root, "handovers");
  }

  async open(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
  }

  private shiftDirectory(shift: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(shift)) {
      throw new RequestError(400, "shift_id", "交班编号无效");
    }
    return join(this.directory, shift);
  }

  private file(shift: string, id: string): string {
    if (!SNAPSHOT_ID_RE.test(id)) throw new RequestError(400, "snapshot_id", "交班快照编号无效");
    return join(this.shiftDirectory(shift), `${id}.json`);
  }

  /** 内容寻址保存：相同交班内容重复提交返回同一份快照（replay=true）。 */
  async save(snapshot: HandoverSnapshot): Promise<{ snapshot: HandoverSnapshot; replay: boolean }> {
    const dir = this.shiftDirectory(snapshot.shift);
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${snapshot.id}.json`);
    try {
      const existing = JSON.parse(await readFile(path, "utf8")) as HandoverSnapshot;
      return { snapshot: existing, replay: true };
    } catch (error) {
      if (!(error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT")) throw error;
    }
    const temporary = join(dir, `.${snapshot.id}.${process.pid}.tmp`);
    await writeFile(temporary, JSON.stringify(snapshot) + "\n", { mode: 0o600 });
    await rename(temporary, path);
    await syncDirectory(dir);
    return { snapshot, replay: false };
  }

  async list(shift: string): Promise<HandoverMetadata[]> {
    const dir = this.shiftDirectory(shift);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (error) {
      if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const metadata: HandoverMetadata[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const snapshot = JSON.parse(await readFile(join(dir, entry), "utf8")) as HandoverSnapshot;
      metadata.push(toMetadata(snapshot));
    }
    return metadata.sort((a, b) =>
      a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? -1 : 1);
  }

  async get(shift: string, id: string): Promise<HandoverSnapshot> {
    const path = this.file(shift, id);
    try {
      return JSON.parse(await readFile(path, "utf8")) as HandoverSnapshot;
    } catch (error) {
      if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new RequestError(404, "handover_missing", "没有这份交班快照");
      }
      throw error;
    }
  }
}

function toMetadata(snapshot: HandoverSnapshot): HandoverMetadata {
  return {
    id: snapshot.id,
    shift: snapshot.shift,
    createdAt: snapshot.createdAt,
    ...(snapshot.note ? { note: snapshot.note } : {}),
    basis: snapshot.basis,
    complete: snapshot.report.complete,
    missingCount: snapshot.report.coverage.missing.reduce((sum, item) => sum + item.count, 0),
    pendingCount: snapshot.report.coverage.pending.reduce((sum, item) => sum + item.count, 0),
  };
}

export function snapshotIdFor(shiftId: string, note: string | undefined, report: unknown): string {
  const digest = createHash("sha256")
    .update(stableStringify({ shift: shiftId, note: note ?? null, report }))
    .digest("hex")
    .slice(0, 20);
  return `H-${digest}`;
}

/** 计算当前交班全貌并固化为快照；快照只增不改。 */
export async function createHandoverSnapshot(
  ledger: Ledger,
  shiftId: string,
  note?: string,
): Promise<{ snapshot: HandoverSnapshot; replay: boolean }> {
  if (note !== undefined && (typeof note !== "string" || note.length > NOTE_LIMIT)) {
    throw new RequestError(400, "handover_note", `交班备注最多 ${NOTE_LIMIT} 字`);
  }
  const report = await buildHandoverReport(ledger, shiftId);
  const id = snapshotIdFor(shiftId, note, report);
  const snapshot: HandoverSnapshot = {
    schema: 1,
    id,
    shift: shiftId,
    createdAt: new Date().toISOString(),
    ...(note ? { note } : {}),
    basis: report.coverage.basis,
    report,
  };
  return ledger.handovers.save(snapshot);
}
