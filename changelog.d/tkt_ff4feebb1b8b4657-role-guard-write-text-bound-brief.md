---
type: fix
title: 收紧只读守卫的未分类文本与工作流绑定实例校验
---
背景：结构化 report 任务里的常见写请求因关键词未命中被 ACTION_HINT_RE 直接跳过分类，随后经 structuredTask 放行；工作流节点绑定的实例无法解析或冻结 effectiveBrief 损坏时退化为 legacy-unbound 放行，均绕过只读守卫。

修改点：lib/live/role-guard.js 不再按 ACTION_HINT_RE 跳过未命中文本，改为按分句检查每个片段必须是已分类的只读指令，否则标记 unclassified 进入 needs_review，并移除无分类依据的 structuredTask 放行条件；normalizeBrief 对空说明返回 null，绑定实例说明缺失时转需人工审阅。lib/live/workflow-run.js 对显式绑定但无法解析的 assignedInstanceId 构造 brief:null/bound:true 的依据，避免回落到其他岗位或无绑定放行；真正无岗位绑定的旧工作流仍保留 legacy-unbound。补充标题/正文/描述/提示双向断言及无实例、null/空 effectiveBrief 工作流用例；调整一处既有协同测试任务标题为明确只读指令。

验证：node --test lib/live/role-guard.test.js 20/20；node --test lib/live/*.test.js 2431/2431；node --check index.js、node scripts/build-client.mjs --check、node scripts/check-keys.mjs、npm run check:js、node scripts/render-check.mjs、node scripts/check-method.mjs 均通过。
