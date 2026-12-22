# ml-ebs 本地 Agent UAT

新建且范围含 UAT AC 的 ml-ebs `change` 目标固定到 `change@5`。旧目标保留原模板版本。目标描述中保留 mlwork 任务号；首个范围为 `UC-IMPORT-005 / AC-IMPORT-016`，不包含 `TASK-261125-00323`。

开目标时可在草稿中明确 `uatPermissions`；若启动节点因缺权限等待，也可通过目标动作 `workflow.uat-permissions` 补充，payload 为 `permissions` 加当前 `expectedRevision`、`expectedTarget`。只存账号引用，不存账号密码或令牌：

```json
{
  "enabled": true,
  "environment": "uat",
  "acIds": ["AC-IMPORT-016"],
  "accountRefs": ["business:ref", "audit:ref", "admin:ref", "unauthorized:ref"],
  "testDataRef": "专用测试数据引用",
  "allowedActions": ["cux-test-write"]
}
```

缺上述权限或测试数据时，启动节点等待人工补齐，不启动服务。Agent 只能用获准的测试账号和专用 CUX 数据；审批、对账和最终签收仍由人决定。不要在本字段中写入密钥。

启动节点只接受冻结提交及干净工作树，固定使用 `scripts/dev.sh`，后端 8080、前端 5173。端口已有监听时拒绝；Flyway 在脚本的后端启动链中执行。进程退出、端口不归本次进程组或结果未知时，保留启动身份并等待核对，禁止自动重放。UAT 岗逐 AC 输出脱敏操作、实际观察、证据引用和 passed/failed/not-run/blocked。任何缺项不自动通过。报告导入后安全停止本次进程并保存停止收据；旧服务不会被当作本次实例。

`validate-acs` 继续使用现有台账；MR/CI 到 `pr-ready` 后，`await-deploy` 按仓库 `acceptance` 核对部署提交与环境，随后才完成目标。真实试点仍须在能访问获准测试账号、CUX/EBS/CAS 测试数据的环境里执行；隔离测试或 CI 不能替代它。
