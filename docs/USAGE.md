# dsh-ctx-vm 使用指南

`dsh-ctx-vm` 是 DeepSeek Harness（DSH）的虚拟上下文内存插件。它通过**无损内容寻址归档 + 前缀稳定的四区布局 + 缓存经济门控（CADOC）自动折页**，在长对话中把常驻上下文压低、保住 Provider 的 KV 前缀缓存命中率，并保证被外置或折叠的原始字节随时可 100% 还原。

---

## 1. 这个插件做什么

插件由三层机制组成，均采用 fail-open（任何内部异常只降级放行，绝不阻断正常对话）：

1. **入口减负（工具返回时生效）**
   - **重复读去重（Dedupe）**：短时间内重复 `read` 同一个未修改的文件时，自动折叠为一行 `unchanged` 提示，不把同一份源码反复塞进上下文；若文件已修改，保留完整新内容并附变更提示。
   - **出生点外置（Objectify）**：体积超过阈值（默认 `> 4 KB` 或 `> 60 行`，首次 `read` 放宽至 `8 KB`）的工具输出，原地归档到磁盘侧车文件，只在上下文保留一张紧凑的对象卡片（含头尾行、报错行、JSON 结构和 `obj:<hash>` 句柄）。
2. **四区布局与自动折页（回合空闲时生效）**
   - 将会话表面划分为只追加的四区：**Zone 0**（系统提示与工具声明，冻结）→ **Zone 1**（只追加的历史折页 checkpoint 账本）→ **Zone 2**（可折叠的已消费工作区）→ **Zone 3**（受保护的近期热区，默认保留最后 `2` 轮且至少 `32k` token，小窗口按红线比例自动缩放）。
   - 仅当 **CADOC 缓存经济门控**判定「省下的后续缓存读 > 折点后的单次全价重读」，或上下文超过**抗注意力腐烂红线**（`min(窗口 × 45%, 140k)`）时，才在 `agent/status === 'idle'` 维护窗口内一次性吃满整段 Zone 2，替换为一条紧凑 checkpoint（小批次为逐条索引，大批次为语义目录或侧链 LLM 结构化摘要），同时把完整逐条索引写入 `blk_<hash>`。
   - 当 Zone 1 账本自身增长超过巩固阈值（默认 `24k`，小窗口自动缩放到 `ceiling × 15%`）时，下次折页顺带把旧 checkpoint 塌缩成一行指针，零额外缓存失效。
3. **窗口溢出兜底（请求报错时生效）**
   - 当 Provider 返回 `CONTEXT_WINDOW_EXCEEDED` 时，插件跳过经济门控执行确定性强制折页，并按「正常热区 → 保留 1 轮 / 0 token → 保留 0 轮 / 0 token」逐级退阶，成功后返回 `{ kind: 'retry' }` 让主循环自动重试（单轮最多 2 次）。

---

## 2. 装上后有什么变化

### 模型与用户可见的变化
- **大段工具输出变成对象卡片**：例如构建日志、长文件读取会显示为：
  ```text
  [ctx-vm] archived bash command=npm test — 48210 bytes / 912 lines, handle obj:3d13934280f35b5d
  first matches for error-like lines (3+):
    L412 TypeError: ...
  head: ...
  tail: ...
  retrieve: ctx_recall({ id: "obj:3d13934280f35b5d" }) returns the exact original bytes; ...
  ```
- **重复读取同一文件变成一行提示**：`[ctx-vm] unchanged: <path> — ... Identical content is already in the context above`。这是正常去重，不是工具报错。
- **长对话达到阈值后自动折页**：历史多轮被折叠为一条 `[ctx-vm] folded N messages ...` 或五段式语义摘要，底部附 `blk_<hash>` 索引句柄与检索说明。
- **系统提示（Zone 0）多出一段静态协议说明**（`ctx-vm:protocol`，约 650 字符，整场会话字节不变，不破坏前缀缓存），告诉模型如何调用 `ctx_recall`。
- **工具列表新增 `ctx_recall`**，供模型按需分页取回原文或搜索历史。

