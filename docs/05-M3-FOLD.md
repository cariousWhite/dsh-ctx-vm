# M3 — 折页语义重构与自动压缩闭环

> 本文记录 M3 的全部改动。M2 的 CADOC 门控与计数器见 `03-M2-PROGRESS.md`；
> 真机验收口径见 `04-M2-ACCEPTANCE.md`。

## 0. 起点：一次真实事故

会话 `session-20ec778e` 涨到 578k token 时，一次折页把 `input` 从 0 拉到
**495,792 全价重读**，`cacheRead` 只剩 22,272。归因是 `planFoldDraft` 把
`maxIndexTokens`（索引正文上限）当成了**源范围上限**：一旦索引预估超 1200
token 就 `break`，于是每次只在 Zone 2 头部咬 ~40k，把剩余 500k 全留在折点
之后当作废后缀。

## 1. 折页范围：吃满整段 Zone 2

`planFoldDraft` 不再按 token 预算截断范围，而是从 Zone 2 起点一直吃到尾区边界，
两端按原子组对齐：

- 左边界若落在跨区组内，**向前吞并**整组（`start -= 1`，且不低于下标 1，
  保护系统提示）。早期实现是向后跳过，当一整段消息共享同一原子组时会把
  `start` 推到末尾、折页区间变空。
- 右边界遇 `zone !== 2` 时，把该组已入队节点整组回退。

效果：`bustedSuffixTokens` 从 ~500k 收敛为 `checkpoint + Zone 3`（约 20k），
与会话总长脱钩。

## 2. 两级渲染：正文恒 ≤2k

| 模式 | 触发 | 正文 | block 正文 |
|---|---|---|---|
| `index` | 逐条索引 ≤ `maxIndexTokens` | 每消息一行 + 句柄 | 同正文 |
| `aggregate` | 超阈值 | 按轮聚合（语义目录） | 完整逐条索引 |

`block` 的 id 由 `blockIdFor(1, fullIndex, members)` 纯函数推导，所以 checkpoint
可以在 block 落库**之前**引用它：先提交、后落盘，提交被拒不会留孤儿块。

## 3. 语义目录（抗失忆）

纯计数的 `turn 3: 38 messages` 信息熵接近零：模型不知道自己曾做过什么决策、
遇过什么错误、被否决过什么方案，于是**根本不会去搜**。目录因此带上四类路标：

```
- t7: 42 msg | user: "把 merge 接进折页流程" | files: src/core/merge.ts, src/seams/fold-runner.ts | errors: 2 | last: "合并必须作为大压的一部分…"
```

末尾再附跨轮触碰最多的 10 个文件作为实体路标，缓解 FTS5 的词法鸿沟。

轮次归属改为与 `project.ts` 一致的**从右向左回填**：早期实现从左到右继承，
会把每轮开头的 `user/message` 归进上一轮。

## 4. 侧链摘要（P1）

`aggregate` 模式下，`foldOnceAsync` 把目录喂给模型，要求固定五段：

```
## Constraints & Rejections / ## Decisions / ## Files & Symbols / ## Errors & Fixes / ## Open Work
```

输入是**目录而不是原文**——重放 500k 前缀来摘要等于自毁折页的意义。

四道降级闸门，任一不满足即静默回落到确定性目录：

1. 无 `llm` 服务或无 provider/model 路由；
2. 15s 超时、父信号取消、流失败、`max-tokens` 截断、空文本；
3. 调用前按上界预判的摘要成本 > 折页预期总收益的 25%（`estInput + estOutput * 3 > residualTurns * savedTokensPerTurn * alpha * 0.25`）；
4. 仅在 `aggregate` 模式触发。

成本与失败原因入账：`folds_summarised` / `folds_summary_fallback` /
`folds_summary_too_expensive` / `fold_sidecar_tokens_est` / `fold_sidecar_fail:<reason>`。

**已知天花板**：简报的信息上限等于目录的上限（每轮 80/120 字 + 路径 + 错误计数），
模型能归纳但编不出目录里没有的细节。突破方式是把 block 的完整逐条索引作为输入
（约 2.2 万 token），尚未实现。

## 5. 热区双下限

`Zone 3 = max(tailTurns, retainTokens)`。仅按轮数保护时，两个短交互轮之后
刚读写完的代码就会被扫进冷库。默认 `retainTokens = 32_000`。

代价：折页首轮全价重读 +32k（DeepSeek 上约 $0.009），回收期约 4 轮。

## 6. Zone 1 巩固

