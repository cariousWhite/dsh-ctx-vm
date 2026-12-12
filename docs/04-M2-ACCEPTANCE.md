# M2 真机验收记录

环境：DSH 0.2.2-rc.5 桌面版，插件以本地目录 bundle 安装（状态 `application: applied`）。
配置：`fold.apply=true`、`cadoc.minBatchTokens=8000`（临时值），其余取默认。

## 一、已验证

| 项 | 证据 |
| --- | --- |
| 插件加载与配置生效 | `diag.log` 中出现 `boot fold.apply=true ...` 行 |
| Zone 0 段落进入装配 | `diag.log` 中出现 `assemble sections=[...]`，列表中含本插件的段名 |
| 入口防线 | 同一会话中首个大的 `tool/result` 被替换为对象卡片，`objects_externalized` 递增 |
| 真实折页 | `folds_applied` 递增，T1 block 覆盖一段连续的 seq 区间 |
| 折页可逆 | 用 `ctx_recall({ id })` 能取回被折页消息的原文 |
| 重复读拦截 | 同一文件第二次 `read` 返回 unchanged 墓碑而非全文 |

## 二、验收中发现并修复的问题

1. **折页失败没有诊断**：失败分支只写 `debug` 级日志，日志里什么也看不到 → 提到 `info`。
2. **侧链摘要被预算压死**：`max_tokens` 过小，思考帧把预算吃光，返回空摘要 → 提到 2000。
3. **宿主 compactor 竞争**：与插件同时改写 surface → 关闭宿主 compactor，由插件独占。

## 三、结论

核心链路（存储 → 规划 → 门控 → 折页 → 读取）在真实会话中跑通；边界路径
（侧链、溢出兜底、Zone 1 巩固）另行触发验证。
