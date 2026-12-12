# M2 进展

## 已完成

| 步骤 | 模块 | 说明 |
| --- | --- | --- |
| ① | `src/core/project.ts` | 权威 surface → `ProjectionSnapshot`（逐节点 `prefixHash`、`atomicGroupId`、`coveredRange`） |
| ② | `src/core/fold.ts` | 确定性折页计划 + **两阶段提交**（基线校验 → 原子 `append`） |
| ② 接线 | `src/seams/fold-runner.ts` | 只在 `agent.runMaintenance` 窗口内执行；`fold.apply` **默认 false** |
| ③ | `src/core/sidecar.ts` | 热前缀侧链请求构建 + 硬超时执行 |
| ④ | `src/core/merge.ts` | T1→T2 合并（仅 surface 严格相邻）+ 血缘继承 |
| ⑤ | `src/core/gate-config.ts` | `internal/config` 递归抑制逻辑（**尚未接入 patch**） |

测试：**123 条全绿**（`node --test test/*.test.js`）。`tsc` 零错。

## M2.3 真实 `Session.create()` 集成测试（已完成）

`test/session.test.js` 用 **`Session.create()` 造真实会话**（真 `SurfaceManager`、真事件校验、真 `deriveMessages()`），不再手写 stub。三条断言：

1. **折页后 surface 塌缩且历史仍合法**：`deriveMessages()` 消息数正好少 `nodeCount - 1`，checkpoint 以 `user` 角色带 `source.kind === 'ctxvm-checkpoint'` 出现，且**配对平衡**（没有任何 tool-call 被孤立）。
2. **血缘可展开 + blockId 回填**：`expandBlock` 覆盖全部被折 seq；checkpoint 的 `source.blockId` 与库里 T1 一致；投影把它读回成 Zone 1 节点并带 `blockId`。
3. **anti-rot 不自锁**：折页一次后再跑一次 `foldOnce`（期间把 `sampleTokens` 撑到 80k、真实 prompt 仍很小）→ 必须被经济/有效性拒绝，`folds_applied` 停在 1，而不是被过期红线强行再折。
4. **持久化重放往返**：把整份日志 `JSON.parse(JSON.stringify(session.snapshotEvents()))` 再喂给 `Session.create('sess-reloaded', raw)`——这是 DSH 只在**重启恢复 / `subagent_fork`** 时才跑的严格校验路径（在线 `append` 只跑轻量校验）。断言不抛错、`deriveMessages()` 与在线结果**完全一致**、`contentGeneration === 1`、`replaceGeneration === 1`、节点数一致、配对仍平衡。

> 折页成功后会把 `lastPromptTokens` 按 `savedTokensPerTurn` 扣减：否则下一轮若异常中断、没有新的 `usage`，门控会拿着折页前的旧尺寸在下一个 idle 再次强折。

## M2.2 红队修复（第二任评审的 P0）

| # | 问题 | 修复 |
| --- | --- | --- |
| P0-6 | 门控把 `sampleTokens`（只增不减的历史累加）与 `lastPromptTokens` 相加，导致实际只有一半窗口就误触 `rot-ceiling`，且折页后计数不降 → **每轮强折、缓存报废**；恢复会话时两者皆空又会让红线失明 | 只用 `lastPromptTokens`（无测量时退回投影节点总和），`contextWindow` 优先取 `session.requestContext()` |
| P0-7 | `archiveEvent` 对**任意事件**匹配 `obj:<16hex>` 就复用句柄，任何"提到过句柄"的消息（甚至被 pruner 改写过的卡片）都会**静默丢原文** | 收紧为：仅 `tool/result` + 单文本块 + 无 `error`/`meta` + 严格以 `[ctx-vm] archived ` 开头才复用；其余全量 JSON 归档 |
| P0-8 | `putBlock` 先于 `commitFold` 落库，提交被拒会留下孤儿 T1 污染账本与检索 | 新增纯函数 `blockIdFor(tier, text, members)`：先算出 id → 提交 → 成功后再落库，id 与 checkpoint 引用一致 |

顺带修 P1：`finish.reason.kind` 用真实的 `max-tokens`（`length` 是死分支）；父 signal 已 abort 时立即短路，不再白等 15s；`exemptReadMaxBytes` 默认改为 **8192**，与宿主 `tool-result-pruner` 的阈值对齐（否则 8–20KB 的首次 read 会被宿主原地改写、破坏前缀）。

新增回归（`test/fold-runner.test.js`）：
- **anti-rot 自锁回归**：塞入 400 条历史事件把 `sampleTokens` 撑到 80k、但 `lastPromptTokens` 仅 1k 时，折页必须按 `below-min-batch` 拒绝，而不是被过期的红线强推；
- **句柄误复用回归**：一条只在正文里提到 `obj:…` 的用户消息必须整条归档，不允许复用那个句柄。



