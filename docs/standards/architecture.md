# 架构规范

分层与依赖方向与 `docs/plans/methodology-implementation.md` §13.4 一致；本文件只列本仓库的结构约束。

## 分层

| 层 | 位置 | 职责 |
| --- | --- | --- |
| Host 入口 | `index.js` | 插件路由与动作分发；改动需重载插件 |
| 运行引擎 | `lib/live/` | 工单、目标、执行器、闸门、台账与面板投影 |
| 方法包 | `lib/method/` | 纯方法协议校验与 `builtin:spec/trace/architecture/docs` 检查器 |
| 共享工具 | `lib/util.js` | Host 与引擎共用纯函数 |
| 客户端源码 | `client/src/` | React/TS 面板；构建产物 `client/index.js` 必须重建并提交 |
| 脚本 | `scripts/` | 构建、文档/渲染/隔离验证与闸门 |

## 依赖方向

- `lib/method/` 只依赖 Node 内建模块与 `lib/live/specs.js`、`lib/live/gate-evidence.js` 等纯函数；不依赖 `index.js` 或 `client/`。
- `lib/live/` 可按需调用 `lib/method/`；反向导入 `index.js` 或客户端源码不允许。
- `client/src/` 只通过 Host API 与投影交互，不导入 `lib/live/` 或 `lib/method/` 的运行时代码。
- 相对导入必须留在仓库内；新增循环依赖视为架构违规。

## 基线

- 架构基线位于 `docs/standards/architecture-baseline.json`，schema 为 `{"version":1,"violations":[...]}`。
- 基线只允许既有违规继续存在；新增违规阻断，失效基线条目在检查结果中报告以便清理。
- 当前仓库未启用自定义架构规则，检查按既有实现确定性 skip；后续启用规则时先采集基线再纳入闸门。
