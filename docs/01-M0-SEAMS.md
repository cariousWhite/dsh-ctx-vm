# DSH 接缝核验报告（M0）

- 核验对象：本机安装的 **DeepSeek Harness 0.2.2-rc.5**（`app.asar` → `ref/asar/`，8221 文件全量源码）
- 核验方式：读取真实 `src/*.ts` + `lib/*.d.ts`，逐条给出 `文件:行号`；四条并行独立核验（LLM / 工具 / 会话 / 压缩）
- 时间：2026-12-12
- 结论：**三大目标可做，但必须放弃"在 `llm/stream` 里改写 messages"这条路线**，改用 DSH 自己的 surface/compaction 机制，否则一行都跑不通。

---

## 0. 与原始设计的 6 处关键偏差（先看这个）

| # | 原设想 | 实际情况（有证据） | 影响 |
| --- | --- | --- | --- |
| 1 | 在 `llm/stream` 或"请求装配中间件"里安全改写 `messages/system/tools` | **做不到**。loop 构造的请求 `deepFreeze` 了 messages 与每条 message，改写会抛错；`next()` 不接受参数，listener 只能读或整段否决 | 4-Zone 投影必须改走 surface 事件 |
| 2 | 需要一个"上下文投影中间件"接缝 | 官方接缝是**追加 surface 事件**（`surfaceOp: replace` + `sourceEventSeqs`）或 `sessions.registerMessageProjection` | 投影 = 可重放的日志派生，而非内存临时视图 |
| 3 | 侧链 Fork 请求"可能可行" | **确定可行**：`ctx.llm.stream(options)` 不依赖 session、不写日志；compaction 自己就这么用 | 模块 4 Step 2 有官方先例可抄 |
| 4 | `data.usage.inputTokens` 当作总输入 | `inputTokens` **只含未命中缓存的输入**；命中缓存在 `cacheReadTokens`，写缓存在 `cacheWriteTokens`（三者互斥） | CADOC 经济公式必须用三者之和，否则算错 50:1 |
| 5 | `tools/post-execute` 可与 spill 兼容 | spill-policy 用 `{prepend:true}` 位于**最外层**；后注册的普通 listener 在它**内层**，因此能看到原始输出；若我们也 prepend 就会跑到它外面，只能拿到已 spill 的文本 | 模块 2 必须**不** prepend |
| 6 | 用 `dsh.bundle.patch.yml` 关掉宿主压缩器 | profile 顶层 patch **打不到** preset 内部嵌套的 `compaction` group；官方可用手段是 `internal/config` 全局 waterfall 改写 + 独立 gate entry + inject 握手 | M2 接管方案必须按 billion-context 的 gate 模式做 |

---

## 1. 接缝 A：LLM 请求装配

### A1. `llm/stream` 的签名与可写性

`@deepseek-ai/dsh-llm/src/index.ts:76`

```ts
'llm/stream'(this: LlmRuntime, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk>
```

`GenerateOptions`（`dsh-llm/src/types.ts:564-606`）：`provider / model / reasoningEffort / messages / system? / tools? / toolHistory? / temperature / maxTokens / stop / signal / sessionId? / purpose?`。

**不可改写**（`dsh-agent-loop/src/agent.ts:734-748`）：

```ts
const boundaryMessages = session.deriveMessages()
for (const message of boundaryMessages) { if (...) continue; deepFreeze(message) }
Object.freeze(boundaryMessages)
const request = markAgentLoopRequest(Object.freeze({ ...header.config, messages: boundaryMessages, ... }))
```

且 `next()` 无参（`cordis/src/events.ts:249-258`），listener 无法替换参数。→ **否决"在 llm/stream 改 messages"**。

### A2. 真正能改变"模型看到什么"的两条官方路径

1. **追加 surface 事件**（compaction-basic 用的就是这条，`dsh-compaction-basic/src/region.ts:506-509`）：

```ts
session.append('user/message', checkpointMessage, {
  surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
  sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs],
})
```

   派生视图由 `session.deriveMessages()`（`dsh-session/src/index.ts:1079`）从事件折叠得出；
   `surfaceOp` 合法值见 `dsh-session/src/types.ts:458-467`，节点 0 只允许被 `system/message` 改写。

2. **`registerMessageProjection`**（`dsh-session/src/index.ts:1161`）：