| # | 问题 | 修复 |
| --- | --- | --- |
| P0-1 | `foldOnce` 绕过 CADOC 门控、从不写 T1 blocks | 重排为 project → **纯函数** `planFoldDraft` → `evaluateReplace` + `evaluateGate`（rotCeiling 取 tracker 的 contextWindow）→ 只有 fire 才归档 → `putBlock(tier:1)` → `commitFold(..., blockId)`；checkpoint 的 `source.blockId` 被 `project.ts` 读回 `ProjectedNode.blockId` |
| P0-2 | 原子组跨进 Zone 3 时被腰斩 | 左边界若落在跨区组内则整组跳过；右边界遇 `zone !== 2` 时把该组已入队节点**全部回退** |
| P0-3 | 归档丢 `tool-call`/`reasoning`；Object Card 套娃 | `archiveEvent` 归档完整 `JSON.stringify(data)`；文本里已有 `obj:<16hex>` 且库中确实存在时**复用**句柄 |
| P0-4 | 侧链收不到字、超时不打断、消息被剥字段 | 识别 `text-delta`；`finish.reason.kind` 非 stop/length 报失败；`AbortController` 把超时灌进 `options.signal` 并转发父 signal；prefix 原样透传 |
| P0-5 | merge 真机 0 命中、越合越大、不改 surface | 按 `node.blockId` 定位 surface 下标；**必须传 `compress` 且结果确实变小**才产出 plan；无任何自动触发接线 |

新增 `test/fold-runner.test.js`（5 条）：小批次被门控拒绝且不写日志、大批次折页并冻结 T1+回填 blockId、归档保留 4KB tool-call 参数与 reasoning、已有卡片句柄被复用、未闭合 tool call 阻断折页。

## 关键实现点（都有测试）

**① 投影**
- `user/message` **没有 `turn` 字段**（真实 `UserMessage` 只有 `{id, role, content, source}`）：改用「从右向左继承最近一个带 turn 的节点」，最新未回复的提问赋 `newest+1` 保证进 Zone 3。保护窗口按**显式 turn 的最大值**计算，避免被合成 turn 撑大。
- Zone 1 只认 `user/message` + `surfaceOp: replace`；宿主 `tool-result-pruner` 的替换与运行时系统提示归一化**留在原区**。
- `atomicGroupId`：`tool/call` 不在 surface 里，按 `assistant/message` 的 `tool-call` 块计数配对；**open 期间所有节点（含夹心 developer/插队 user）并入同一组**，保证组号连续。
- token 估算含 `tool-call` 的 name+arguments（否则 8KB 写入参数会被算成一句话）。

**② 确定性折页**
- 索引正文：每节点一行 `seq N <label> -> obj:<sha>`，末尾给 `ctx_recall` 用法；正文有 token 上限。
- 切点必须落在原子组边界；`minNodes` 不足直接放弃；**任一归档失败则整单放弃**（绝不产出有损折页）。
- 提交前校验：`signal.aborted` + `contentGeneration` 未变 + **节点数未变** + 区间仍在原位置且内容逐位相同（因为 `append` 不递增 generation）。
- 回归：真实 `foldSurface` 验证替换后区间原位塌缩；**故意漏一个 `sourceEventSeqs` 会被 DSH 直接拒绝**（证明引用必须稠密）。

**③ 侧链**
- messages 从 surface 节点 0 开始 + 末尾追加指令；原样带 `tools` 与 `toolHistory`；`purpose: 'compaction'`；**不 freeze**（供 `dsh-compaction-effort-inherit` 原地改 effort）。
- 15s 硬超时 + 抛错/空输出一律 `{ok:false}`，绝不拖住用户下一轮。

**④ 合并**
- 只合并 surface 下标**严格相邻**的 T1；中间夹任何活节点即停止。
- T2 通过 `putBlock(tier:2, members=blocks)` 继承血缘，`expandBlock` 仍能还原全部 seq；T1 标记 `merged_into`。

**⑤ 抑制逻辑（未接线）**
- `rewriteResolvedConfig(resolved, active)`：未激活原样返回**同一个对象**；激活时递归组内行、按模块名禁用 `compaction-basic` / `command-compact`，**不改动 pruner**；输入永不被修改。
- 尚未写入 `cordis.patch.yml`：接线涉及 `preset-*` 的 `inject` 与独立 gate entry，一旦失误会让新会话 PENDING 卡死，等评审后再动。

## 待评审确认

1. ~~gate 接线方式与时机~~ → 已裁定：等真机折页验收后再接；gate 必须独立子路径导出、永不禁用、接管开关放 gate 自身 config。
2. **溢出兜底（未实现）**：`agent/request-error` + `CONTEXT_WINDOW_EXCEEDED` → 绕门控做一次确定性折页，`WeakMap` 限制重试 1–2 次，返回 `{kind:'retry'}`；绝不走侧链 LLM。
3. **真实 `Session.create()` 集成测试（未做）**：现有测试用真实 `foldSurface`，但 session 是结构化 stub。
4. `fold.apply` 保持 `false`；M2 关单后仅默认开启确定性折页，侧链另设独立开关。
