# 单条 AC 请求补证规格

## 背景

产品设计把「补证」列为人对复核/验收的独立主动决定，但当前面板只有人工通过/不通过/撤回判定（`ac.confirm`），没有
「请求补证」这一业务动作。本规格要求为目标工作流中的单条 AC 增加可审计的补证请求，并在目标工作区提供确认式入口。

## UC-UI-AC-EVIDENCE 单条 AC 请求补证

| 编号 | 标题 | 场景 | 动作 | 预期 | 证据类型 |
| --- | --- | --- | --- | --- | --- |
| AC-UI-AC-EVIDENCE-01 | Host 补证动作与不可变记录 | 活跃工作流目标处于可人工确认 AC 的阶段（含 validate-acs）或任意进行中阶段；payload 含 acId、note、expectedRevision、expectedTarget、requestId | 调用新增目标动作 `ac.request-evidence`，以及未知 AC、空/全空白 note、旧修订或旧被测版本、已完成目标、同 requestId 重放与同 requestId 不同内容 | 合法请求追加一条不可变的 `evidence-request` 记录（含 id、kind、at、actor 为当前人类操作者、acId、note、契约修订与被测版本），返回 receipt（含记录 id）与刷新后的 workflow；不修改既有 verification 判定、AC 结论、contract 或 outcome（不会让未通过变通过/失败）；同 requestId 同内容返回同一回执且不重复追加，同 requestId 不同内容明确拒绝（409）；未知 AC、空 note、过期修订/被测版本与已完成目标返回 4xx 且台账不变（含 requestId 分支同样不变更）；记录持久可经既有 records 查询读取 | 单测 |
| AC-UI-AC-EVIDENCE-02 | 投影与客户端确认式补证入口 | 目标投影包含 AC 与补证请求；客户端处于可人工确认 AC 的复核/验收界面，操作者点击请求补证、填写非空说明并确认；以及取消、空说明或服务端拒绝时 | 读取 `GET engine/goals` 投影；在目标工作区为单条 AC 提交补证请求 | 投影为每条 AC 暴露最近一次未失效的补证请求（至少含记录 id、note、at、actor），没有时为空/缺省，并兼容旧字段；客户端为可人工确认的每条 AC 提供「请求补证」入口与必填说明输入，确认时调用既有目标动作接口发送 ac.request-evidence（携带 acId、note、expectedRevision、expectedTarget、requestId），成功后显示回执并刷新投影使最新请求可见，失败显示服务端错误；空说明禁止提交，取消不发送请求；文案使用中英双语 key/codedText，未知 code 或旧 Host 缺字段时页面不报错不渲染坏 UI | 单测 |
| AC-UI-AC-EVIDENCE-03 | 回归、构建与文档 | 新增补证动作、投影字段与客户端交互后 | 运行 Host 目标动作/台账测试、render-check、check-keys、build-client --check 并补 changelog.d 碎片 | 新断言覆盖动作校验/幂等/无副作用、投影最新请求、客户端提交/回执/错误/空说明/取消路径；Host 全量测试、`node scripts/check-keys.mjs`、`node scripts/build-client.mjs --check`、`node scripts/render-check.mjs` 通过；`client/index.js` 构建产物同提交；changelog.d 碎片写明背景/修改点/验证数字 | 单测 |