```ts
export interface SessionMessageProjection<T extends SessionEventType = SessionEventType> {
  type: T
  project(event: SessionEvent<T>, context: SessionMessageProjectionContext): ReadonlyMap<SessionSeq, Message>
}
```

   每种事件类型只能注册一次。适合"翻译某类事件"，不适合整体重排。

> `dsh-session-projection` 是**客户端视图**接缝（`ctx.sessionProjections.register`），不参与请求装配，不能用来做 Zone 投影。

### A3. 侧链 Fork（热前缀增量折页的基石）

`ctx.llm.stream(options)` / `ctx.llm.prepareCall(config)`（`dsh-llm/src/index.ts:1185` / `:975`）**不要求 session，也不写任何日志**（`dsh-llm` 源码零处 import `dsh-session`）。

官方先例（`dsh-compaction-basic/src/summarizer.ts:109-163`）：

```ts
// replay the conversation prefix, then append the compaction instruction as the final user message
// so the provider's warm prefix cache is reused
const options: GenerateOptions = { provider, model, messages, toolHistory: agent.session.toolHistory(),
  maxTokens: config.maxTokens, sessionId: agent.session.id, purpose: 'compaction', signal }
for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
```

要点：
- `sessionId` 只是路由元数据，**不会**产生会话事件；
- 手工构造的请求不会被 `markAgentLoopRequest` 打标，loop 观察者会忽略它（`dsh-session-title/src/index.ts:556`）；
- 想被 `dsh-compaction-effort-inherit` 之类插件识别，需沿用 `purpose: 'compaction'` 或自定义 purpose（`declare module` 扩展 `LlmRequestPurposeMap`）。

### A4. system 与 tools 的组装

- 组装：`ctx.systemPrompt.section/context/tools/variables`（`dsh-system-prompt/src/index.ts:485,552`）+ `system-prompt/assemble` waterfall（`:31`）
- 确定性排序：section 按数值 order、同序按名称 code-unit（`:56-60,249-262`）；tools 由 `orderTools` + `toolOrder` 配置决定（`:233-247`）
- 可整体钉死一个 prompt：`complete: true` 的 section（`:69-75`），多于一个会组装失败
- `system`/`tools` 进入 `request/header`（`dsh-agent-loop/src/agent.ts:672-697`），之后不再变

### A5. DSH 已有的前缀缓存相关机制（避免重复造轮子）

- 能力位：`SystemPromptUpdate = 'in-history'`、`ToolUpdate = 'in-history' | 'addition-only'`（`dsh-llm/src/types.ts:434-451`）→ 支持"把增量系统提示追加到历史，而不是重写 message 0"
- 缓存纪元：`request/header` 的 `reason: initial|resume|change|series` + `startsSeries`（`dsh-session/src/types.ts:271-279`）
- 仅计量、无控制：`cacheReadTokens/cacheWriteTokens`（`dsh-llm/src/types.ts:175-195`）；代码里明确留了 TODO（`dsh-llm/src/call-config.ts:23-24`）
- **不存在**：前缀哈希/断点/`cache_control` 注入/字节稳定性断言。→ 我们的 Zone 序列化确定性测试确实是空白区，有价值。

---

## 2. 接缝 B：工具流水线

### B1. 签名（都是 around-waterfall）

`dsh-tools/src/events.ts:29,41`：

```ts
'tools/execute'(exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult>
'tools/post-execute'(exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: () => Promise<PostToolDecision>): Promise<PostToolDecision>
```

`PostToolDecision`（`dsh-tools/src/contracts.ts:375-389`）：

```ts
| { kind: 'accept'; content?: ContentBlock[]; value?: never; additionalContexts?: UserMessage[] }
| { kind: 'accept'; value: JsonValue; content?: never; additionalContexts?: UserMessage[] }
| { kind: 'block'; feedback: ContentBlock[]; info?: ToolErrorInfo; additionalContexts?: UserMessage[] }
```

限制：不能同时替换 value 与 content；失败结果不能替换 value；不能改写入参（`contracts.ts:372-373`，"arguments 已经落日志"）。

### B2. 层序（决定模块 2 挂哪）

