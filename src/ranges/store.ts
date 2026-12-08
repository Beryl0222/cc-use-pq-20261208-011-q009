import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { CsvParser } from "../tabular/csv.js";
import type { CsvEvent } from "../tabular/csv.js";
import { Documents, syncDirectory } from "../ledger/documents.js";
import { LIMITS, RequestError } from "../ledger/contracts.js";
import type { ImportResult, IntakeLimits, Manifest } from "../ledger/contracts.js";
import type { Registry, Source } from "../register/registry.js";
import {
  interpretRangePackage,
  interpretRangeRow,
  matchesRangeHeader,
} from "./sheet.js";
import type {
  RangeIndexedRow,
  RangePageRow,
  RangeProofRow,
  RangeRejectedRow,
} from "./sheet.js";

export interface RangeManifest extends Manifest {
  channel: "range-sheet";
  counts: Manifest["counts"] & { pages: number; proofs: number };
}

export type RangeImportResult = ImportResult & { manifest: RangeManifest };

async function append(file: FileHandle, content: Buffer | string): Promise<void> {
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  let written = 0;
  while (written < bytes.byteLength) {
    const { bytesWritten } = await file.write(bytes, written, bytes.byteLength - written, null);
    if (!bytesWritten) throw new Error("写入编号归档失败");
    written += bytesWritten;
  }
}

async function writeManifest(stage: string, manifest: RangeManifest): Promise<void> {
  const receipt = await open(join(stage, "manifest.json"), "wx", 0o600);
  try {
    await receipt.writeFile(JSON.stringify(manifest) + "\n");
    await receipt.sync();
  } finally {
    await receipt.close();
  }
}

class RangeSheetIntake {
  private readonly hash = createHash("sha256");
  private readonly parser: CsvParser;
  private bytes = 0;
  private counts = { pages: 0, proofs: 0, rejected: 0, indexed: 0 };
  private problem: Manifest["problem"];

  constructor(
    private readonly registry: Registry,
    private readonly source: Source,
    private readonly limits: IntakeLimits,
  ) {
    this.parser = new CsvParser({ recordBytes: limits.recordBytes, fields: limits.fields });
  }

  async copy(
    input: AsyncIterable<Uint8Array>,
    raw: FileHandle,
    index: FileHandle,
  ): Promise<RangeManifest> {
    for await (const chunk of input) {
      if (chunk.byteLength > this.limits.uploadBytes - this.bytes) {
        throw new RequestError(413, "upload_limit", "编号材料包超过接收字节上限");
      }
      const data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      this.bytes += data.byteLength;
      this.hash.update(data);
      await append(raw, data);
      if (this.problem) continue;
      for (const event of this.parser.push(data)) {
        await this.index(event, index);
        if (this.problem) break;
      }
    }
    if (!this.problem) {
      const fault = this.parser.finish();
      if (fault) await this.index(fault, index);
      else if (this.counts.indexed === 0) this.problem = "missing_header";
    }
    await raw.sync();
    await index.sync();
    return {
      source: this.source.id,
      digest: this.hash.digest("hex"),
      schema: 1,
      registry: this.registry.fingerprint,
      channel: "range-sheet",
      status: this.problem ? "quarantined" : "indexed",
      counts: {
        admitted: this.counts.pages + this.counts.proofs,
        rejected: this.counts.rejected,
        indexed: this.counts.indexed,
        pages: this.counts.pages,
        proofs: this.counts.proofs,
      },
      bytes: this.bytes,
      ...(this.problem ? { problem: this.problem } : {}),
    };
  }

  private async index(event: CsvEvent, output: FileHandle): Promise<void> {
    let row: RangeIndexedRow;
    if (event.kind === "fault") {
      this.problem = event.code;
      row = event;
    } else if (event.index === 1) {
      const matches = matchesRangeHeader(event.fields);
      if (!matches) this.problem = "incorrect_header";
      row = { kind: "header", index: event.index, span: event.span, matches, format: "csv" };
    } else {
      const interpreted = interpretRangeRow(event, this.source, this.registry);
      row = interpreted;
      if (interpreted.kind === "range_page") this.counts.pages++;
      else if (interpreted.kind === "range_proof") this.counts.proofs++;
      else this.counts.rejected++;
    }
    this.counts.indexed++;
    await append(output, JSON.stringify(row) + "\n");
  }
}

