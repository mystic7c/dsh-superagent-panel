# 目标推进接入协同：自动创建协同与协调者

## 背景

当前版本目标推进只走工作流节点与旧 Bot 派单：`openGoal`/`goalTick` 不创建协同或协调者实例；内置岗位只有协调、调查、审阅三类缺少实施岗；协同自动策略默认全关，目标 autonomy 不映射到协同策略；目标投影不展示协同状态。本规格要求先按当前代码查证卡点，再实现目标开启对协同、协调者与岗位实例的自动接入，并保持旧目标与无协同配置的兼容。

## UC-COLLAB-GOAL-ATTACH 目标开启自动接入协同与协调者

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-COLLAB-GOAL-ATTACH-01 | 目标开启自动创建协同与协调者 | 开启带工作流或自主推进的目标；目标已有活跃协同；重复开启或恢复目标 | 在目标生命周期（openGoal 或目标 tick）为目标自动创建或复用协同，创建并激活内置协调岗实例绑定 goalId 与 collaborationId；按目标 autonomy 与仓库配置映射协同策略（autoStart、autoRun、autoAdopt initial/ordinary、autoDispatch、autoWake、autoAcceptConclusion，取更严格交集不静默放宽）；协调岗/模型不可用时预检阻断或明确等待并给诊断 | 新目标开启后存在 active 协同与绑定正确的协调者实例；同一目标重复开启或恢复不产生第二协同（幂等）；策略映射与更严格交集有测试；预检有阻断项诊断；旧目标与未启用该功能的仓库行为兼容 | 契约 |
| AC-COLLAB-GOAL-ATTACH-02 | 内置实施岗与节点角色映射 | 目标包含实现类节点（implement）以及调查、设计、复核节点 | 为岗位库补齐内置实施岗（workType development，含职责、规范、提示词、交付、数据范围与默认后端），并提供 taskRole 与 lifecycleStage 到岗位 workType/roleId 的稳定映射：draft-requirements、design-solution、investigate 对应调查岗，implement 对应实施岗，review-code 对应审阅岗；程序节点保持程序执行 | 内置岗位库含协调、调查、实施、审阅四类且版本固定；映射函数有单测覆盖未知角色回退与仓库显式覆盖；已有自定义岗位不被强制覆盖 | 单测 |
| AC-COLLAB-GOAL-ATTACH-03 | 目标投影与界面展示协同状态 | 打开目标工作区或确认卡查看协同、协调者、成员实例与策略 | goal 投影与 engine 目标视图增加 collaboration 摘要（协同 id 与状态、协调者实例与状态、policy、任务与实例计数、最近事件与结论）；目标工作区展示协同入口与协调者/成员摘要；补中英词条；无协同或无该字段的旧 Host 回退不崩 | 目标投影返回稳定 collaboration 字段，旧数据回退正常；界面可见协同与协调者状态并能跳转协同视图；中英词条齐全；API 与 render-check 断言通过 | 单测 |
| AC-COLLAB-GOAL-ATTACH-04 | 回归与文档 | 完成上述改动后 | 补 changelog.d 碎片说明背景、修改点与验证数字；重建 client/index.js；运行完整检查 | 既有 goals/engine/coordination 测试通过；新增测试通过；`node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs`、`node scripts/gates.mjs` 通过；不升版本、不改 CHANGELOG | 单测 |