Zone 1 每次折页增长约 1.2k token，且永远在缓存前缀里。当 Zone 1 总量超过
`fold.consolidateTokens`（默认 24k）时，下一次折页把整段 Zone 1 一并吸收，
每个旧 checkpoint 塌缩成一行指针：

```
- earlier fold (seq 1, 871 msgs) → ctx_recall({ id: "blk_dbb25d8934bfe69b" })
```

细节本来就在被引用的 block 里，零信息损失；复用同一次 `replace`，无额外缓存失效。

## 7. 溢出兜底

监听 `agent/request-error`，`failure.code === 'CONTEXT_WINDOW_EXCEEDED'` 时
跳过门控（`force: true`）强制折页，成功返回 `{ kind: 'retry' }` 让主循环重试一次；
折不动则原样放行错误。计数器 `folds_forced`。

## 8. 观测

`ctx_recall({ status: true })` 返回四区分布与折页计数器：

```
zone0=2259tok/1nodes zone1=3634tok/3nodes zone2=406154tok/871nodes zone3=17843tok/53nodes
folds applied=4 declined=3 forced=0 aggregate=1 summarised=0
saved tokens (est)=475097 checkpoint tokens (est)=3976 sidecar tokens (est)=0
objects=1029
```

## 9. 实测（session-20ec778e）

| 时刻 | input | cacheRead | 总提示 | 命中率 |
|---|---|---|---|---|
| 折前 | 1,178 | 558,976 | ~560k | 99.8% |
| 折后第 1 步 | 37,889 | 24,192 | 62,081 | 39.0% |
| 第 2 步 | 721 | 62,080 | 62,801 | 98.9% |
| 第 4 步 | 594 | 64,640 | 65,234 | 99.1% |

871 个节点 → 254 token checkpoint + 22,664 token block 正文；常驻从 56 万降到 6.2 万。
对照旧实现同类折页：折后 `input=495,792`。

## 10. 配置

| 键 | 默认 | 含义 |
|---|---|---|
| `fold.maxIndexTokens` | 1200 | 超过则切 `aggregate`（只影响渲染，不影响范围） |
| `fold.minMessages` | 3 | 最小折页规模 |
| `fold.summaryMaxTokens` | 2000 | 侧链摘要输出预算（原 900 在中文/推理模型下易触 `max-tokens`） |
| `fold.consolidateTokens` | 24000 | Zone 1 超过则被下次折页吸收 |
| `zone.tailTurns` | 2 | 尾区最少轮数 |
| `zone.retainTokens` | 32000 | 尾区最少 token |

## 11. 红队复审修复（三轮）

AGY 按真实 DSH 运行时源码逐行对表，抓出的问题全部落地，136 条测试钉住。

| 问题 | 后果 | 修法 |
|---|---|---|
| 溢出兜底调 `runMaintenance` | `running` 态同步抛错，打崩错误恢复链 | 直接操作 session；渐进退阶 `{}` → `{tailTurns:1,retain:0}` → `{tailTurns:0,retain:0}`；每 agent 最多 2 次，仅成功计次，idle 清零 |
| 热区用 `textOfEvent` 估算 | 漏算 tool-call 参数与 reasoning，32k 文本锁住 60–120k | 改用 `estimateEventTokens` |
| 热区按整轮回退 | 单个 20k 编码轮把尾区撑到 40k，顶穿红线 | 改为节点位置 + 原子组对齐（`retainCut`） |
| 上限固定 32k/24k | 128k 窗口下底座贴着 57.6k 红线，门控恒拒 → 死锁 | 自适应 `ceiling*0.30` / `ceiling*0.15` |
| `rot-ceiling` 无批次护栏 | 每 1–2 轮折一次，付全价重读换 6k | `batchFloor = min(minBatch, ceiling*0.25)`；严重超线允许「省得比作废多」 |
| 巩固时 `members` 与落库不一致 | 块 id 错位，`ctx_recall` 100% 404 | 落库 `members` 补 `absorbedBlockIds` |
| 巩固起点 `start += 1` | Zone 1 节点被排除，巩固空转 | 改 `-= 1`，并以 Zone 0 为地板 |
| 侧链先花钱后判成本 | 付过费的摘要被丢弃 | 调用前按 `estInput + min(max,600)*3` 预判 |
| 侧链不传 signal / 不清理流 | 卡住维护窗口 15s，远端请求泄漏 | 预检 abort、`Promise.race` 每步、`finally` 里 `abort()` + `iterator.return()` |
| `ctx_recall({status})` 缺 schema | 真机被 `additionalProperties: false` 拒 | 补 `status: boolean` |
| `assignGroups` 孤儿 tool-call | 单次中断让整段会话并入一组 → 永久不可折 | 任何 `assistant/message` 封口 |
| `covered_start_seq > covered_end_seq` | 破坏块排序 | 用 `min/max(shadowedSeqs)` |
| `getLlm` 一次性取值 | llm 插件晚挂载 → 侧链整场静默失效 | 惰性解析器 |

