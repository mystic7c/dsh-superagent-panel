# 测试规范

测试层级、场景与证据规则以 `docs/plans/methodology-implementation.md` §6/§7/§11 为准；本文件给出本仓库执行口径。

## 测试与场景

- 行为变化必须补或改断言：Host 侧放 `lib/live/*.test.js`，渲染回归放 `scripts/render-check.mjs`；不靠只改实现通过验收。
- spec-v1 场景 ID 必须能在 `sa-method.json` 的 `scenarios.testGlobs` 扫描文件中找到引用，或由声明 `acIds` 的闸门 `acResults` 提供；
  未覆盖与未知场景 ID 都使 `builtin:trace` 失败。
- `testGlobs` 只收录引用已登记场景 ID 的测试文件；既有测试与渲染夹具里的历史 AC token 不纳入扫描，避免误报。
- 新行为按 Red → Green 推进：先写会失败的最小断言，再改到通过；纯重构可标注等价证据。

## 证据类型

| 证据类型 | 含义 | 验证方式 |
| --- | --- | --- |
| 单测 | 自动化单元/集成断言覆盖 | `node --test` 或渲染检查 |
| 契约 | 配置、接口或协议级断言 | 契约测试或 schema/结构断言 |
| UAT | 真实环境或实例验证 | 需记录环境与部署绑定 |
| 人工 | 只能由人核对的界面/文案/流程 | 人工确认，程序不可代替 |

## 默认命令

- 全量 Host 测试：`node --test lib/live/*.test.js`
- 发布工具测试：`node --test scripts/release.test.mjs`
- 渲染回归：`node scripts/render-check.mjs`
- 方法检查：`node scripts/check-method.mjs`
- 本地与 CI 同源全量闸门：`node scripts/gates.mjs`
