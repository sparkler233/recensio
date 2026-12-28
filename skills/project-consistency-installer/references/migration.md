# 既有资料迁移和非标准接线

<!-- 一致性机制 version: 2026-12-28 -->

这是安装器 Skill 的按需细则。仅在入口需要迁移、存在自定义文件、脚本无法合并接线或需要逐项人工核对时读取。沿用 SKILL.md 的来源、目标和授权边界。计划阶段只读，任何迁移先核对范围。遇到无法识别的内容先保留，交由用户判断。

## 入口迁移

完整读取现有 PROJECT、实体 AGENTS、实体 CLAUDE 与 README 的相关结构,建立内容归属表:

- 目标与边界、总体状态、各类资料在哪里、决策 → PROJECT(入口式;主题细节归主题文档);
- 项目自己的工作约定、质量规则、权限边界 → AGENTS;
- 机制怎么运行 → `一致性机制/运行规则.md`(机制文件,不写进 AGENTS);
- 面向用户的介绍、安装、API、使用说明 → README 原位保留;
- 无法可靠分类 → 列给用户决定,不擅自移动。

### 判定入口迁移路径

| 当前状态 | 计划 |
|---|---|
| AGENTS / CLAUDE 都不存在 | 从模板创建 AGENTS,再创建只含 `@AGENTS.md` 的 CLAUDE 适配器 |
| 只有实体 AGENTS | 保留内容并补接入块(引用运行规则);创建 CLAUDE 导入适配器 |
| CLAUDE 只含 `@AGENTS.md` | 验证 AGENTS 是实体正本;缺什么补什么 |
| 只有其他实体 CLAUDE | 事实迁入 PROJECT、规则迁入 AGENTS;核对后以导入适配器替换 CLAUDE |
| 两者都是实体 | diff + 语义合并;AGENTS 留规则,事实进 PROJECT;核对后替换 CLAUDE |
| `AGENTS.md -> CLAUDE.md` | 读取 CLAUDE 实体并拆分;最终让 AGENTS 恢复为实体、CLAUDE 改为导入适配器 |
| `CLAUDE.md -> AGENTS.md` | 视为 v1.1 兼容状态;验证内容后迁移为跨平台导入适配器 |
| 其他链接 / 循环 / 断链 | 标失败并等待用户确认修复 |

替换实体 CLAUDE 前必须同时满足:

- PROJECT 与 AGENTS 已准备好;
- 展示原 CLAUDE 每个一级 / 二级章节的新落点,无未归属章节;
- Git 已跟踪时确认 diff 可恢复;没有可恢复 commit 时先备份到 `一致性机制/迁移备份/CLAUDE.md`;
- 用户再次确认后才删除旧实体或链接并创建一行导入适配器。

### 准备自有资料

**PROJECT.md**

- 不存在但旧 CLAUDE / README 有事实 → 按套件 `templates/PROJECT.md` 的结构新建,基于现有内容填写并标明来源,README 原文不动;
- 无可迁移事实 → 从 `templates/PROJECT.md` 新建,按实际仓库预填可确认内容;
- 已存在(首次引入)→ 保留已有内容,按模板补齐入口结构,至少补出「关键决策」下的「待提交」「最近决策」两个小节(wrapup 的决策脚本按这两个小节读取);超出补齐的结构调整,按套件 `.agents/skills/wrapup/references/document-maintenance.md` 提出,经用户确认;
- 决策落点:「关键决策」下的「待提交」(拍板时写全文)与「最近决策」(每条一行索引)。

**AGENTS.md**

- 不存在 → 从 `templates/AGENTS.md` 新建,再合并旧规则;
- 已存在实体 → 原结构不动;按模板 begin/end marker(`一致性机制:接入`)补上或整块替换接入块(块内只引用运行规则并给出压缩后指令);块内有项目自加内容时先展示,移到块外保留;
- 已是链接 → 先解析实际内容,不得叠加链接;
- catchup 必须明确不重复读取 harness 已注入的 AGENTS / CLAUDE。

**CLAUDE.md**

