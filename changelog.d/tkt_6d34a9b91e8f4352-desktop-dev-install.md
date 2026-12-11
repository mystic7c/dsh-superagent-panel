---
type: docs
title: 区分 Desktop 发布包安装与 dev 工作树安装
---

背景：README 将本地 checkout 路径列为 Desktop 安装选项，会把日常使用的 profile 链接到开发工作树。

修改点：README 安装节分别说明 Desktop 的 `file:…tgz` 发布包安装和 dev 的 `link:` 工作树安装，并链接到隔离验证步骤。

验证：`git diff --check`、安装节静态断言和 Bash 命令块语法检查通过。安装与启动留待实际环境验证。