export class RangeLedger {
  readonly documents: Documents;

  constructor(
    readonly registry: Registry,
    root: string,
    readonly limits: IntakeLimits = LIMITS,
  ) {
    this.documents = new Documents(join(root, "range-archive"), registry.fingerprint, limits.catalogSize);
  }

  async initialize(): Promise<void> {
    await this.documents.open();
  }

  async manifest(id: { source: string; digest: string }): Promise<RangeManifest> {
    return (await this.documents.manifest(id)) as RangeManifest;
  }

  async ingest(
    sourceId: string,
    input: AsyncIterable<Uint8Array>,
    mediaType: "text/csv" | "application/json",
  ): Promise<RangeImportResult> {
    const source = this.registry.source(sourceId);
    if (!source) throw new RequestError(404, "source_missing", "来源未登记");
    const stage = await this.documents.createStage();
    try {
      const raw = await open(join(stage, "original.csv"), "wx", 0o600);
      let manifest: RangeManifest;
      try {
        const index = await open(join(stage, "index.ndjson"), "wx", 0o600);
        try {
          manifest = mediaType === "text/csv"
            ? await new RangeSheetIntake(this.registry, source, this.limits).copy(input, raw, index)
            : await this.ingestJson(input, raw, index, source);
        } finally {
          await index.close();
        }
      } finally {
        await raw.close();
      }
      await writeManifest(stage, manifest);
      await syncDirectory(stage);
      if (await this.documents.publish(stage, manifest)) return { manifest, replay: false };
      return { manifest: await this.manifest(manifest), replay: true };
    } finally {
      await this.documents.discardStage(stage);
    }
  }

  private async ingestJson(
    input: AsyncIterable<Uint8Array>,
    raw: FileHandle,
    index: FileHandle,
    source: Source,
  ): Promise<RangeManifest> {
    const hash = createHash("sha256");
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of input) {
      if (chunk.byteLength > this.limits.uploadBytes - bytes) {
        throw new RequestError(413, "upload_limit", "编号材料包超过接收字节上限");
      }
      const data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      bytes += data.byteLength;
      hash.update(data);
      chunks.push(data);
      await append(raw, data);
    }
    await raw.sync();
    const rawBytes = Buffer.concat(chunks);
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString("utf8"));
    } catch {
      throw new RequestError(400, "range_json", "编号包不是有效的 JSON");
    }
    const rows = interpretRangePackage(parsed, source, this.registry, { start: 0, end: bytes });
    const counts = { pages: 0, proofs: 0, rejected: 0, indexed: 1 };
    const header: RangeIndexedRow = {
      kind: "header", index: 1, span: { start: 0, end: bytes }, matches: true, format: "json",
    };
    await append(index, JSON.stringify(header) + "\n");
    for (const row of rows) {
      if (row.kind === "range_page") counts.pages++;
      else if (row.kind === "range_proof") counts.proofs++;
      else counts.rejected++;
      counts.indexed++;
      await append(index, JSON.stringify(row) + "\n");
    }
    await index.sync();
    return {
      source: source.id,
      digest: hash.digest("hex"),
      schema: 1,
      registry: this.registry.fingerprint,
      channel: "range-sheet",
      status: "indexed",
      counts: {
        admitted: counts.pages + counts.proofs,
        rejected: counts.rejected,
        indexed: counts.indexed,
        pages: counts.pages,
        proofs: counts.proofs,
      },
      bytes,
    };
  }
}

export function isRangePage(row: RangeIndexedRow): row is RangePageRow {
  return row.kind === "range_page";
}

export function isRangeProof(row: RangeIndexedRow): row is RangeProofRow {
  return row.kind === "range_proof";
}

export function isRangeRejected(row: RangeIndexedRow): row is RangeRejectedRow {
  return row.kind === "range_rejected";
}
