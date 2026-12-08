# 构件材料交班台

值班员可以按来源归档构件作业证据，检查本班哪些构件已齐备，哪些仍须补件、解开冲突或人工复核。自带登记和全部样例均为合成数据。系统在本机运行，不能用于判断真实工程是否安全。

```sh
npm ci
npm test
npm run build
npm run acceptance
npm start
```

服务监听本机 4170，可用 `--port`、`--registry`、`--archive` 指定端口、登记和归档目录。下列请求沿用服务默认地址。

```sh
curl --data-binary @fixtures/field.csv -H 'Content-Type: text/csv' http://127.0.0.1:4170/imports/field
curl --data-binary @fixtures/desk.csv -H 'Content-Type: text/csv' http://127.0.0.1:4170/imports/desk
curl http://127.0.0.1:4170/shifts/day
curl http://127.0.0.1:4170/shifts/day/desk
npm run inspect -- --source field --file fixtures/field.csv --widths 1,127,4096
```

## 读交班结果和原文

输入是带标题行的 UTF-8 CSV，以 CRLF 分隔记录。引号里的字段允许逗号、CRLF 以及用两个引号转义的引号。原文坐标是从零起算的半开字节区间。字段与角色按登记匹配，符合格式但未获权限的记录可查拒绝原因。格式错误使整包进入隔离，已扫描部分只供追查。相同来源与摘要的再次上传返回原登记。

以 POST 返回的来源和 digest 请求 `/imports/{source}/{digest}/rows`。可用 `after` 与 `limit` 续查，再从 `/imports/{source}/{digest}/raw/{index}` 取得该条原始字节。传入 `start` 和 `end` 可检查预期边界。`/verify` 在归档原件完整、登记一致、不同分块复算索引一致时返回通过。

完整交班要求吊装登记、状态观察、对位检查、焊后复核各有一份符合登记的材料，时间严格递增。同一编号不同内容、同一工序多笔不同记录、人工暂扣或顺序错误均需进一步复核。`/desk` 按构件列处理任务，可用 `limit`、`after` 和 `status` 继续查询。

## 编号区间与材料窗口

不同来源会分次关闭各自的材料窗口，并提供它能确认的连续编号范围（页码/序号）。编号断号时，后面的记录仍正常入档、回读和复核；但断号的含义只有结合范围证明的收尾状态才能判定：

- **已有证据 `evidence`**：编号在归档中存在对应编号页（重复、乱序、部分收到都经集合与区间归并，不改变可确认区间）。
- **明确缺少工序 `missing`**：编号位于**已完整收尾**（`sealed=true`）的范围证明内却没有任何编号页——区间已被来源闭合，该编号对应的工序确认缺失。
- **等待确认 `pending`**：编号位于**尚未收尾**（`sealed=false`）的范围内却没有编号页——缺页可能仍在路上，原因固定为 `missing_page`。
- 只有 `sealed=true` 且区间内每个编号都有证据的证明才进入 `complete`，其区间才被宣布齐备；未收尾证明即使编号收齐也不算齐备。

范围按 `来源 + 窗口` 分组，各窗口是互相独立的可证范围：后来补来一页只收窄/更新其所在窗口及经票号或证据关联到的构件，其他窗口的结论原样保留。所有结论都从不可变归档现算，逐字节分块接收与整块接收得到相同结果，证明与缺项都带字节坐标引用。

### 编号窗口表

`POST /range-imports/{source}` 接收 UTF-8 CSV（CRLF、引号规则同证据表），表头必须逐字匹配：

```csv
kind,window,seq,from,to,shift,ticket,stage,sealed,evidence,note
```

- `kind=page`：一行一个收到的编号页，`seq` 为来源连续编号；可填 `ticket`/`stage`（按登记推导构件并校验来源工序与作业段）或 `evidence`（关联已归档的九列工序证据 id）。
- `kind=proof`：一条连续范围证明，用 `from`/`to` 给出闭区间，`sealed` 取 `true`/`false`；`ticket`/`stage` 可选，用于把空洞归因到构件与工序。
- 行级错误（坏编号、倒区间、坏封存标记、未知交班/票号、来源越权等）只把该行记为 `range_rejected`；表头错误或 CSV 结构错误使整包进入隔离。相同字节重复上传返回原登记（`replay=true`）。

也可用 `Content-Type: application/json` 提交同一逻辑包：

```json
{
  "shift": "day",
  "window": "W-FIELD-DAY-1",
  "pages":  [{ "seq": 3, "ticket": "T17", "stage": "lift" }],
  "proofs": [{ "from": 1, "to": 5, "sealed": true, "ticket": "T17", "stage": "lift" }]
}
```

### 查询与交班快照

```sh
# 某次交班的三分区间视图（/shifts/day 现在也内嵌 coverage 字段）
curl http://127.0.0.1:4170/shifts/day/coverage
curl 'http://127.0.0.1:4170/shifts/day/coverage?window=W-FIELD-DAY-1&source=field'

# 把当前交班（构件复核 + 区间覆盖）固化为不可变快照；相同内容重复提交返回同一份
curl -X POST http://127.0.0.1:4170/shifts/day/handovers \
  -H 'Content-Type: application/json' -d '{"note":"第一次交班"}'
curl http://127.0.0.1:4170/shifts/day/handovers
curl http://127.0.0.1:4170/shifts/day/handovers/H-<快照id>

# 编号表的行分页与原始字节回读（坐标语义与证据表一致）
curl http://127.0.0.1:4170/range-imports/field/<digest>/rows?limit=50
curl 'http://127.0.0.1:4170/range-imports/field/<digest>/raw/2?start=65&end=134'
```

快照保存的是当时使用的范围与结论：之后补页、收尾或新窗口到达都不会改写旧快照。按旧快照重新查看时，当时处于未收尾范围的待定项仍显示为 `pending` / `missing_page`，不会被后来的收尾追溯成“明确缺少”。快照与编号归档同样落在 `--archive` 目录，重启服务后保留。

自带样例演示完整时间线（先传 `fixtures/field.csv`、`fixtures/desk.csv` 两份证据）：

```sh
curl --data-binary @fixtures/range-field.csv       -H 'Content-Type: text/csv' http://127.0.0.1:4170/range-imports/field
curl http://127.0.0.1:4170/shifts/day/coverage     # 3、5 等待确认
curl -X POST http://127.0.0.1:4170/shifts/day/handovers -H 'Content-Type: application/json' -d '{"note":"旧窗口"}'
curl --data-binary @fixtures/range-field-close.csv -H 'Content-Type: text/csv' http://127.0.0.1:4170/range-imports/field
curl --data-binary @fixtures/range-desk.csv        -H 'Content-Type: text/csv' http://127.0.0.1:4170/range-imports/desk
curl http://127.0.0.1:4170/shifts/day/coverage     # 只剩 5 明确缺少；W-DESK-A17 齐备
```

`tests/range.test.ts` 与 `tests/acceptance.ts` 覆盖三分判定、补页传播、窗口独立性、交班隔离、快照冻结与重启、重复/乱序/逐字节分块一致性和字节坐标回读。
