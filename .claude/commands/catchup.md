---
description: catchup——通过仓库级 Skill 理解项目整体与工作现场
---

<!-- 一致性机制 version: 2026-10-22 -->

完整读取并严格执行 `.agents/skills/catchup/SKILL.md`。该 Skill 是 catchup 行为的唯一正本;本文件只负责把 Claude Code 的 `/catchup` 入口适配到它,不得复制或改写流程。

在 Claude Code 里,SKILL 要读的文件用 Read 工具逐个读取,可以同时发出;不在 shell 里用 cat 拼接多个文件。
