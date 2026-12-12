# 开发环境核验（阶段 0）

> 开发期的环境快照。已脱敏：不含主机名、用户名与本地绝对路径。

## 结论

环境满足开发要求：DSH 桌面版能加载本地 bundle，Node 内置 SQLite 可用，历史会话可读。

## 核验项

| 项目 | 结果 | 验证方式 |
| --- | --- | --- |
| 宿主 DSH 版本 | 0.2.2-rc.5 桌面版 | 关于面板 |
| Node 运行时 | 随宿主内置 | `process.versions.node` |
| SQLite | `node:sqlite` 的 `DatabaseSync` 可用 | 打开临时库并建表 |
| 会话日志 | 可读 | 列目录并解析一条事件 |
| 插件加载 | 本地 bundle 可装入，状态 `application: applied` | profile 的 `cordis.patch.yml` |
| profile 目录 | `~/.dsh/profiles/<profile>` | 配置文件落盘位置 |

## 已知限制

- 开发机为 Windows，路径分隔符与文件编码统一按 UTF-8 处理。
- 桌面版没有终端窗口，`console` 输出不落盘；运行期诊断写 `diag.log`。
- 插件热更新（`.volatile()` 字段）依赖宿主重载配置，不改代码。