### 磁盘与性能变化
- **归档目录**：默认位于 `<DSH_HOME>/dsh-ctx-vm/`（Windows 为 `C:\Users\<用户名>\.dsh\dsh-ctx-vm\`）：
  - `index.sqlite`：对象元数据、折页块血缘、FTS5 全文索引、去重账本与统计计数器；
  - `objects/<前2位hex>/<sha256>.bin`：按两级目录分桶的原始字节侧车文件（跨会话共享、内容寻址去重，支持 `subagent_fork` 子代理直接解析父会话句柄）；
  - `diag.log`：启动、Zone 0 装配与门控拒绝诊断日志。
- **缓存与成本效果**：长对话单次折页后第 1 步仅重读 checkpoint + Zone 3，第 2 步起缓存命中率即可恢复至 **97%–99%**。

### 宿主 Compactor 配合要求
- 开启 `fold.apply: true` 时，**务必在 profile 补丁中禁用宿主自带压缩插件**（`@deepseek-ai/dsh-compaction-basic` 和 `@deepseek-ai/dsh-command-compact` 均设 `disabled: true`），避免两者争抢 `surface` 替换导致反复打穿缓存。
- 修改插件代码或 `cordis.patch.yml` 配置后，需要**重启 DSH** 生效。

---

## 3. `ctx_recall` 怎么用

`ctx_recall` 是无损归档的读取与观测工具，默认分页返回（每页默认 120 行，硬上限 400 行），避免一次把几百 KB 灌回上下文。

### 3.1 按对象句柄还原原始工具输出（分页）
```json
{ "id": "obj:3d13934280f35b5d", "offset": 1, "limit": 120 }
```
- `id`：卡片或索引里给出的 `obj:<16位hex>`；
- `offset`：1-based 起始行号（默认 `1`）；
- `limit`：返回行数（默认 `120`，最大 `400`）；
- 返回字段包含 `lines / totalLines / truncated`，若 `truncated: true`，提高 `offset` 继续翻页。

### 3.2 按块句柄查看被折页的逐条消息索引
```json
{ "id": "blk_dbb25d8934bfe69b", "offset": 1, "limit": 120 }
```
- 查看折页 checkpoint 背后的完整逐条消息清单，每行附带对应原始消息的 `obj:<hash>` 句柄，可进一步按 `obj:` 取回任意一条原始消息（含完整 `tool-call` 参数与 `reasoning`）。

### 3.3 按关键词全文检索（FTS5）
```json
{ "query": "CONTEXT_WINDOW_EXCEEDED" }
```
- 自动支持驼峰与下划线分词（如搜 `BACKOFF` 可命中 `MAX_BACKOFF_MS`），最多返回前 5 条相关片段及 `object:<hash>` / `block:<id>` 句柄。

### 3.4 查看插件实时状态与四区分布
```json
{ "status": true }
```
典型输出：
```text
zone0=2259tok/1nodes zone1=3634tok/3nodes zone2=406154tok/871nodes zone3=17843tok/53nodes
folds applied=8 declined=21 forced=0 aggregate=5 summarised=1
saved tokens (est)=718000 checkpoint tokens (est)=8420 sidecar tokens (est)=6200
objects=1899
sidecar llm=available provider=deepseek model=deepseek-chat window=128000 maxOut=-
```
各字段含义：
- `zone0..zone3`：当前四区节点数与估算 token 分布；
- `applied / declined / forced`：已应用折页 / 门控拒绝 / 溢出强折次数；
- `aggregate / summarised`：走重折页目录模式的次数 / 成功生成侧链 LLM 摘要的次数；
- `sidecar llm=...`：侧链模型服务是否就绪及当前会话路由信息。

---

## 4. 关键配置速查

在 profile 的 `cordis.patch.yml` 中挂载 `dsh-ctx-vm`（行 id 默认 `ctx-vm`）：

| 配置键 | 默认值 | 作用 |
|---|---|---|
| `enabled` | `true` | 插件总开关；`false` 时完全不挂载任何钩子 |
| `fold.apply` | `false` | **是否允许写入会话折页**；生产启用必须设为 `true` |
| `objectify.enabled` | `true` | 大工具输出外置为对象卡片 |
| `dedupe.enabled` | `true` | 重复读取未修改文件去重 |
| `cadoc.minBatchTokens` | `20000` | 触发经济折页的最小节省批次 |
| `cadoc.absoluteRotCap` | `140000` | 抗注意力腐烂绝对红线（token） |
| `cadoc.contextWindowRatio` | `0.45` | 抗腐烂红线占模型窗口比例（与绝对红线取小） |
| `zone.tailTurns` | `2` | 尾区最少保护轮数 |
| `zone.retainTokens` | `32000` | 尾区最少保护 token（小窗口按 `ceiling × 30%` 封顶） |
| `fold.summaryMaxTokens` | `2000` | 侧链摘要输出 token 预算 |
| `fold.consolidateTokens` | `24000` | Zone 1 账本触发合并巩固阈值（小窗口按 `ceiling × 15%` 封顶） |
| `logging` | `'error'` | 控制台日志级别：`silent / error / info / debug` |

---

## 5. 故障排查手册

### 第一步：先看两处权威观测
1. 在会话中调用 `ctx_recall({ status: true })`，核对四区 token、计数器与 `sidecar llm` 状态；
2. 查看诊断日志 `<DSH_HOME>/dsh-ctx-vm/diag.log`（Windows PowerShell）：
   ```powershell
   Get-Content "$env:USERPROFILE\.dsh\dsh-ctx-vm\diag.log" -Tail 40
   ```

### 常见症状与排查方法

| 症状 | 可能原因 | 检查与处理 |
|---|---|---|
| **插件疑似没生效、`ctx_recall` 不存在** | `enabled: false`、未重启 DSH、或补丁未生效 | 查 `diag.log` 是否有最新时间戳的 `boot fold.apply=...` 与 `zone0: registered`；若无，检查 profile 补丁并重启 DSH |
| **会话很长但 `folds applied` 一直不涨、`declined` 持续涨** | 批次未达 `minBatchTokens` 或经济净收益为负 | 查 `diag.log` 中的 `fold declined reason=... total=... saved=... suffix=... ceiling=... net=...`：`below-min-batch` 说明 Zone 2 尚未攒够；`below-threshold` 说明作废后缀大于预期收益（DeepSeek 50:1 缓存价差下正常会攒更大批次） |
| **`aggregate > 0` 但 `summarised = 0`** | 侧链无可用 LLM、成本超 25% 收益上限、超时或 `max-tokens` 截断 | 先看 `status` 里的 `sidecar llm=` 是否为 `available`、provider/model 是否非 `-`；再查 SQLite `stats` 表里的 `folds_summary_too_expensive`、`folds_summary_fallback` 与 `fold_sidecar_fail:*`；若见 `max-tokens`，适当提高 `fold.summaryMaxTokens` |
| **折页后缓存命中率暴跌且多轮不恢复** | 宿主 `compaction-basic` 未禁用，或 Zone 0 动态变动 | 确认 profile 补丁已禁用 `compaction-basic` / `command-compact`；检查 `diag.log` 中 `assemble sections=[...]` 是否在每步保持稳定 |
| **`ctx_recall` 返回 `missing`** | 句柄拼写错误、或指向旧版本/已清理的归档目录 | 确认 `dbDir` 配置未改变；改用 `ctx_recall({ query: "<关键词>" })` 全文检索定位正确句柄 |

### 紧急回滚 / 临时止血
- **只关自动折页，保留对象卡片与 `ctx_recall`**：将配置 `fold.apply` 改为 `false` 并重启；已归档的历史 `obj:` / `blk_` 仍可正常 `ctx_recall`。
- **完全停用插件**：将 `enabled` 改为 `false` 并重启；会话日志中已写入的 checkpoint 仍为标准 `user/message`，不影响会话重放。