- dispatch：`ctx.waterfall(scopeTarget(...), 'tools/post-execute', ...)`（`dsh-tools/src/pipeline.ts:495-498`）
- 组合：串行链，`next()` 进入下一层；`{prepend:true}` 用 `unshift` 插到**最前 = 最外层**（`cordis/src/events.ts:246-269`）
- spill-policy：`{prepend:true}` 且先 `await next()`（`dsh-spill-policy/src/index.ts:134-151`）；**且对 `read` 结果从不外置**

→ 结论：**我们的 post-execute 用普通注册（不 prepend）**，就能在 spill 之前看到原始输出。
→ 注意注册顺序：若在 spill 之后又 prepend，会跑到 spill 外面，只能拿到已截断文本。

### B3. `additionalContexts` 的合并语义

- 类型 `UserMessage[]`（`dsh-tools/src/contracts.ts:347`）
- 合并：`[...result.additionalContexts ?? [], ...decisionContexts]`（`pipeline.ts:512-515`）；tool body 延迟上下文在前（`:318-321`）
- 批量累积后 splice 进下一步 inbox（`dsh-batch.ts:268`、`dsh-agent-loop/src/agent.ts:600-602`）
- 正确写法（官方范例 `dsh-repeat-tool-reminder/src/index.ts:224`）：`{ ...downstream, additionalContexts: [ours, ...downstream.additionalContexts] }`，且必须带 `source` 标签

### B4. 注册新工具 / 按 agent 隐藏工具

- `ctx.tools.register(defineTool({...}), { when? })`（`dsh-tools/src/index.ts:128`），返回精确 disposer
- 按 agent 注册：`agent.ctx.tools.register(...)`（`dsh-subagent/src/structured.ts:83`），子上下文销毁即注销
- `when` 每个模型步求值，且在 `agent/pre-step` **之前**（`dsh-agent-loop/src/agent.ts:298`）
- 工具过滤：`restrict({allow, deny})` 需要 scoped ctx（`dsh-tools/src/index.ts:162-166`）

→ 模块 2 的"固定 Schema MCP 网关"（隐藏 `mcp__*`、暴露 `mcp_search`/`mcp_invoke`）与模块 5 的 `ctx_recall`/`ctx_pin`，都能按 agent 精确注册/遮蔽，不影响别的 agent。

### B5. spill 现状

- `dsh-spill` 只是抽象存储（`saveText`）；策略在 `dsh-spill-policy`，后端在 `dsh-spill-local`
- 配置：`{ maxInlineTokens? }`（不配=关闭）+ `{ root?, cleanupPeriodDays? = 30 }`
- 模型看到的模板（`dsh-spill-policy/src/notice.ts:5-24`）：`Omitted N bytes. Full formatted result stored at: <locator>. Use read with offset/limit, or grep this path to search within it.`
- 截断方式：头 + 尾各半预算，中间 `\n\n[...]\n\n`

### B6. 已有的"重复读/去重"能力：**没有**

- `dsh-repeat-tool-reminder`：只按 `name+canonicalArgs` 计数（阈值 3/5/8）并**追加提醒消息**，不改结果、不拦截
- `dsh-fs-observation-policy`：只保证"写前必须读过"（`FS_NOT_OBSERVED`），与去重无关
- `dsh-spill-policy`：只看 token 预算，不看历史

→ 模块 2 的"精确基线重复读拦截"是**全新能力，无冲突**，但也意味着没有现成轮子，要自己兜 fail-open。

---

## 3. 接缝 C：会话与代理事件

### C1. 生命周期事件

`dsh-agent/src/runtime-types.ts:291-351`：

```ts
'agent/created'(payload: { agent: Agent; source: SessionStartSource; signal?: AbortSignal }): undefined | Promise<undefined>   // serial，await 后才算创建完成
'agent/disposed'(payload: { agent: Agent }): void                                                                              // emit
'agent/status'(payload: { agent: Agent; status: AgentStatus }): void                                                           // emit，仅状态变化时
'agent/pre-step'(payload: { agent; messages: UserMessage[]; turn; step; signal; modelSelection },
                 next: () => Promise<PreStepDecision>): Promise<PreStepDecision>                                               // waterfall
```

`AgentStatus = 'idle' | 'running'`（`runtime-types.ts:136`）。**`idle` 就是"没有 driver 在跑"，是模块 4 折页的唯一安全窗口**。
`agent/pre-step` 的返回值可带 `messages`（`runtime-types.ts:139-146`）——注入的消息会被**持久追加入日志**，不能每轮都塞。

