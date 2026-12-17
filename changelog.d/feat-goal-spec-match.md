---
type: feat
title: 新建目标按描述自动匹配仓库规格，未命中按交付型处理
---
背景：群里发「目标：<一句话>」不带 UC/AC 编号时，`goalDraft` 会把空 scope 当成整张 AC 表，确认卡列出全部 AC 并报整表人工 AC 数（G-000050 在 ml-ebs 列出了 433 条 AC、159 条人工 AC）。要求人自己翻规格找 UC 也不现实：仓库里常有大量既有 UC，而目标描述未必知道对应的 UC 编号。

修改点：
- 新增 `lib/live/spec-match.js`：纯函数确定性词法匹配。目标与仓库 UC id/标题分别切成 ASCII 词与中文二元组，去掉通用开发词，按语料 IDF 加权；最高分候选需覆盖目标词至少 35% 或命中 3 个词才成立，分数接近（>=65%）且命中 2 词以上的候选一并给出。无模型调用，同输入同结果。
- `lib/live/goals.js` 新增 `updateDraft`：把引擎确定的 scope/mode/scopeMatch 写回 pending 草案，「开」沿用同一范围。
- `lib/live/engine.js` `goalDraft`：仓库有 AC 表而目标未写范围时自动匹配——命中则把对应 UC 写入草案 scope（`scopeMatch.hit='spec'`）；未命中则草案转为交付型（`scopeMatch.hit='delivery'`），不再抛 400、不再把整张 AC 表冻进目标。显式写 UC/AC 或面板选交付型的行为不变。
- 群确认卡与面板确认卡展示匹配结果与命中说明（`规格匹配：按目标描述选出 …` / `未找到相关 UC，按交付型处理`）；群卡的范围行按 UC 范围列出该 UC 的 AC，不再拿整表前三条充数；面板范围提示改为「可以留空，自动匹配；匹配不到按交付型」。
- 仍可显式写「交付目标：<一句话>」或面板选交付型并留空，直接交付；无规格仓库仍留空自举。

验证：`node --test lib/live/spec-match.test.js` 2/2；Host `lib/live/engine-goals.test.js` 82/82；完整门禁见交付说明。
