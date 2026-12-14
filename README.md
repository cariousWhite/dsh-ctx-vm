# dsh-ctx-vm

> ## ⚠️ 已停止维护 · No longer maintained
>
> **本插件正在进行大幅重构，当前版本停止维护，请勿安装或依赖。**
>
> 重构的原因：本项目在真实会话上实测发现，当前架构的压缩输入只覆盖原始内容的
> 一小部分（思考、工具调用参数、工具结果合计约占 90%），摘要因此反复丢失关键事实；
> 而宿主本身已经无损保存了全部原文。新的架构不再复制历史，而是**只存指针、按需回读**。
>
> **替代方案：作者将另开一个采用新架构的上下文管理插件（新仓库、新包名）。**
> 届时会在本仓库 README 顶部给出链接。在此之前，请勿在重要会话中使用本插件。
>
> 仓库保留只读，作为旧架构与实测数据的记录。
>
> ---
>
> **This plugin is no longer maintained.**
>
> A rewrite is in progress and this version must not be installed or relied on.
> Measurements on real sessions showed the current pipeline feeds the summariser only
> a fraction of the original content, while the host already keeps every event
> losslessly — so the new architecture stores pointers and reads originals on demand
> instead of duplicating history. A successor plugin with a new package name will be
> published separately and linked here. The repository stays read-only as a record of
> the old architecture and the measurements behind this decision.