### C2. `session/event` 是 fire-and-forget

`dsh-session/src/index.ts:79`：`'session/event'(session: Session, event: SessionEvent): void`
实现（`:404-421`）只 `void Promise.resolve(returned).catch(...)`，**不 await** → 观察者不会拖慢 TTFT。适合做：用量记账、FTS 索引、统计。

### C3. 读取 API

- `snapshotEvents(fromSeq=0, toSeqExclusive=seq)`（`dsh-session/src/index.ts:759`）——**已标 deprecated**，"新调用禁止"；返回冻结数组，**不含 header**
- 推荐：`deriveMessages()`（`:1079`）、`eventAt(seq)`（`:745`）、`get seq()`（`:791`）、`requestHeader()`（`:1007`）、`requestContext()`（`:1028`）、`toolHistory()`（`:1048`）
- header 不是事件，来自 `requestHeader()`

### C4. `assistant/message` 与 usage 精确字段

`dsh-session/src/types.ts:349-357` → `{ turn, step, message, stream, usage?, interrupted? }`
`dsh-llm/src/types.ts:182-196`：

```ts
export interface TokenUsage {
  inputTokens: number      // 仅未命中缓存的输入
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number  // 命中缓存的输入
  cacheWriteTokens?: number // 写入缓存的输入
  reasoningTokens?: number
}
```

三类输入互斥，"billed input = sum of the three"（`types.ts:174-181`）。
DeepSeek 映射（`dsh-llm-deepseek/src/translate.ts:36`）：`input_tokens / output_tokens / cache_read_input_tokens / cache_creation_input_tokens`。

→ **Cache 命中率 = cacheRead / (input + cacheRead + cacheWrite)**；**总上下文长度 = 三者之和 + output**。这是模块 3/4 的度量口径。

### C5. `request/context`

`dsh-session/src/types.ts:260-269`：`{ provider, model, contextWindow?, systemPromptUpdate? }`，
**只在字段变化时**才 append（`dsh-agent-loop/src/agent.ts:717-729`）→ 必须缓存最后一次值，不能每轮读"最新事件"。

### C6. 可用事件总表（节选，完整见附录）

核心 14 个：`turn/start|end`、`step/start|end`、`user/message`、`developer/message`、`system/message`、`assistant/message|attempt`、`tool/call`、`tool/result`、`request/header`、`request/context`、`session/end-seed`。
插件扩展：`compaction/start|summary|end|prune`（`dsh-compaction/src/types.ts`）、`llm/retry*`、`agent/inbox/*`、`model/selection`、`image/offload`。

### C7. 取当前 session/agent

`ctx.sessions`（`SessionStore`）、`ctx.agents`（`AgentRegistry`）；工具里用 `exec.agent.session`；`agent.session` 是权威日志。

---

## 4. 接缝 D：压缩接管

### D1. 接缝本体

`ctx.compaction`，抽象 `CompactionEngine`（`dsh-compaction/src/index.ts:119-122`），三个抽象方法：

```ts
compactIfNeeded(agent, trigger: 'pressure' | 'context-overflow', signal): Promise<CompactionResult | null>
compactNow(agent, signal, sourceCommandId?): Promise<CompactionResult | null>
compactRegion(start: SessionSeq, end: SessionSeq, agent, signal?): Promise<CompactionResult>
```

**一个 context 只能有一个实现**（"Load one implementation per context"）。

### D2. `dsh-compaction-basic` 的触发逻辑

- 配置（`dsh-compaction-basic/src/config.ts:20-108`）：`thresholdRatio 0.8`、`retainRatio 0.16`、`headroomTokens 65536`、`maxTokens`、`compactionRetries 1`、`maxOverflowRetries 1`、`auto true`、`modelPolicies`
- 阈值：`thresholdTokens = floor(min(W*thresholdRatio, W - outgoingReservation - headroomTokens))`
- 触发点：`agent/pre-step`（pressure）、`agent/request`（换模型时，prepend）、`agent/request-error`（`CONTEXT_WINDOW_EXCEEDED`）
- **确实调 LLM**：`summarize()` → `ctx.llm.stream({ purpose: 'compaction' })`，并**复用热前缀**

