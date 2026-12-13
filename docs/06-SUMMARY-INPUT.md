# 摘要输入与五栏结构（0.0.6）

## 0. 事故：折页让模型忘了怎么发版

本仓库的发布方式是「打 `v*` 标签 → GitHub Actions → Trusted Publishing (OIDC)」，不用 token、不用验证码。这句话在会话里说过一次，出现在一条长助手消息的**中段**。

一次折页之后，checkpoint 里它消失了，留下的残片是同一轮另一条消息的尾部：

```
t78: … last: "…npm 已确认登录（carious，registry 是官方源）：```sh npm publish``` `prepublishOnly`…"
```

主模型照着残片执行了**本地 `npm publish`**，撞上两步验证（`EOTP`）失败。用户指出：在未压缩的原生上下文里，这件事是必然可得的。

**所以这不是"模型没记住"，是插件主动删掉了它，又留下了一个看起来像结论的碎片。**

## 1. 根因在管道，不在触发条件

修复前，侧链 LLM 拿到的输入是：

```ts
// src/seams/fold-runner.ts（旧）
const digest = renderFoldAggregate(prepared.draft.entries, ...).slice(0, 32_000)
```

而 `renderFoldAggregate` 的每条消息已经被砍成：

```ts
// src/core/fold.ts:399
const excerpt = role === 'user' ? clip(text, 80) : role === 'assistant' ? clip(text.slice(-400), 120) : ''
```

也就是说 **LLM 从没见过原文**。即使把触发条件放开到 100%（旧逻辑是"成本达标才摘要"，实测 17 次折页只做了 2 次），喂进去的仍然是残缺品——垃圾进，垃圾出。

这一条是 AGY 复审时先指出的，比"什么时候摘要"更致命。

## 2. 修复后的输入

`buildSummaryTranscript(source, draft, 32_000)`：

| 角色 | 规则 |
|---|---|
| `user` | 全文；超 800 字符取首 500 + 尾 200，中段标 `…(elided N chars)…` |
| `assistant` | 全文；超 2 000 字符取首 600 + 尾 400，**中段只保留代码块、命令行，以及提到 workflow / 配置路径 / publish·deploy·release / 禁止字样的句子** |
| `tool/result` | 一行存根：内容首 160 字符 + 字节数；错误类保留 300 字符，错误码不丢 |

预算超限时**从最旧的块开始省略，最新 6 块永不省略**。

## 3. 输出：五栏，按丢失代价排序

```
## Standing State          常驻实体（子代理、后台任务、环境/账号覆盖）
## Procedures & Commands   可直接执行的命令原文 + 触发条件（含禁令）
## Decisions & Constraints 已定方案 + 被否决的做法及原因
## Open Work & Errors      未完成项、未解决报错（保留错误码）
## Files & Symbols         路径、符号、配置键
```

超预算时按**相反顺序整栏丢弃**，最后死保 `Procedures & Commands` 与 `Standing State`，且只按行截断，不切半行命令。

提示词明确要求：标识符逐字复制、禁止编造、**禁令与允许同等重要**。

## 4. 巩固：合并不重算

Zone 1 巩固吸收旧 checkpoint 时，`mergeSummarySections()` 按栏确定性归并：

| 栏目 | 去重键 |
|---|---|
| `Procedures & Commands` | 命令原文（去反引号、折叠空白、小写） |
| `Files & Symbols` | 归一化路径（`\` → `/`，去 `./`） |
| `Standing State` | 冒号/等号前的实体名 |
| 其余 | 归一化文本前 64 字符 |

零 LLM 调用。旧的六栏摘要（`Constraints & Rejections` / `Errors & Fixes` / `Open Work`）会被映射到新五栏，保证历史 checkpoint 仍可合并。

## 5. 失败必须显式

侧链不可用、超时、空返回时，checkpoint 顶部写：

```
[ctx-vm] summary: unavailable (<原因>); deterministic directory only — verify procedures and decisions with ctx_recall({ id: "blk_xxx" }) before acting
```

沉默地交出一份残缺视图，正是这次事故的成因。

## 6. 验证

**离线（195/195 通过）**

- `test/summary.test.js`：中段代码块与命令存活、工具输出压缩、预算只省略最旧块、裁剪死保前两栏、三次巩固后 canon 仍在、旧六栏标题映射。
- `test/fold-runner.test.js`：含正文的折页必定调用侧链且**模型收到的文本里出现 `publish.yml` 与 `EOTP`**；失败时 checkpoint 明写 `summary: unavailable`；纯工具输出的折页不花钱。

**真机（`scripts/demo-summary-input.mjs`，对 session-20ec778e 的同一个折页区间）**

| 输入 | 长度 | 关键事实 |
|---|---|---|
| 旧：确定性目录 | 2 613 字符 | 3/5（缺 `OIDC`、缺 `EOTP`） |
| 新：真实转录 | 20 153 字符 | **5/5** |

## 7. 成本

输入 ≤ 32k 字符（约 8–10k token），输出要求 400–700 token，API 侧留 8 000 的失控阀门；单次约 $0.002–$0.005。摘要不再按折页收益定价——一次事故的成本远高于 20 次摘要。
