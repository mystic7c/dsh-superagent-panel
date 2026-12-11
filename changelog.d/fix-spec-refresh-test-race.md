---
type: fix
title: 等待测试规格写入后再刷新
---

GitHub Node 22 CI 暴露规格消失测试未等待异步写入的竞态；补齐 await，使刷新在实际规格落盘之后执行。验证运行 goals.test.js，集成结果以 PR 当前 head 的 CI 为准。
