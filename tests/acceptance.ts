import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { evidenceService } from "../src/service/http.js";
import { Ledger } from "../src/ledger/receive.js";
import { readRegistry } from "../src/register/registry.js";

const tmp = await mkdtemp(join(tmpdir(), "offline-shift-accept-"));
const ledger = new Ledger(await readRegistry("fixtures/registry.json"), tmp);
await ledger.initialize();
const service = evidenceService(ledger);
service.listen(0, "127.0.0.1");
await once(service, "listening");
const address = service.address();
assert.ok(address && typeof address === "object");
const {port} = address;

async function uploadTo(pathname: string, data: Buffer, width: number, contentType = "text/csv") {
  return await new Promise<{status:number;body:any}>((resolve,reject)=>{
    const client = request({port,host:"127.0.0.1",method:"POST",path:pathname,
      headers:{"Content-Type":contentType}}, response=>{
      const buffers:Buffer[]=[];
      response.on("data",chunk=>buffers.push(chunk));
      response.on("end",()=>resolve({status:response.statusCode ?? 0,body:JSON.parse(Buffer.concat(buffers).toString())}));
      response.on("error",reject);
    });
    client.on("error",reject);
    for(let index=0;index<data.length;index+=width) client.write(data.subarray(index,index+width));
    client.end();
  });
}

async function upload(source: string, data: Buffer, width: number) {
  return await uploadTo("/imports/"+source, data, width);
}

const get = (path: string) => fetch("http://127.0.0.1:"+port+path);
try {
  assert.equal((await (await get("/health")).json()).ready,true);
  const field = await readFile("fixtures/field.csv");
  const desk = await readFile("fixtures/desk.csv");
  const rangeField = await readFile("fixtures/range-field.csv");
  const rangeClose = await readFile("fixtures/range-field-close.csv");
  const rangeDesk = await readFile("fixtures/range-desk.csv");
  const first = await upload("field",field,1);
  const second = await upload("desk",desk,11);
  assert.equal(first.status,201);
  assert.equal(second.status,201);
  assert.equal(first.body.manifest.status,"indexed");
  assert.deepEqual((await upload("field",field,4096)).body.manifest,first.body.manifest);
  const good = await (await get("/shifts/day")).json();
  assert.ok(good.complete.length);
  assert.ok(good.components.some((row:{status:string})=>row.status!=="complete"));
  assert.ok(Array.isArray(good.coverage.windows));
  const group = "/imports/field/"+first.body.manifest.digest;
  const entries = await (await get(group+"/rows?limit=2")).json();
  const row = entries.rows[1];
  const range = "/raw/"+row.index+"?start="+row.span.start+"&end="+row.span.end;
  const original = Buffer.from(await (await get(group+range)).arrayBuffer());
  assert.deepEqual(original,field.subarray(row.span.start,row.span.end));
  const audit = await (await get(group+"/verify")).json();
  assert.equal(audit.verified,true);
  const work = await (await get("/shifts/day/desk?limit=1")).json();
  assert.equal(work.components.length,1);
  const broken = await upload("field",Buffer.concat([field,Buffer.from('"unfinished')]),2);
  assert.equal(broken.body.manifest.status,"quarantined");
  const after = await (await get("/shifts/day")).json();
  assert.deepEqual(after.complete,good.complete);
  assert.ok(after.quarantined.some((r:{digest:string})=>r.digest===broken.body.manifest.digest));

  // 编号区间：来源分次提供连续范围；交班按已有证据/明确缺少/等待确认三分。
  const rangeFirst = await uploadTo("/range-imports/field", rangeField, 3);
  assert.equal(rangeFirst.status, 201);
  assert.equal(rangeFirst.body.manifest.status, "indexed");
  const coverage1 = await (await get("/shifts/day/coverage")).json();
  const pendingNums = coverage1.pending.flatMap((item:{numbers:number[]})=>item.numbers)
    .sort((a:number,b:number)=>a-b);
  assert.deepEqual(pendingNums, [3,5]);
  assert.equal(coverage1.missing.length, 0);
  const snapshotRes = await fetch("http://127.0.0.1:"+port+"/shifts/day/handovers", {
    method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({note:"验收第一次交班"}),
  });
  assert.equal(snapshotRes.status, 201);
  const snapshot = await snapshotRes.json();

  // 后来补来一页并完成收尾；desk 来源的独立窗口编号齐全、可宣布齐备。
  const closeUpload = await uploadTo("/range-imports/field", rangeClose, 1);
  assert.equal(closeUpload.status, 201);
  const deskRange = await uploadTo("/range-imports/desk", rangeDesk, 7);
  assert.equal(deskRange.status, 201);
  const coverage2 = await (await get("/shifts/day/coverage")).json();
  const missingNums = coverage2.missing.flatMap((item:{numbers:number[]})=>item.numbers)
    .sort((a:number,b:number)=>a-b);
  assert.deepEqual(missingNums, [5]);
  assert.ok(coverage2.complete.some((item:{window:string;from:number;to:number}) =>
    item.window === "W-DESK-A17" && item.from === 1 && item.to === 2));

  // 按旧交班快照重新查看：待定项仍看得出是因缺页而未确认。
  const oldSnapshot = await (await get("/shifts/day/handovers/"+snapshot.id)).json();
  const oldPending = oldSnapshot.report.coverage.pending
    .flatMap((item:{numbers:number[]})=>item.numbers).sort((a:number,b:number)=>a-b);
  assert.deepEqual(oldPending, [3,5]);
  assert.equal(oldSnapshot.report.coverage.pending[0].reason, "missing_page");
  const snapshotList = await (await get("/shifts/day/handovers")).json();
  assert.equal(snapshotList.handovers.length, 1);

  // 编号表行与原始字节仍可按坐标回读。
  const rangeGroup = "/range-imports/field/"+rangeFirst.body.manifest.digest;
  const rangeRows = await (await get(rangeGroup+"/rows?limit=1")).json();
  const rangeRow = rangeRows.rows[0];
  const rawRange = await (await get(
    rangeGroup+"/raw/"+rangeRow.index+"?start="+rangeRow.span.start+"&end="+rangeRow.span.end));
  assert.equal(rawRange.status, 200);
  assert.deepEqual(Buffer.from(await rawRange.arrayBuffer()),
    rangeField.subarray(rangeRow.span.start, rangeRow.span.end));

  console.log("交班结果、独立收件、出处回读、分块一致性、损坏件隔离与编号区间交班已通过");
} finally {
  service.close();
  await once(service,"close");
  await rm(tmp,{recursive:true,force:true});
}