## 12. 侧链 2000 预算修复与真机验证

早期默认值 `fold.summaryMaxTokens = 900` 在真实中文会话中容易触碰 `max-tokens` 截断，
而 `runSidecar` 将 `max-tokens` 视为失败并回落到确定性目录，导致侧链长期 `summarised=0`。

- **改动**：将 [src/config.ts](../src/config.ts) 中的 `fold.summaryMaxTokens` 默认值由 `900` 提升至 `2000`；同时 `index.ts` 改用惰性 `resolveLlm` 解析 `ctx.get('llm')`，避免因插件挂载晚于 `ctx-vm` 导致侧链永久不可用。
- **真机验证**：升级后成功触发 `folds_summarised=1`，产出结构化语义摘要（`estimateTokens` 记约 3,419 token），完整保留了 `window=1000000`、`max()` 记账口径、重启节奏等关键事实。
- **阶段累计观测**：`folds applied=8, declined=21, summarised=1, aggregate=5`，归档对象 `1,899` 个，累计节省约 **71.8 万 token**，单元测试 **136/136** 全绿。
- **已知跟进项（第四轮红队）**：需在摘要 schema 中补齐 `## Standing State`（防止遗忘长期子代理/后台任务等状态性事实），并将成本预估公式里的 `600` 上限与 `summaryMaxTokens=2000` 对齐、补齐摘要体积后置护栏。

## 13. 门控与侧链诊断（`diag.log`）

当折页被门控拒绝时，日志级别为 `error` 的生产环境无法从控制台看到拒绝原因。本轮在 [src/seams/fold-runner.ts](../src/seams/fold-runner.ts) 与 [src/index.ts](../src/index.ts) 接入了文件诊断回调：

- **落盘位置**：`<DSH_HOME>/dsh-ctx-vm/diag.log`（Windows 默认 `C:\Users\<user>\.dsh\dsh-ctx-vm\diag.log`）。
- **记录格式**：每次 `fold declined` 写入一行完整门控数字：
  ```
  2026-12-12T06:00:00.000Z fold declined reason=below-threshold total=48200 saved=14500 suffix=21400 ceiling=57600 minBatch=20000 net=-17492
  ```
- **配合 `ctx_recall({ status: true })`**：`status` 现已额外输出侧链路由状态行：
  ```
  sidecar llm=available provider=deepseek model=deepseek-chat window=128000 maxOut=-
  ```
  同时侧链失败原因写入 SQLite `stats` 表的 `fold_sidecar_fail:<reason>` 键，便于定位超时、鉴权或 `max-tokens` 截断。

## 14. 宿主 Compactor 关闭

为避免 DSH 自带的压缩插件与 `dsh-ctx-vm` 同时改写同一条会话的 `surface`（导致缓存前缀被重复击穿、统计口径失真），当前真机环境已通过 **profile 补丁**显式禁用以下两个宿主包：

```yaml
- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  disabled: true
- id: command-compact
  name: '@deepseek-ai/dsh-command-compact'
  disabled: true
```

关闭后，常规压缩、红线防腐烂与 `CONTEXT_WINDOW_EXCEEDED` 溢出兜底均由 `dsh-ctx-vm` 单独承接。`src/core/gate-config.ts` 保留 `rewriteResolvedConfig` 供后续 bundle 级 `internal/config` 自动化抑制使用。

## 15. 仍未完成

- **Standing State 持久状态锚定**：在确定性目录与侧链摘要中新增 `## Standing State`（子代理、后台任务、临时配置态等），防止跨折页遗忘长期角色。
- **侧链 2000 预算护栏与摘要输入升级**：对齐成本预估上限与后置长度截断；后续可将 block 完整索引作为侧链输入突破目录信息上限（见 §4）。
- **Bundle 级自动抑制宿主 compactor**：目前依赖 profile 补丁手动禁用，后续可接入全局 `internal/config` waterfall 实现开箱即接管。
- **热区与巩固的联动**：巩固发生在折页时，若长期不触发折页，Zone 1 仍会缓慢增长。
- **图形化设置页**：规划通过 `dsh.client` + `plugins.bundle.config` / `plugins.row.config` 提供基础/高级/诊断三组配置界面。
