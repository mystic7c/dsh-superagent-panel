---
type: fix
title: 计划/候选换版后旧输入失效与迟到决定归档（UC-STALE-DECISION）
---
背景：计划修订被替代、契约 revision/target 变化或候选切换后，旧版批准/回应/验证输入/任务引用未统一失效并通知，迟到消息与决定也缺少 stale 归档，旧回应可能被误认为可授权新版本。

修改点：新增 `lib/live/stale-decision.js`（版本信封、共享版本守卫、失效事实键、追加型 `stale-decisions.json` 归档）；goals/workflow/coordination 写动作接入共享守卫，旧 revision/target 返回 409 并落拒绝记录、零业务副作用；换版在所属台账原子写入失效事实与 outbox，inbox 幂等派生「需要你」待办；迟到计划决定/消息/验证导入只归档不应用，同键重放幂等、不同内容拒绝；工作流区与协同详情投影失效摘要与只读迟到归档，客户端 409 保留草稿并清除旧版本可提交状态；补中英文 i18n 与 render-check 断言。

验证：Host 全量 `node --test lib/live/*.test.js`、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs` 均通过（见工单报告）。
