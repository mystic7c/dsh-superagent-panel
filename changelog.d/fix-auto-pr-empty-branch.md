---
type: fix
title: 自动 PR 对没有新增提交的分支成功跳过
---

背景为空 feature 分支与 develop 同步后触发自动建 PR，GitHub 返回 No commits between，造成 open-pr 检查失败。

修改在创建前查询来源分支相对目标分支的新增提交数，零新增提交成功跳过，比较和创建的实际失败继续报错。保留现有 feature/fix/docs/chore 到 develop、release/hotfix 到 main 的映射与已有 PR 处理，工作流运行对应桥接回归检查，交付说明同步此行为。

验证涵盖空分支、有提交、已有 PR、比较失败、创建失败、release/hotfix 目标，共 6 项针对性回归，修复前 3 失败/3 通过，修复后 6/6。真实远端空分支执行只读比较后成功跳过。完整 gates 14/14、Host 1804/1804、发布工具 12/12 通过，渲染夹具跳过 1 项 UAT。修复后 Actions 按精确提交核对。
