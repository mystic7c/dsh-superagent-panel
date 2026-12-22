---
type: fix
title: 支持删除已停止/排队目标并级联清理关联状态
---
背景：D-07 中，已停止/排队目标没有删除入口，`goal.cancel` 只从 goals.json 移除目标，遗留工单、工作流台账、协同与提醒长期占用队列。

修改点：新增 `goal.delete` 动作（仅 stopped/queued/blocked，进行中或 done 目标拒绝；要求 `confirm: true` 与 requestId 幂等，同键异内容冲突；存在 working/running/preparing 工单先 409 列出）；级联先清理本地 worktree/分支（失败中止删除并保留目标；保留远端分支与 PR），再原子把非终态工单置 `dismissed`（reason=goal-deleted，处理挂起等待 run）、关闭验收记录、归档工作流台账目录到 `workflow-archive/`、强制关闭协同并停止未完成任务、停止/退出目标范围岗位实例、解析收件箱项与 attention pins、清理待发通知与现场占用，最后移除目标并写入删除审计（goals.json `deletions`，同一 requestId 重放返回原结果）；`goal.cancel` 复用同一级联且已停止/排队目标投影提供 `goal.delete`。驾驶舱为 stopped/queued 目标增加「删除目标」入口与级联影响确认框，补齐中英文案并重建客户端产物。

验证：`npm run gates` 15/15 通过（283.1 秒），Host 全量回归 2635/2635；新增 `lib/live/goal-delete.test.js` 4 项回归（校验/拒绝、完整级联与幂等重放、goal.cancel 级联、worktree 清理失败中止），render-check 新增删除确认与 `goal.delete` 请求断言；未做真实浏览器/Desktop 点击验收。
