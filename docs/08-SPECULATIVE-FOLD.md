# 轮内投机摘要（0.0.6）

## 0. 要解决的问题

折页需要一份 AI 简报。写简报要调模型，5–10 秒。如果放在轮末做，用户会在这 5–10 秒里等一个"其实已经答完"的回合。

把这段时间挪进"模型正在跑工具"的窗口里，就能做到：**用户感知不到折页发生过**。

## 1. 时序

```
T0  一轮开始
T1  assistant/message 带 tool-call 落地
      └─ 粗筛：apply ✓ / 无 pending ✓ / 本轮未失败 ✓
T2  每 4 条 tool/result 探一次门控（prepare(quiet=true)）
      └─ 门控通过 → 钉死区间 startSeq..endSeq → 建转录 → 发摘要请求
                     状态 pending: running（不写 surface）
T3  本轮继续跑工具，区间之后的内容照常追加
T4  agent 回到 idle
      ├─ pending running  → 等待（与维护窗 signal 竞速；被收回则保留给下一轮）
      ├─ pending ready    → 用 foldCostTokens=0 复核经济性 → 提交
      └─ pending failed   → 走确定性目录，并在 checkpoint 标签上写明失败与重试入口
T5  下一轮请求带着新的 checkpoint
```

## 2. 为什么钉死的区间不会过期

1. 折页只覆盖 **Zone 2**，热区（最后 `tailTurns` 轮 + `retainTokens`）永不入内；
2. surface 是 append-only：追加不会改变已有节点的序号；
3. 提交时校验的是**区间切片逐项相等**，不是整条 surface 没动过。

第三条是本次唯一放宽的校验。依据在宿主源码里：

```ts
// dsh-session/src/surface.ts:573-583
if (plan?.kind === 'append')      state.nodes.push(plan.seq)          // 不递增 generation
else if (plan?.kind === 'replace'){ replaceGeneration++; contentGeneration++ }
else if (plan?.kind === 'project') state.contentGeneration++          // nodes 不变
```

所以追加不影响旧校验里的 generation，真正挡住投机提交的是 `nodes.length` 全等——现在改为"允许增长，拒绝改写/缩短"。

## 3. 状态机

```
running --finish--> ready --commit--> (移除)
   |                   |
   +----fail----------> failed --轮末以目录提交--> (移除，保留 retry 目标)
```

一个会话同时只有一个 pending。区间被别的 `replace` 改写时立即 `abort()` 并丢弃。

## 4. 失败与重试

| 位置 | 内容 |
|---|---|
| checkpoint 正文顶部 | `[ctx-vm] summary: unavailable (<原因>)`（给模型看） |
| checkpoint 展示标签 | `折页 #20: 327 条消息, 上下文 248k → 137k (-45%), 目录（摘要失败：max-tokens）`（**给用户看，零 token**） |
| 重试 | `ctx_recall({ retry: "summary" })` 排队，下一个空闲窗口执行 |

标签的四种形态：

| 形态 | 含义 |
|---|---|
| `…, AI 摘要` | 简报完整 |
| `…, AI 摘要（截断）` | 模型撞到输出上限，但已写出的部分保留（≥120 字符才收） |
| `…, 目录（摘要失败：<原因>）` | 完全没拿到简报，正文是可检索目录 |
| `…, 目录` | 本次折页不值得写简报（`folds_summary_too_expensive`） |

用户靠这一行区分「ctx-vm 折了」和「别的插件让上下文变小了」：**只要有折页，就一定有一行带编号和缩比的提示。**

重试**不在轮内改 surface**：它在空闲窗口重新写简报，然后让那条 checkpoint 节点自己替换自己（`replace(seq, seq)`，节点数不变）。

## 5. 成本记账

| 时机 | 计数 |
|---|---|
| 摘要返回 | `fold_sidecar_tokens_est += cost`、`fold_speculation_started` |
| 轮末提交 | `fold_speculation_committed` |
| 复核不过/提交被拒 | `fold_speculation_discarded`、`fold_speculation_wasted_tokens += cost` |
| 摘要失败 | `fold_speculation_failed`、`fold_sidecar_fail:<reason>` |

钱在答案到达时就花掉了，所以也在那时记账；等提交时再记会让被丢弃的投机从总账里消失。

## 6. 三个并发边界

1. **idle 时摘要在跑** → 必须 `await`，不能当成"没有 pending"再启一次折页（会付两份钱）
2. **维护窗 signal 只取消"等待与提交"**，不 abort 侧链请求——区间不可变，让它跑完留给下一轮
3. **失败抑制按轮重置**，否则整个会话会永久停止投机

## 7. 验证

- `test/speculative.test.js`
  - 轮内只调一次模型；轮末提交零调用；提交后 `fold_speculation_committed=1`、`fold_sidecar_tokens_est>0`
  - 门控拒绝时**一次模型都不调**
  - 摘要失败 → 目录提交、正文带 `summary: unavailable (timeout)`、标签带 `briefing failed` 与 `retry`
  - 重试队列：无目标时拒绝、有目标时排队并只排一次
- `test/fold.test.js`：追加后提交必须成功；区间被改写必须拒绝
