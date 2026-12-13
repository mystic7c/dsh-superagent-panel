# 文档导航

## 使用与配置

- [快速开始](quickstart.md)覆盖安装后的配置、状态文件和排障。
- [页面说明](pages.md)描述现有驾驶舱、流水、成员和设置。

## 产品需求与设计

- [系统需求 1.6](system-requirements.md)维护需求、AC 和验收基线。
- [产品设计 1.9](product-design.md)明确单 Agent 首交、后续协同及 ADE 试点门槛。
- [59 条 AC 进度与证据](ac-orch-progress.md)逐条记录实现状态、已验证范围与剩余条件。
- [编排详细设计 1.0](orchestration-detailed-design.md)是完整协同的技术基线，当前首交与试点范围见产品设计。
- [开发工作流需求](workflow/development-workflow-requirements.md)和[开发工作流设计](workflow/development-workflow-design.md)保留五阶段工作流的需求与方案评审基线。现有执行情况见快速开始和页面说明。
- [目标方向与契约](goals-direction.md)保留早期目标设计及测试依赖的原型和状态约定。

## 实现参考

- [A0-A 存储分片](plans/a0/storage-slice.md)记录独立内核基础、真实子进程锁验证及尚未接入的服务/迁移边界。

- [评估、接单与决策模型](reference/intake-and-eval.md)覆盖规则、重放和评估配置。
- [Worker 与 Bot](reference/worker-bots-direction.md)记录 v3 派单与后端实现基线，具体行为可沿源码核对。
- [通知](reference/notifications.md)记录投递、去重、摘要及相关设计边界。
- [面板改进契约](reference/panel-improvements-2026-11.md)记录路由、停止、证据和配置编辑的行为边界。

## 开发、原型与验收

- [开发交接](handoff.md)记录项目当前目标、已验证进展、下一步，以及 Agent 接手和移交的规则。
- [自开发流程](self-development.md)和[交付与发布](delivery.md)说明开发、分支、门禁与发布。
- [UI 改动流程](ui-workflow.md)和[目标面板原型](prototypes/README.md)提供界面基线与检查方法。协同线框放在 [plans/](plans/multi-agent-orchestration/)。
- [受控缺陷规格](specs/use-cases/t06-controlled-defect.md)用于开发工作流验收。

## 历史记录

- [已发布变更](../CHANGELOG.md)索引发布历史，旧版本保存在 [changelog/](changelog/)。
- [历史工作材料](archive/README.md)保留原始评审、迁移资料和截至特定版本的交接快照。
