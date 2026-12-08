import assert from "node:assert/strict";
import { test } from "node:test";
import * as rangesBarrel from "../src/ranges/index.js";
import * as shiftRanges from "../src/shift/ranges.js";
import * as ledgerRanges from "../src/ledger/ranges.js";

test("编号区间子系统的统一出口与分层门面导出同一套实现", () => {
  for (const mod of [rangesBarrel, shiftRanges, ledgerRanges]) {
    assert.equal(typeof mod.buildRangeCoverage, "function");
    assert.equal(typeof mod.consolidateNumbers, "function");
    assert.equal(typeof mod.RangeLedger, "function");
    assert.ok(Array.isArray(mod.RANGE_SHEET_HEADER));
  }
  // 别名指向同一函数实现，避免多份逻辑漂移。
  assert.equal(shiftRanges.reviewRanges, shiftRanges.buildRangeCoverage);
  assert.equal(shiftRanges.rangeReport, shiftRanges.buildRangeCoverage);
  assert.equal(rangesBarrel.reviewRangeCoverage, rangesBarrel.buildRangeCoverage);
  assert.equal(rangesBarrel.createHandoverSnapshot, shiftRanges.saveHandoverSnapshot);
  assert.equal(ledgerRanges.buildRangeCoverage, rangesBarrel.buildRangeCoverage);
  // 纯区间运算在门面中可用。
  assert.deepEqual(shiftRanges.consolidateNumbers([3, 1, 2]), [{ from: 1, to: 3 }]);
});