面向 [DeepSeek Harness](https://harness.deepseek.com)（DSH）的虚拟上下文内存插件。

## 装上之后，长会话直接获得三项收益：

1. **把上下文压在注意力甜区**：会话内容默认控制在**窗口 45% 与 25 万 token** 的较小值以内（可调），避免长会话一路滑进长上下文退化区。上限只管插件折得动的那部分——工具 schema 与系统提示不计入。
2. **压掉的东西随时能查回来**：工具输出外置与历史折页**全部无损可逆**——原文逐字节归档在本地，索引、句柄与状态底账一并保留，需要细节时用 `ctx_recall` 精确取回。模型在压缩后忘掉的东西不是消失了，而是换成了可检索的地址。
3. **压缩收益严格高于不压与无脑压**：按模型真实的 Prompt Cache 读写价差做经济核算，**只有未来节省超过前缀失效成本才执行折页**——既不放任上下文膨胀，也杜绝频繁压缩打断缓存反而更贵。

---

## 为什么需要它

超长编码会话往往同时在三个方向失控，而传统的“满窗口后整段摘要压缩”会带来新的副作用：

1. **工具输出快速淹没上下文**：一次构建日志、测试输出或大文件读取动辄几十 KB，反复读取同一文件还会成倍叠加。
2. **宿主压缩有损且不可逆**：原文被摘要覆盖后，精确报错行、路径、符号名和早期决策约束往往永久丢失。
3. **盲目压缩打断缓存前缀**：像 DeepSeek 这样缓存读与全价输入存在 **50:1** 价差的模型，为了省下少量旧消息而频繁改写上下文中间段，会让后方长后缀全部失效重写，反而更贵。

`dsh-ctx-vm` 在不修改 DSH 内核的前提下，将上下文视作“带冷热分层与可逆换页的虚拟内存”来治理：大输出在诞生点外置为紧凑卡片，旧轮次按缓存经济学择机折页，**任何原文永远保留在本地磁盘，可随时用 `ctx_recall` 精确取回**。

---

## 工作原理

### 1. 四区投影（Prefix-Stable 4-Zone Projection）

每次请求前，插件将当前可见会话 surface 划分为四个连续区域，确保前部前缀长期字节稳定、命中 Prompt Cache：

```text
Zone 0  系统提示 + 静态协议注记（ctx-vm:protocol）      永不变化，静态哈希锚定
Zone 1  冻结折页账本（T1/T2 checkpoints）               仅追加，字节确定
Zone 2  近期原始交互 + 对象卡片                         可控热区，折页候选区
Zone 3  受保护尾区（最近 N 轮 ∪ 保底 token）            永不折页，保住当前工作集
```

- 折页边界严格对齐**原子工具调用组**（`assistant(tool-calls)` 与后续 `tool/result`），绝不劈开配对消息导致供应商接口报错。
- 尾区保底 token（`zone.retainTokens`）与账本巩固阈值（`fold.consolidateTokens`）会自动按当前抗腐烂红线按比例封顶，避免在 128k 等中等窗口下挤占全部空间导致折页死锁。

### 2. 入口防线：对象外置与重复读去重

插件以普通优先级监听 `tools/post-execute`（位于 `dsh-spill-policy` 内层，能看到未经截断的原始结果）：

- **诞生点外置（Objectify）**：超过字节/行数阈值的大工具输出（首次 `read` 享有 `exemptReadMaxBytes` 豁免），原文按 SHA-256 原子落盘为侧车文件 `objects/<ab>/<sha>.bin`，并在会话中替换为紧凑的**对象卡片**（含首尾行、错误帧、JSON 结构摘要与 `obj:<16位哈希>` 句柄）。只有卡片体积明显小于原文（< 50%）时才替换。
- **重复读去重（Dedupe）**：记录每个会话读过的文件路径、内容哈希、日志位置与外置句柄。
  - 文件未修改且仍在活跃窗口、未被折页移出：内联读过的文件折叠为一行 `unchanged` 墓碑；此前已外置的文件直接提示归档句柄与 `ctx_recall` 调用方式，避免误导模型“原文在上文”。
  - 文件已修改：保留完整新内容并附带变更提示（超大时仍可外置为卡片）。
  - 局部读取（带 `offset`/`limit`）、失败调用、PTC 内部调用与插件自身工具均原样放行。

### 3. 两级折页（T1 / T2）与 Zone 1 巩固

当 Zone 2 满足折页条件时，插件先将覆盖范围内的每条原始事件无损归档（`assistant/message` 归档时自动剥离冗余逐 token `stream` 帧，并以稳定键序多行 JSON 落盘），再通过 DSH 标准的 `surfaceOp: replace` 提交单个 checkpoint：

- **两级模式**：
  - **轻量索引（`index`）**：折页条目估算低于 `fold.maxIndexTokens` 时，直接输出逐条索引（每条含 `seq`、摘要标签与 `obj:` 句柄）。
  - **聚合摘要（`aggregate`）**：条目较多时，完整逐条索引写入 T1 冻结块（`blk_<16位哈希>`），会话中仅放紧凑目录或侧链摘要 + `blk_` 检索尾注。
- **T1 → T2 递归血缘**：每个冻结块在 `block_members` 表中记录其覆盖的所有 `seq`、对象哈希与子块 ID，支持相邻 T1 块合并为 T2，并可递归展开回全部原始事件。
- **Zone 1 巩固（Consolidation）**：当 Zone 1 历史 checkpoint 总 token 超过 `fold.consolidateTokens`（按红线 15% 封顶）时，下一次折页会顺带吸收旧 checkpoint，将其折叠为单行指针（旧块标记为 `merged_into`，血缘仍完整可查）。

### 3.1 轮内投机、轮末落地（Speculative Fold）

折页本身只在一轮结束时提交——但它要等的那个模型调用，被提前到了**这一轮还在跑工具的时候**：

- 工具调用期间，插件用 `session/event` 观察（不挂在工具返回的关键路径上），每 4 条工具结果探一次门控；
- 门控通过后**把区间钉死**在当前 Zone 2 上，构建真实转录并发出摘要请求，结果挂在内存里（`pending`），**不写 surface**；
- 这一轮结束（agent 回到 idle）时，若摘要已就绪就**零模型调用直接提交**；还在跑就等它，窗口被收回也不取消请求，留给下一轮；
- 提交前用 `foldCostTokens = 0` 再复核一次经济性（摘要已是沉没成本），仍不划算就丢弃并计入 `fold_speculation_discarded`。

被钉死的区间是**已沉降的过去**（热区永不入内），surface 又是 append-only，所以这份摘要不会过期。代价是：`ctx_recall({ status: true })` 里现在能看到投机命中率与浪费量。

### 4. CADOC 缓存经济学门控与溢出兜底

普通空闲维护窗口（`agent/status = idle`）下，插件用 **CADOC** 公式判断本次折页是否划算：

```text
净收益：T_rem · Δ_saved · α > L_suffix · (1 - α) + C_fold
```

- `α = cachePriceRatio`（缓存读 / 新输入价格比，DeepSeek 约 `0.02`，10:1 供应商可设 `0.10`）；
- `Δ_saved` 为每轮节省 token，低于 `cadoc.minBatchTokens` 不触发小额折页；
- `L_suffix` 为折页点之后被迫重写缓存的后缀长度，`T_rem = residualTurns` 为预期剩余轮数。
- **抗注意力腐烂硬红线**：当活跃上下文超过 `min(contextWindow · contextWindowRatio, absoluteRotCap)` 且折页确实能恢复净空间时，强制触发折页。
- **窗口溢出应急兜底**：若请求触发 `CONTEXT_WINDOW_EXCEEDED`，监听 `agent/request-error` 以确定性路径按梯级收紧保护尾区（默认 → `tailTurns=1` → `tailTurns=0` 且至少保留最后 1 个完整原子组），折页后交由循环自动重试。

### 5. 侧链语义摘要（Sidecar Summary）

只要折页带有真实正文（`user` + `assistant` 合计 ≥ 2 KB），插件就复用当前会话的 provider/model 发起一次独立侧链请求，生成五段式结构化摘要。**摘要不是成本可选项**：按旧的"成本达标才做"逻辑，实测 17 次折页里只有 2 次付得起，其余全部落回确定性目录——而确定性目录已经把每条消息砍成"首 80 字 + 末 120 字"，中段的流程性知识在进模型之前就没了。

- **输入是真话**：`buildSummaryTranscript()` 直接读原文。散文按头尾裁剪，但**代码块、命令行，以及提到 workflow / 配置路径 / publish·deploy·release / 禁止字样的句子永远不裁**；工具输出压成一行存根，错误保留错误码。
- **五栏按"丢失代价"排序**：`Standing State` → `Procedures & Commands` → `Decisions & Constraints` → `Open Work & Errors` → `Files & Symbols`。超预算时按相反顺序整栏丢弃，最后死保前两栏，绝不切半行命令。
- **巩固只合并不重算**：Zone 1 巩固时旧摘要按栏确定性归并（命令原文、路径、实体名做去重键），零 LLM 调用，避免"传话漂移"。
- **失败必须显式**：侧链不可用、超时或返回空时不再静默，checkpoint 顶部写明 `[ctx-vm] summary: unavailable (<原因>)`，提醒下一轮先 `ctx_recall` 核对流程再动手。

### 6. 精确取回与状态观测（`ctx_recall`）

插件注册内置工具 `ctx_recall`，支持四种互斥模式（同时传两个入口参数会直接报错，不会静默挑一个）：

- **按句柄分页读取原文**：`ctx_recall({ id: "obj:<hash>", offset: 1, limit: 120 })` 或 `ctx_recall({ id: "blk_<id>" })`，兼容 `object:` / `block:` 前缀；单页硬上限 **16 KB**，严格按实际输出行数报告 `lines`，分页续读不漏行、不灌爆上下文。
- **句柄内精确定位**：`ctx_recall({ id: "obj:<hash>", grep: "MAX_BACKOFF_MS", before: 2, after: 4 })` 在单个句柄内定位，命中行带归档行号与上下文；匹配为**字面子串、大小写不敏感**（不接收正则，避免病态模式阻塞宿主线程），输出同样受 16 KB 约束。
- **会话内代码感知全文检索**：`ctx_recall({ query: "MAX_BACKOFF_MS" })` 基于 SQLite FTS5，自动拆分驼峰与下划线（如 `BACKOFF` 可搜中 `MAX_BACKOFF_MS`，`Messages` 可搜中 `deriveMessages`）。
- **列出本会话句柄**：`ctx_recall({ list: true, limit: 20 })` 按时间倒序列出本会话归档过的句柄（工具名 / 字节 / 行数 / 时间 / 首行预览），句柄在上下文压缩中丢失后用它找回；严格按 `session_objects` 归属过滤，不会看到其他会话的归档。
- **实时状态诊断**：`ctx_recall({ status: true })` 输出当前四区 token/节点分布、折页与外置计数、生效中的热配置值、侧链可用性与降级原因。

> **行号语义**：`ctx_recall` 返回的是归档原文，**不加任何行号前缀**；分页说明里的行号是**归档内的位置**，不是原始文件的行号。`read` 的结果保留文件自身的 `N: ` 编号，因此卡片头部的行数与归档行数可能相差外壳行（`<path>` / `<type>` / `<content>`）。

### 6.1 手动折页（`ctx_fold`）

自动触发是阈值，阈值不能回答“现在为什么没折”。插件另注册 `ctx_fold`，用**同一条** prepare → 归档 → 摘要 → 提交路径跑一次折页：

| 调用 | 行为 |
|---|---|
| `ctx_fold({ dryRun: true })` | 只报告计划与门控结论，不调用模型、不写 surface |
| `ctx_fold({})` | 立即生成 AI 简报，**排队到本轮结束**时落地（轮内绝不写 surface） |
| `ctx_fold({ force: true })` | 跳过经济门控；区间仍必须可归档、不切开原子组 |
| `ctx_fold({ summarise: false })` | 不做摘要，只写确定性目录 |

返回内容包含：区间、节点数、模式、上下文变化与百分比、摘要成本、以及被拒绝时**具体卡在哪一条**（附差额）。调试、演示、复现问题都用它。

### 6.2 折页回执

折页改写的是对话中段，谁也不会盯着那里看。checkpoint 本身也帮不上忙：DSH 的 surface 层刻意让「替换副本」只对模型可见（*a landed replacement would erase conversation the user already saw*），所以它在人类转录里根本不存在。

回执因此走**命令通道**，和 `/backup` 同一种行：

```
/ctx-fold  折页 #22: 39 条消息, 上下文 146k → 129k (-12%), AI 摘要；原文 ctx_recall({ id: "blk_..." })
```

实现是 `command/run` + `command/done` 一对日志事件，客户端按 `commandId` 配对渲染。三个好处：可见；**零上下文成本**（log-only，不进模型视图）；不会伪装成用户说过的话（`user/message` 回执会被渲染成「上下文注入」面板）。

### 7. 卡片可读性：结构大纲、结构识别与误报抑制

卡片不只是"头 8 行 + 尾 6 行"，它还要能告诉模型**正文在哪里**：

- **结构大纲**：仅当归档 **≥ 60 行且被省略 ≥ 20 行**时生成，最多 6 条，附各自行区间（如 `## 问题修复 71-150`）。Markdown 扫 `#`/`##`/`###` 并追踪围栏代码块（代码里的 `# 注释` 不会被误认作标题）；多行格式化 JSON 提取顶层键区间，单行 JSON 由 `shape:` 行描述即可。`read` 输出的 `N: ` 行号前缀不会影响识别。文档开头覆盖全文的顶级标题视为文档名，不占用名额。
- **诚实的省略标注**：`… 345 lines omitted (showing 14/359, 4%) …`，明确"省略的是中段"，不假装展示过。
- **结构识别**：JSON、unified diff、Markup、文件清单（`glob` / `ls` / `find`）不扫描错误关键词——`dsh-error/` 是包名，不是失败。
- **误报标注**：命中块写明判定依据——有退出码时按退出码说（`command exited 7 — check these lines`），没有退出码时中性说明（`no exit code reported`），工具报错时才是 `tool reported an error`。命令成功却在 stderr 打印 `Access is denied` 时不会被读成失败，真实失败也不会被劝成"大概是噪音"。
- **指令类豁免**：`skill` 从不归档——它是模型必须逐条照做的指令，藏掉中间几行等于给半套规则。`read` 在小于 `objectify.exemptReadMaxBytes`（默认 **16 KB**，与 `ctx_recall` 单页上限 `MAX_PAGE_CHARS` 对齐）时不归档：这个尺寸下召回一次就能拿回全文，外置只会多一张卡片和一次往返。大文件仍归档，但卡片保留文件自身的 `N: ` 行号，不会叠加第二层编号。

---

## 为什么值得信任

| 安全属性 | 实现方式 |
| --- | --- |
| **无损可逆** | 所有外置输出与被折页原文按 SHA-256 原子落盘（`tmp + rename`）至内容寻址侧车文件，不依赖 SQLite 存放正文；任何 `obj:` / `blk_` 句柄均可逐字节还原。 |
| **不破坏宿主日志** | 绝不改写历史事件、绝不发送自定义事件类型；开启折页后仅通过 DSH 标准 `user/message` + `surfaceOp: replace` 追加替换节点，完整通过宿主严格重放校验。 |
| **写日志单开关控制** | `fold.apply` 是唯一允许向会话日志写入替换节点的开关，默认 `false`；关闭时归档、外置、去重、检索仍可独立运行。 |
| **全链路 Fail-Open** | 入口防线、会话监听、折页执行、溢出兜底全部包裹在 `try/catch` 内，任何内部异常均原样放行原始结果；宿主 `inject` 为空，绝不阻塞会话启动。 |
| **会话检索隔离** | 内容寻址字节全局去重（保证 `subagent_fork` 子会话凭精确 16 位句柄可读父会话归档），但 FTS5 全文搜索与读账本严格按 `session_id` 隔离，句柄前缀强制 12–64 位十六进制校验。 |
| **零原生编译依赖** | 直接使用 Node.js 内置 `node:sqlite` + FTS5，跨平台开箱即用。 |

---

## 安装与启用

### 环境要求

- Node.js `>= 22`（需支持内置 `node:sqlite` 与 FTS5）
- DeepSeek Harness `0.2.2` 及以上版本

| DSH 版本 | 状态 | 说明 |
| --- | --- | --- |
| `0.2.2` – `0.2.x` | 已验证 | 开发与验收所用的版本线 |
| `0.3.0-rc.1` | 已验证（折页写入另有说明） | 插件加载、工具注册、卡片外置、配置热生效、`ctx_recall` 各模式均已在真机通过；`SurfaceOp`（`'append'` 与 `{ op: 'replace', startSeq, endSeq }`）与 `0.2.2` 逐字一致，见 `dsh-session/src/types.ts`。折页写入路径尚无该版本下的真机折页样本，首次折页后请核对 `ctx_recall({ status: true })` 的 `folds applied` 与会话是否正常继续 |
| `0.3.x` 其它版本 | 未验证 | 上游明示会有破坏性变更。本插件依赖事件钩子的执行顺序与 `surfaceOp: replace` 的语义，升级后请先 `npm test` 再启用折页 |

### 1. 一条命令安装（推荐）

DSH 的插件安装框接受包名。打开 **插件 → 添加插件**，输入：

```text
dsh-ctx-vm
```

命令行等价写法（`<profile>` 换成你的 profile 名，常见是 `desktop` 或 `web`）：

```sh
dsh plugin --profile <profile> add dsh-ctx-vm
```

### 2. 本地安装（开发用）

```sh
npm install   # prepare 会自动构建 lib/
npm test      # 可选：167 条测试
```

然后任选一种方式：

- **方式 A（本地目录）**：打开 DSH → **插件（Plugins） → 添加插件（Add plugin）**，选择或粘贴本仓库根目录的**绝对路径**。
  > 目录里必须有 `lib/`——上面的 `npm install` 已经通过 `prepare` 构建好了；直接加一个没构建的目录会加载失败。
- **方式 B（放入 profile）**：将构建后的包放入目标 profile 的 `node_modules/dsh-ctx-vm`，通过本包的 `cordis.patch.yml` 向宿主平面插入一行配置：

```yaml
- insert:
    - id: ctx-vm
      name: 'dsh-ctx-vm'
      config:
        enabled: true
        fold:
          apply: false
        cadoc:
          minBatchTokens: 20000
```

安装后在插件列表中确认这一行的状态为 `applied`，再进入任意新会话即可。

### 3. 开启自动折页（重要）

本插件默认以 **`fold.apply: false`** 启动。原因是 DSH 标准预设自带宿主 compactor，**两个写入者同时改写同一会话 surface 会产生竞争**。

开启完整折页功能的步骤，**顺序不要反**（先关压缩再开折页，否则会有一小段双写窗口）：

1. 在当前 DSH profile 的补丁配置中**禁用宿主内置 compactor**（避免双写竞争）：

   ```yaml
   - id: compaction-basic
     disabled: true
   ```

   如果 profile 用的是带压缩器的预设（`preset-standard` / `preset-ptc` 之类），压缩器嵌在预设内部，要按预设那一层的条目单独禁用——用 `ctx_recall({ status: true })` 看不出这一层，得看 profile 的 `cordis.patch.yml` 里实际挂载了哪些条目。

2. 打开 DSH → **插件 → `dsh-ctx-vm`**，在页面内的配置表单中勾选 **`fold.apply`（启用折页）** 并点击保存——保存后立即热生效，无需重启。

**怎么确认折页真的在跑**：开一个长会话，看 `ctx_recall({ status: true })` 里的 `folds applied` 是否会增长。它只增长 `declined` 不增长 `applied`，通常意味着门控在算账但判定不划算（见 `fold declined` 那行里的 `net`），而不是配置没生效。

### 4. 安装后你会看到什么

装好之后新建一个会话，不改任何配置，就能观察到这几件事：

| 现象 | 在哪看到 | 发生了什么 |
| --- | --- | --- |
| 系统提示多一段静态说明 | 会话的系统提示 | Zone 0 注入 `ctx-vm:protocol`，告诉模型「被折页的内容可以检索回来」 |
| 大的工具输出变成一张卡片 | 某条 `tool/result` | 超过 `minBytes` 的输出被归档到磁盘，原位置换成含首尾行、错误帧与 `obj:<哈希>` 句柄的卡片 |
| 「不变」的一行提示 | 第二次 `read` 同一个文件 | 文件没改过就不再重复打印全文，只回一行 `unchanged`（已外置的文件会直接给出归档句柄） |
| 能全文搜索历史 | 让模型调 `ctx_recall({ query: "..." })` | 归档内容进了本地 FTS5 索引，驼峰与下划线会被拆开检索 |
| 插件页多了一个配置表单 | 插件 → `dsh-ctx-vm` | 16 个热生效字段，改完保存立即生效 |
| **不会发生的事** | —— | 默认 `fold.apply: false`：不改写任何会话日志，宿主行为与不装时完全一致 |

前四件事只做两件事——**省上下文**和**不丢原文**——并不改变模型的工作方式。真正压缩上下文（折页）要你完成上面第 3 步、手动打开之后才会发生。

---

## 配置说明

### 插件内配置页（热生效项）

在 DSH 中打开 **插件 → `dsh-ctx-vm`**，页面在描述与行列表之间直接渲染配置表单（由 `client.js` 注册至 `plugins.bundle.config`，写入设置命名空间 `ctx-vm` 并持久化到当前 profile 的补丁文件）。

下表列出全部 **16 个 `.volatile()` 热生效字段**，保存后立即对运行中的会话生效，无需重启：

| 分组 | 配置键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `fold` | `fold.apply` | `boolean` | `false` | 启用自动折页与窗口溢出兜底（唯一会写会话日志的开关） |
| `fold` | `fold.consolidateTokens` | `number` | `24000` | Zone 1 账本超过此 token 后，下次折页顺带巩固旧 checkpoint |
| `zone` | `zone.tailTurns` | `number` | `2` | 尾区（Zone 3）最少保护的最近轮数 |
| `zone` | `zone.retainTokens` | `number` | `32000` | 尾区保底 token 下限（与 `tailTurns` 取并集，按红线自动封顶） |
| `cadoc` | `cadoc.minBatchTokens` | `number` | `20000` | 经济折页最小单次节省批量，防止小额高频折页 |
| `cadoc` | `cadoc.absoluteRotCap` | `number` | `250000` | 抗上下文腐烂绝对上限（token），只管折得动的会话内容；工具 schema 与系统提示等静态基座不计入 |
| `cadoc` | `cadoc.contextWindowRatio` | `number` | `0.45` | 抗腐烂红线占模型窗口比例（范围 `0.05–1`，与绝对上限取较小值） |
| `cadoc` | `cadoc.residualTurns` | `number` | `12` | 预期剩余轮数，决定缓存节省收益的摊销周期 |
| `cadoc` | `cadoc.cachePriceRatio` | `number` | `0.02` | 缓存读 / 全价输入比 `α`（DeepSeek 约 `0.02`，OpenAI/Anthropic 约 `0.10`） |
| `objectify` | `objectify.enabled` | `boolean` | `true` | 是否在诞生点将大工具输出外置为对象卡片 |
| `objectify` | `objectify.minBytes` | `number` | `4096` | 触发外置的最小字节数 |
| `objectify` | `objectify.exemptReadMaxBytes` | `number` | `8192` | 首次 `read` 保持原文内联的字节上限 |
| `store` | `store.maxBytes` | `number` | `1073741824` | 本地归档容量上限（1 GB）。`0` 关闭回收 |
| `store` | `store.highWatermark` | `number` | `0.9` | 用量越过上限的这个比例才开始清理 |
| `store` | `store.lowWatermark` | `number` | `0.8` | 清理把用量压回到的这个比例（900MB → 800MB，按最老优先） |
| `dedupe` | `dedupe.enabled` | `boolean` | `true` | 是否拦截未修改文件的重复读取 |
| `logging` | `logging` | `enum` | `error` | 日志级别：`silent` \| `error` \| `info` \| `debug` |

> 在表单中清空数字框并保存，会发送 `unset` 操作将其恢复为 schema 默认值。

### 普通配置项（修改后需重启 DSH）

以下字段未标 `.volatile()`，可在 profile 配置中覆盖，变更后需重启生效：

| 配置键 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 插件总开关；设为 `false` 时不挂载任何钩子 |
| `dbDir` | `""` | 归档目录覆盖路径；为空时默认使用 `<DSH_HOME>/dsh-ctx-vm` |
| `zone.protocolNote` | `true` | 是否向系统提示（Zone 0）注入 `ctx-vm:protocol` 静态协议说明 |
| `cadoc.enabled` | `true` | 是否启用 CADOC 缓存经济学门控；设为 `false` 时跳过经济拒绝（仍保留结构安全校验） |
| `cadoc.cacheWriteRatio` | `1` | 缓存写 / 全价输入价格比（如 DeepSeek 为 `1`，Anthropic 5m 缓存可设 `1.25`） |
| `dedupe.activeWindowEvents` | `600` | 重复读判定仍在活跃上下文内的最大事件距离 |
| `fold.maxIndexTokens` | `1200` | 超过此 token 数时从 `index` 模式切换为 `aggregate` 模式 |
| `fold.minMessages` | `3` | 常规折页最少覆盖的节点数（溢出应急兜底自动放宽至 `1`） |
| `objectify.headLines` / `tailLines` / `errorFrames` | `8` / `6` / `3` | 对象卡片内联展示的头部行数、尾部行数与错误帧上限 |
| `mcpGateway.enabled` | `false` | 预留配置项，当前版本尚未接线 |

---

## 观测、测试与文档

### 运行期排障

- 在会话中调用 `ctx_recall({ status: true })` 可即时查看当前四区体积、折页次数、侧链降级原因与热配置快照。
- 启动信息与门控拒绝原因会写入归档目录下的 `diag.log`（超过 2 MB 自动轮转为 `diag.log.1`）；将 `logging` 切至 `debug` 后还会记录系统提示装配与设置命名空间诊断。

### 测试套件

```sh
npm test
```

当前包含 **186 条自动化测试**，覆盖前缀字节稳定性、CAS 侧车原子落盘与旧库迁移、T1→T2 递归血缘展开、`subagent_fork` 句柄跨会话解析与 FTS5 会话隔离、多行/单行 16 KB 分页边界、中英文一致 token 估算、重复读外置句柄提示、CADOC 门控与抗腐烂红线、真实 `Session.create()` 折页与严格重放、侧链流超时回退、溢出梯级兜底、卡片大纲（含围栏与 `N: ` 行号前缀两种路径）、结构化输出免扫描、句柄列表的会话隔离与句柄内 `grep` 定位，以及折页巩固时 standing state 的透传与从工具调用参数提取子代理名。

### 延伸文档

- [docs/USAGE.md](docs/USAGE.md)：完整使用手册、`ctx_recall` 用法与故障排查
- [docs/05-M3-FOLD.md](docs/05-M3-FOLD.md)：折页架构、CADOC 模型、侧链摘要与诊断机制
- [docs/00-ENVIRONMENT.md](docs/00-ENVIRONMENT.md)：阶段 0 环境核验
- [docs/04-M2-ACCEPTANCE.md](docs/04-M2-ACCEPTANCE.md)：M2 验收记录

---

## 卸载与升级

插件分成两个位置，卸载只影响前者：

| 位置 | 内容 | 卸载时 |
| --- | --- | --- |
| `<profile>/node_modules/dsh-ctx-vm` | 插件代码（本地安装时是一根目录联接） | 移除 |
| `<DSH_HOME>/dsh-ctx-vm/` | 归档、索引、`diag.log` | **保留** |

- **卸载不会删归档。** 历史消息原文、`obj:` / `blk_` 句柄、全文索引都在数据目录里，重装后继续可读。会真正销毁卡片的只有手动删除 `<DSH_HOME>/dsh-ctx-vm/`。
- **折叠不依赖插件常驻。** 插件自身不修改宿主的 surface，唯一的写操作是往会话日志追加一条带替换指令的 `user/message`。这条事件一旦落盘就是日志的一部分，此后由宿主在装配 prompt 时应用。卸载后已折叠的会话维持折叠形态，被折叠的历史消息仍然完整保存在日志里。
- **升级不需要先卸载。** 直接安装新版本并重启即可，归档、索引与配置都不受影响。
- **归档是明文。** `objects/` 下保存的是消息与工具输出的原文，任何能读 `<DSH_HOME>` 的本机进程都能读到。对敏感会话请自行评估。
- **搜索按会话隔离。** 全文索引带 `session_id` 过滤，`ctx_recall({ query })` 搜不到其他会话的内容。

如果你在某个宿主版本上观察到的卸载行为与上面不符（例如已折叠的会话在卸载后展开），请提 issue：那说明该版本未应用替换事件，是需要修复的问题。

## 已知限制

- **桌面版无终端输出**：DSH 桌面版不提供标准输出终端，`console` 日志不会自动落盘；运行期排查请以归档目录下的 `diag.log` 及 `ctx_recall({ status: true })` 为准。
- **Token 计数为确定性估算**：两次模型响应之间使用基于字符类别的确定性估算（ASCII 约 4 字符/token，非 ASCII 约 1 字符/token），实际计费与窗口用量以供应商返回的 `usage` 为锚点，存在一定偏差。
- **宿主 Compactor 需手动关闭**：当前版本不自动接管或停用宿主预设中的内置 compactor；开启 `fold.apply: true` 前需在 profile 中手动禁用宿主 compactor，避免双写冲突。
- **侧链摘要依赖宿主 LLM 服务**：若当前 profile 未提供 `llm` 服务、缺少 `provider`/`model` 上下文，或侧链成本超出经济预算，将自动回退为确定性逐轮目录。
- **预留项未接线**：`mcpGateway.enabled` 为后续规划预留字段，当前无实现。

---

## License

[Apache 2.0](LICENSE)
