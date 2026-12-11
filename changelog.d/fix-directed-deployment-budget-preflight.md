---
type: fix
title: 部署身份未知的定向派单在预算记账前拒绝
---
背景：部署批次预检原先在 planIntention 之后，虽未启动模型，仍可能为未建出的工单占用 tickets 预算。

修改点：把定向复验的部署身份预检提前到计划与预算预留之前；未知批次不新增工单计数、worker 计数、预留或派发意图，保留等待核对原因。

验证：定向断言核对拒绝前后的 tickets、agentRuns、reservations、intentions 完全一致；gates 14/14、Host 1198/1198、发布工具 12/12 通过，渲染夹具 1 项 UAT 跳过。本项未调用真实模型。