- 正确状态是普通文件且内容精确为一行 `@AGENTS.md`;这是 Claude Code 官方支持的项目内导入,不会复制 AGENTS 内容,并避免 Windows symlink 权限与 checkout 差异;
- 已有其他实体或任意链接 → 仅在上文替换条件满足并二次确认后替换;
- 完成后验证:
  ```bash
  test -f AGENTS.md
  test ! -L CLAUDE.md
  test "$(tr -d '\r\n' < CLAUDE.md)" = "@AGENTS.md"
  ```
  原生 Windows PowerShell:
  ```powershell
  if (-not (Test-Path -LiteralPath .\AGENTS.md -PathType Leaf)) { throw "AGENTS.md missing" }
  if ((Get-Content -LiteralPath .\CLAUDE.md -Raw).Trim() -ne '@AGENTS.md') { throw "invalid CLAUDE adapter" }
  ```

## 逐项核对机制文件

从已验证的套件源读取。不存在才新建;已存在时比较统一版本行、实际内容和项目定制,用户确认后更新。版本行相同不等于内容相同:同日热修仍须做 diff;只有规范内容确实一致才能跳过,差异中含项目定制时先拆分归属,不得整文件覆盖:

- `.agents/skills/catchup/`、`.agents/skills/wrapup/`(完整目录,含 `SKILL.md`、`agents/openai.yaml`、`scripts/` 与 `references/`);
- `.claude/commands/catchup.md`、`.claude/commands/wrapup.md`;
- `一致性机制/运行规则.md`(机制文件,整体替换,项目不手改);机制设计说明与机制 README 只留在套件仓库,不装进项目;
- `.agents/hooks/parallel-notice.mjs`(每轮提示:在任务分支上,主线变化与本分支相关时报出事实)、`.agents/hooks/compact-reminder.mjs`(压缩后提醒:上下文被压缩后提醒重读规则)、`.agents/hooks/context-hint.mjs`(用量提示:只在 Claude Code 接线,上下文用量过线时提示一次,建议在段落处收尾)与 `.agents/hooks/run-hook.ps1`(Windows Codex 通用薄适配器,按名字转发到每轮提示与压缩后提醒);
- `.agents/hooks/selfcheck.mjs`(hook 自检:按项目实际接线在临时仓库里把每个 hook 跑一遍;hook 的失败留痕在 wrapup 的 `scripts/hook-trace.mjs`,随 wrapup 目录安装);
- `一致性机制/LICENSE.project-consistency-kit`(从套件根 LICENSE 新建,已有不覆盖)。

`一致性机制/VERSION` 不参与内容合并,但只能在本轮用户批准的机制件全部写入并通过步骤 8 验证后,最后原样写入 `SOURCE_VERSION`。用户跳过任一必需升级、出现未解决冲突或验证失败时不得推进 VERSION;报告目标处于 mixed / pending 状态,避免把部分安装伪装成完整版本。

`一致性机制/文件联动目录.md` 必须来自套件的 `templates/一致性机制/文件联动目录.md`,不是套件自身真实规则。首次引入且目标已存在时只逐条补缺,保留项目自定内容;升级时只更新版本行。

决策全文在 git 提交正文,「最近决策」由 wrapup 的决策脚本按 git 历史生成,不另建决策档案;已有项目索引里 git 中没有全文的旧行,被挤出时逐字写入提交正文。

宿主接线各指向一份跨平台 Node 脚本:`UserPromptSubmit` → 每轮提示 `parallel-notice.mjs`;`SessionStart` → 压缩后提醒 `compact-reminder.mjs`(它只在压缩后输出,新会话、恢复时静默);Claude Code 另在 `UserPromptSubmit` 接用量提示 `context-hint.mjs`,Codex 不接。`.claude/settings.json` 已存在时只向这两个事件分别追加对应 entry;已有同类 entry 时核对命令、参数和触发范围，相同才跳过,不覆盖其他 hooks。

Claude Code 的 entry 应使用 `command: "node"` + `args: ["${CLAUDE_PROJECT_DIR}/.agents/hooks/<脚本名>.mjs"]`,避免依赖宿主 shell与非 ASCII 命令路径。