### D3. preset 里的嵌套与接管约束

`dsh-web-app/presets/standard.patch.yml:72-86`（ptc/cordis 同构，minimal 少 tool-result-pruner）：

```yaml
- id: compaction
  name: cordis:group
  group: true
  isolate: { compaction: true, toolResultPruner: true }
  config:
    - id: compaction-basic
      name: '@deepseek-ai/dsh-compaction-basic'
    - id: command-compact
    - id: tool-result-pruner
```

- 顶层 patch **打不到** preset 内部子行（`dsh/docs/upgrade-guide/v0.2.2-rc.1/.../guide.md:26` 明确写了）
- patch 语义是**整行 config 替换**（`dsh-base/README.md:90`），不合并

### D4. `internal/config` 是什么

`cordis/src/events.ts:362`：`'internal/config'(fiber: Fiber, next: () => any): any`
在 `FiberContext.resolveConfig` 里被 waterfall 调用（`cordis/src/fiber.ts:676-679`）。
`{ global: true }` 可以收到**嵌套 preset 树**的每一行加载 → 这是唯一能改到 preset 内部的官方手段。
写盘请走 `ctx.configEditor.edit(entry, change)`（`dsh-config-editor/src/index.ts:87-109`，带文件锁 + 预验证）。

### D5. billion-context 的 gate（可复用范式）

- 判定用 global 标记 `globalThis.__BILI_DSH_COMPACTION_VERDICT__ === 'active'`，只在原生后端真正激活时置位
- 抑制：`ctx.on('internal/config', (raw, next) => ...)` 里递归 `plugins` 数组，命中 `@deepseek-ai/dsh-compaction-basic` / `@deepseek-ai/dsh-command-compact` 就 `{...row, disabled:true}`
- 安全性三件套：①  未激活则原样返回；②  gate 是**独立 entry**，与后端解耦；③  preset 通过 `inject: [biliBasicCompactionPolicy]` 等待 gate 的 service，而不是等待后端——这样后端禁用时 preset 不会 PENDING 卡死
- **注意**：`billion-context` 在 `package.json` 的 `dependencies` 里，但**不在 `dsh.profile.bundles`** 里 → 它的 patch 层当前**根本没生效**，别以为它在跟你抢

### D6. 现有插件占位

- `dsh-context@0.87.2`：只挂**客户端 session-projection**（`contextTimeline/contextHeaders/contextActivity`）+ `/context` 命令与 UI，不注册 `ctx.compaction`、不追加事件 → 只在"事件命名/UI 槽位/统计口径"上可能冲突
- `dsh-compaction-effort-inherit`：单个 `llm/stream` listener，只改 `purpose === 'compaction'` 的 `reasoningEffort`，fail-open → 我们自己发的折页请求保持 `purpose: 'compaction'` 就能继承 effort；且它**原地改 options**，所以我们构造 options 时不能 freeze

### D7. 摘要注入与持久化

- **没有**"给某段 seq 注入外部摘要"的公开 API（NOT FOUND）；可用的钩子是 `protected summarize()` 覆写、`compaction/summary-error` waterfall、或整体继承 `CompactionEngine`
- 压缩结果是**普通会话事件**：`compaction/start|summary|end` + 一条 `user/message{surfaceOp:'replace', sourceEventSeqs}`；重启后靠重放重建（`dsh-session/src/surface.ts:594`），且摘要消息带 `source.kind === 'compact-checkpoint'` 标记（`dsh-compaction/src/checkpoint.ts:19-25`）

---

## 5. 最终技术方案（据此修正）

### 5.1 架构定调

> **dsh-ctx-vm = 一个"像 compaction 一样工作、但比它更精细"的上下文管理层。**
> 所有对模型可见性的改变，都以 **追加会话事件**（`surfaceOp: replace` + `sourceEventSeqs` + 自有 `ctxvm/*` 事件）落地；
> 原文一律不动，SQLite 存全文与血缘，任何时刻可按 `obj:`/`blk:` 精确还原。

这条路线同时满足三条非目标：不改写原始日志（只追加）、不猜上游 TTL（折页由我们自己的经济门控决定）、不阻塞 TTFT（`session/event` 与 `agent/status` 都不阻塞）。

### 5.2 五个模块的落点

