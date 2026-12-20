# 文档导航

## 当前开发入口

| 阅读顺序 | 文档 | 用途 |
| --- | --- | --- |
| 1 | [开发交接](handoff.md) | 当前实施基线、在手任务映射、接手与交接要求 |
| 2 | [产品设计](product-design.md) | 业务行为、A0/C1/C2/C3 分期；§11.4 定义 UI-01–UI-05 的前后端任务、数据依赖和共同验收 |
| 3 | [UI/UX 设计规格](ui-redesign.md) | 页面结构、视觉、协作链、泳道、卡片流转、动效与异常交互 |
| 4 | [系统需求](system-requirements.md) · [AC 台账](ac-orch-progress.md) | 系统需求、59 条验收定义、已验证范围及剩余条件 |
| 5 | [编排详细设计](orchestration-detailed-design.md) · [A0 存储分片](plans/a0/storage-slice.md) | 接口、存储、后端适配及实际实现边界 |
| 6 | [方法协议与执行格式设计](plans/methodology-implementation.md) | UXD/DDD/SDD/TDD 方法协议、SPEC 格式与实施切片（S0–S5） |

业务行为与分期按产品设计，视觉和交互按 UI 规格。当前能力核对源码、实际契约与 AC 证据，设计和原型的演示范围在各自文档说明。

## 方法包入口

- 协议与实施切片：`docs/plans/methodology-implementation.md`（[方法协议与执行格式设计](plans/methodology-implementation.md)）。
- 仓库自身方法配置：`sa-method.json`；规范文档见 `docs/standards/`（方法、架构、测试、文档）；证据目录见 `docs/evidence/`。
- 正式 SPEC 登记表：`docs/specs/registry.json`；首个 spec-v1 SPEC：[设置生效预览](specs/ui/settings-impact.md)。
- 本地与 CI 同源方法检查：`node scripts/check-method.mjs`（已纳入 `scripts/gates.mjs` 与 CI）。

## 原型与前端实施

- [C1 交互原型](prototypes/c1-review/index.html)及[原型说明](prototypes/c1-review/README.md)覆盖协作流转、阻塞、候选审阅和 AC 回执。
- [goal-cockpit.html](prototypes/goal-cockpit.html)是用户指定的视觉与动态参考，[原型索引](prototypes/README.md)列出示例状态和既有对齐检查。
- [UI 改动流程](ui-workflow.md)说明技能、宿主约束、构建与视觉验证。

## 当前使用与兼容参考

- [快速开始](quickstart.md) · [页面说明](pages.md)覆盖现有功能、配置、停止恢复和证据读取。
- [目标兼容契约](reference/goal-contract.md)保留现有目标动作、状态与需要你原因码。
- [固定工作流行为与验收编号](reference/workflow-contract.md)保留 FR-SDLC 和 AC-SDLC 编号与行为，实际模板和执行以当前代码核对。
- [统一决定请求身份与守卫](unified-decision-request.md)说明跨入口请求身份、串行幂等回执、拒绝归档与客户端重试语义。
- [约定负载与组合验证](load-replay.md)说明 `load-replay.mjs` 压测/组合套件入口、指标口径与最近本机结果。
- [Bot 派单兼容说明](reference/worker-bots.md) · [评估与接单](reference/intake-and-eval.md)说明现有入口；新实例、协同与渠道能力按产品设计落实。
- [自开发流程](self-development.md) · [交付与发布](delivery.md)说明开发入口、分支、闸门和发布。

## 验收与发布记录

- [C1 首交验收](c1-acceptance-2026-12-11.md)记录实际组合、样本和冻结预算边界。
- [候选审阅规格](specs/use-cases/c1-candidate-review.md)与[受控缺陷规格](specs/use-cases/t06-controlled-defect.md)保留对应回归的用例定义。
- [CHANGELOG](../CHANGELOG.md)及 [changelog/](changelog/)保存已发布历史；历史版本中的文件名与实现状态按当时版本理解。