Codex 本地客户端使用同样两份 Node 脚本,但接线必须先识别目标项目已有的 hook 表示:

- `.codex/hooks.json` 与 `.codex/config.toml` 都不存在或后者没有 inline hooks → 从套件新建 `.codex/hooks.json`;
- 已有 `.codex/hooks.json` → 识别命令中包含 `parallel-notice.mjs`、`compact-reminder.mjs` 或 `run-hook.ps1` 的旧 / 新 entry;旧 entry 经确认原位升级,不存在才增量加入,保留其他事件、matcher 与命令;
- `.codex/config.toml` 已含 `[hooks]` 或 `[[hooks.` → 不再创建 `hooks.json`,避免同层两种表示并存警告;经用户确认后向现有 TOML 增量加入等价接线:
  ```toml
  [[hooks.SessionStart]]

  [[hooks.SessionStart.hooks]]
  type = "command"
  command = 'node "$(git rev-parse --show-toplevel)/.agents/hooks/compact-reminder.mjs" --host=codex'
  command_windows = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path (git -C ([Environment]::CurrentDirectory) rev-parse --show-toplevel) '.agents/hooks/run-hook.ps1') compact-reminder -Codex"
  timeout = 10
  ```
  Codex 的 SessionStart 接线用 `--host=codex`,Windows 用 `-Codex` 转发该参数,启用用户状态提示与 Agent 恢复后反馈;Claude 接线不加这个参数。已有同名脚本接线也要比较参数,不能仅凭名字相同跳过升级。
  `UserPromptSubmit` 不带这两个参数,其余写法相同,`command` 换成 `parallel-notice.mjs`,`command_windows` 调用 `run-hook.ps1` 并在末尾写 hook 名(`… '.agents/hooks/run-hook.ps1') parallel-notice`),与套件 `.codex/hooks.json` 一致;
- 两种 Codex hook 表示已经并存 → 标为待整理,展示现状并由用户选择保留哪一种;不得继续制造重复 entry;
- Codex 项目 hook 只覆盖本地客户端。写入后提醒用户在 Codex CLI 用 `/hooks` 审查并信任新配置;未信任或项目 `.codex/` 层未受信任时,hook 会被跳过,没有任何报错。Codex 桌面端可能不弹出审查窗口:请用户在项目目录的终端里打开 Codex 完成审查,一次即可。原生 Windows 必须同时写入 `commandWindows`,并让它调用包内 `.ps1` 薄适配器,不得内联带 PowerShell 变量的第二层命令字符串;配置存在不等于当前 Codex 版本已经成功运行,最终报告应区分“已接线 / 已信任 / 已实测”。

## 确认业务联动

1. 扫描已跟踪文件、顶层与常见文档目录。
2. 关键资料登记在 PROJECT 的「阅读入口与信息归属」:写清负责什么、何时读取或更新;联动目录不再另设关键资料表。
3. README 只有承载公开安装 / API / 使用契约且用户确认时才登记进阅读入口。
4. 列出 ADR、spec、schema、contract、大纲、风格定义等候选,由用户选择后登记进阅读入口;其中确有稳定“改 A 必查 B”关系的,再按第 5 条写进联动目录。
5. 询问稳定的“改 A 必查 B”规则,确认后按模板的「小标题 + 触发 + 动作」写进「项目联动关系」,触发中的文件或目录用反引号写出路径。
6. 含图片 / 设计稿 / 字体 / 媒体 → 只增补缺失的 ignore / LFS 规则;纯代码 / 纯文字项目跳过 LFS。
7. `.gitignore` 缺少 `.claude/worktrees/` 时列入计划增补:Claude Code 桌面版把并行会话的 worktree 建在仓库内这个目录,不忽略的话主线会把它当成未跟踪目录,报告工作区不干净、synced 无法推进。

完成入口迁移后重新运行 plan。标准脚本能处理时走原流程。如保留 TOML 内联接线等确实需要人工处理，逐项对照套件，记录未自动验收的项，按 SKILL.md 步骤 8 完整验收后再写 VERSION。不要为了通过检查清空项目自定义内容。