| 模块 | 落点 | 依据 |
| --- | --- | --- |
| 1. SQLite CAS + FTS5 + 血缘 | 进程内 `node:sqlite`，库文件放 `$DSH_HOME/dsh-ctx-vm/<sessionId>.db` | C3/C4；已验证 FTS5 可用 |
| 2. 出生点外置 | `tools/post-execute`，**普通注册**（在 spill 内层看原始输出）；`read` 中小文件豁免；外置后返回 Object Card | B2/B5 |
| 2b. 重复读拦截 | `tools/execute` around-中间件，用 `{path → sha+seq}` 账本 + 当前视图活跃区判定 | B1/B6（无现成实现） |
| 2c. MCP 固定网关 | `agent/ctx.tools.register` 注册 `mcp_search`/`mcp_invoke`，`restrict` 遮蔽 `mcp__*` | B4 |
| 3. 4-Zone 投影 | Zone 0 = `systemPrompt` 的 `complete` section；Zone 1 = 追加的 `ctxvm/fold` + `surfaceOp: replace`；Zone 2/3 = 原始事件 | A2/A4 |
| 4. CADOC 门控 + 折页 | 在 `agent/status === 'idle'` 触发；Step 1 纯确定性；Step 2 用 `ctx.llm.stream` 侧链（`purpose:'compaction'` 以继承 effort） | A3、C1、D6 |
| 5. `ctx_recall`/`ctx_pin` + Recall Hint | 工具用 `defineTool` 注册；Hint 走 `ctx.systemPrompt.context`（in-history 追加）或按需 sparse 注入 | B4、A5 |

### 5.3 为什么 Zone 1 "只追加"仍能保证前缀稳定

派生视图 = 事件折叠。折页时我们**只追加**两类事件：`ctxvm/fold`（记录血缘）与带 `surfaceOp.replace` 的替换消息。
替换发生在 Zone 1 内部（已消费区），其后的 Zone 2/3 内容不变；
因此**下一轮请求的 prefix 仍然等于上一轮请求的 prefix 加上已冻结的 Zone 1 尾部** —— 除非本次折页跨越了未冻结后缀，这正是 CADOC 门控要拦的。

### 5.4 与 compaction-basic 的关系

- 默认：**接管**（`internal/config` 全局改写 + 独立 gate entry + `inject` 握手），host 行再补 `auto:false` 双保险
- 兜底：gate 未激活时**原样返回 config**，preset 继续用原生 compaction；插件从 `bundles` 移除后整层消失，自动回到 stock
- 绝不允许：preset 行 `inject` 指向一个可能不存在的 service（那会让新会话 PENDING 卡死——billion-context 的注释里记录过这个事故）

---

## 6. 待你确认的 4 个决策点

1. **投影实现路径**：接受"追加 surface 事件"（官方唯一可行）而不是"内存虚拟视图"？
2. **Zone 3 Recall Hint 的承载**：(a) `systemPrompt.context` 追加系统提示（不破前缀，推荐）；(b) `agent/pre-step` 注入 user message（会持久化、会被后续折页）；(c) `additionalContexts`（只在工具调用后出现）。
3. **压缩接管默认值**：默认接管并在 profile bundles 中启用，还是默认**不**接管（先只做投影，观察一轮）？
4. **依赖安装方式**：工程目录内 `node_modules` 用 npm 装（已验证），profile 侧用 **Plugins → Add plugin** 指向本地目录（当前会话没有 `plugin_manager` 工具）。

---

## 附录：核心事件清单（模块需要的）

| 事件 | 关键字段 | 用途 |
| --- | --- | --- |
| `assistant/message` | `usage{input,cacheRead,cacheWrite,output}`, `stream` | 真实用量锚点 |
| `request/context` | `provider, model, contextWindow` | 上下文窗口（需缓存） |
| `request/header` | `header.config, tools, reason` | 缓存纪元、工具快照 |
| `tool/call` / `tool/result` | `name, arguments` / `message, error, meta` | 外置与去重 |
| `compaction/start|summary|end|prune` | `shadowedSeqs, shadowedTokenCount, summary` | 与原生压缩共存/接管 |
| `system/message` | 渲染后的系统提示 | Zone 0 哈希 |
| `user/message` | `source.kind` 区分人类/注入 | Zone 3 保护不变量 |
