---
name: project-consistency-installer
description: Fetch Recensio (formerly Project Consistency Kit) from a trusted local source or its verified clean GitHub Release, then safely integrate or upgrade PROJECT.md, AGENTS.md, the CLAUDE.md adapter, catchup and wrapup repository Skills, linkage rules, and hooks without silently overwriting project content. Use when the user asks to check Recensio installations in specified projects or to install, migrate, or update the mechanism in the current project.
metadata:
  version: "2.2.0"
---

<!-- 一致性机制 version: 2026-12-12 -->

# Recensio Installer

把 Recensio(原 Project Consistency Kit)增量引入当前项目。安装器既能使用用户已有的本地源码 checkout 或干净分发目录,也能先从 GitHub Release 获取经过双层校验的只读套件源,再继续项目迁移。

跟随用户使用的语言，无法判断时用中文。用户只问版本、差异或哪些项目要升级时，走下面的只读检查。实际安装或升级才进入写入流程。

核心原则:

1. **先定位源,再分析目标。** 套件源只读;安装写入只针对当前工作目录。
2. **先计划、后确认、再写入。** 不静默覆盖已有内容,不擅自初始化 Git、commit 或 push。
3. **职责分离。** PROJECT 是项目入口(目标与边界、总体状态、阅读入口、关键决策),AGENTS 保存项目自己的 Agent 规则,机制怎么运行只写在 `一致性机制/运行规则.md`(机制文件),README 保持用户自有,CLAUDE 只用 `@AGENTS.md` 导入唯一规则正本。
4. **行为只有一个正本。** 本 Skill 是安装工作流正本;宿主命令只允许做薄适配。
5. **正式版本只有一个。** `一致性机制/VERSION` 是 Kit SemVer 正本;本 Skill 的 `metadata.version` 必须与它一致,日期版本行只表示机制文件修订日期。

## 只读比对

只检查用户圈定的项目根目录。按步骤 0 定位、验证套件源，优先使用已核验的本地套件或获取脚本的 `--offline` 缓存。只读检查不自行联网下载。无法确定可信对照时说明缺口。对照版本只代表所选来源。只读比对允许从套件仓库检查其他项目。

用已核验套件中的 `skills/project-consistency-installer/scripts/install.mjs`（下文称 `INSTALL`），每个路径各占一个参数。对照 2.1.0 正式包时，可用本引导器的新版脚本加 `--source` 指定已验证的旧包。这个选项只能用于 check。更早的套件可作被检查的目标，不能作为脚本对照源。

```bash
node "<INSTALL>" check "<项目一>" "<项目二>"
node "<INSTALL>" check "<项目一>" --source "<已核验的对照目录>"
```

多目录返回分类计数、各项目差异数与待复核项，单目录另列逐文件变化。退出码 1 包括发现差异的情形，读 JSON 区分 `same_version_diff`（同号不同内容）、`upgrade`（版本落后）、`review`（需人工核对）与 `error`（未完成检查）。`current` 只表示这批文件和标准接线与对照一致。不要把会话信任、实际触发、业务文档正确性算进去。报告后结束，不进入安装、Git 配置或自检。

## 步骤 0 · 确定目标项目与套件源

1. 把 Skill 被调用时的当前工作目录记为 `TARGET_DIR`,把当前加载文件的 `metadata.version` 记为 `BOOTSTRAP_VERSION`;后续切换目录后仍不得丢失目标或引导器身份。
2. 按以下顺序寻找套件源:
   - 用户本次明确提供的本地路径;
   - 环境变量 `PROJECT_CONSISTENCY_KIT_DIR` 指向的路径;
   - 当前目录本身就是套件源码仓库或干净分发目录(仅用于识别,要写入的 `TARGET_DIR` 等于套件根时停止,不得把套件安装进自身);
   - 运行本 Skill 随附的获取脚本,从规范 GitHub Release 获取干净分发包到机器缓存:macOS / Linux 使用 `scripts/fetch-kit.sh`;原生 Windows PowerShell 使用 `scripts/fetch-kit.ps1`,后者定位 Git for Windows 自带的 Bash 并复用同一校验正本。
3. 运行下载脚本前,说明将访问网络并写入机器缓存,按当前 Harness 权限机制取得批准。脚本路径必须相对于**当前已加载的本 Skill 文件**解析,不得相对于目标项目猜测:
   ```bash
   bash "<本 Skill 所在目录>/scripts/fetch-kit.sh"
   ```
   可选参数:
   ```bash
   bash "<本 Skill 所在目录>/scripts/fetch-kit.sh" --release <v-tag>
   bash "<本 Skill 所在目录>/scripts/fetch-kit.sh" --offline
   ```
   原生 Windows PowerShell 等价调用:
   ```powershell
   & "<本 Skill 所在目录>\scripts\fetch-kit.ps1"
   & "<本 Skill 所在目录>\scripts\fetch-kit.ps1" -Release <v-tag>
   & "<本 Skill 所在目录>\scripts\fetch-kit.ps1" -Offline
   ```
   用户提供的本地路径若含 `DISTRIBUTION-METADATA.txt`,先用该目录内部同版本脚本做只读校验,再把 stdout 路径作为套件源:
   ```bash
   bash "<本地分发目录>/skills/project-consistency-installer/scripts/fetch-kit.sh" \
     --verify-dir "<本地分发目录绝对路径>"
   ```
   原生 Windows 使用:
   ```powershell
   & "<本地分发目录>\skills\project-consistency-installer\scripts\fetch-kit.ps1" `
     -VerifyDir "<本地分发目录绝对路径>"
   ```
4. 脚本 stdout 的最后一行是干净分发目录绝对路径,记为套件源;先完成下面的来源验证与版本记录,再切换行为正本。
5. 所有套件源至少包含:
   - `skills/project-consistency-installer/SKILL.md`
   - `.agents/skills/catchup/SKILL.md`
   - `.agents/skills/wrapup/SKILL.md`
   - `.claude/commands/catchup.md`
   - `.claude/commands/wrapup.md`
   - `.claude/settings.json`
   - `templates/PROJECT.md`
   - `templates/AGENTS.md`
   - `templates/一致性机制/文件联动目录.md`
   以及 `.codex/hooks.json` 与 `一致性机制/VERSION`。只接受 2.0 及以后的版本;完整文件集合由获取脚本按当前版本校验,早于 2.0 的包会被拒绝。
6. 记录版本与来源并在计划和最终报告回显:
   - 干净分发目录必须有 `DISTRIBUTION-METADATA.txt` 与 `DISTRIBUTION-MANIFEST.sha256`;记录其中的 `kit_version`、`mechanism_revision`、规范仓库、release ref 与 source commit;
   - 本地源码 checkout 必须是 Git 仓库;读取 `一致性机制/VERSION` 为 `SOURCE_VERSION`,读取源内安装器 `metadata.version`,两者必须一致;另记录统一修订日期、`git rev-parse HEAD` 与当前 ref,有未提交改动时明确标出;
   - 当前加载的 `BOOTSTRAP_VERSION` 与取得的 `SOURCE_VERSION` 不同时同时报告;
   - 两种来源都不满足时停止。不得拿无来源、校验失败或半成品目录继续安装。
7. 同一版本号下，取得的包修订日期早于当前引导器时，说明两个日期和具体来源，先核对用户是否指定了该构建。没有指明时先找同版正式包，不把过期的同号构建直接装上。修订日期只用于核对，不能推算版本号。
8. 只读比对按上节执行并结束。安装时，来源通过验证后,完整读取套件源的 `skills/project-consistency-installer/SKILL.md`;若它不是当前已加载文件,把取得版本视为后续行为正本,保留已经验证的来源与版本记录,从步骤 1 继续,不要再次运行步骤 0。

## 步骤 1 · 探测目标现状

在**已验证的套件源**中定位 `skills/project-consistency-installer/scripts/install.mjs`，用绝对路径运行。目标始终是原来的 `TARGET_DIR`。拿到较早版本时，按那一版的 Skill 继续，不要混用本版写入脚本。

```bash
node "<INSTALL>" plan "<TARGET_DIR>"
```

读取 `results[0]`。计划列出文件变更、接线变化、需要判断的问题，以及 Git 所在层级、身份是否已配置、分支、提交和收尾指针。若目标在父仓库内，先明确项目根目录。仅在目标本身是仓库时再用 `git status --short` 核对未提交工作。只读计划不会运行项目命令。要做初次提交且缺身份时，把问题合并进计划确认，不代填身份。

- `new` 为空目录（允许有 .git、.DS_Store）。脚本可生成简洁的 PROJECT、AGENTS、联动目录和 CLAUDE，采用目录名作为项目名，未知事实留待后续工作明确。跳过对不存在的业务材料的调查，直接到步骤 3。
- `initial`、`upgrade`、`same_version_diff` 均以实际变更为准。`current` 无需重写，仍核对项目自有资料与 Git 状态。脚本识别标准文件的方式见步骤 5。
- `review` 或 `error` 没有可执行的计划。先辨明原因，再走下文相应的迁移、冲突处理或人工复核流程，不能绕过旧版本、降级或来源限制。文件不全、同名链接和未知内容需要核对原因。涉及用户定制时先保留原文并讨论归属。
- 退出码 2 表示参数错误，先看 `node "<INSTALL>" --help`。脚本异常时核对实际状态，不把失败当成已安装。

Git 低于 2.38 时在计划与最终报告中注明:并行(`task.mjs` 与每轮提示的试合并)用不了,其余照常。

把目标 `一致性机制/VERSION` 记为 `TARGET_VERSION`:不存在时标为“未标记”,不得从日期行反推 SemVer。`SOURCE_VERSION > TARGET_VERSION` 是升级,相等时仍检查实际 diff,`SOURCE_VERSION < TARGET_VERSION` 是降级请求,必须单独提示并再次确认。

升级只支持从 2.0.0 及以后的版本开始:PROJECT、AGENTS 正文与联动目录的结构不变,替换机制文件、按模板更新接入块,联动目录只更新版本行;模板的「项目联动关系」规则写法有变化时,在计划中列出项目自己的哪些规则可以改成新写法,由用户决定改不改,改也只改写法、不改含义。`TARGET_VERSION` 早于 2.0.0(含 v1.x 与 2.0 各预览版),或未标记版本但已有机制痕迹且无有效中断凭据时,停止:说明安装器不处理旧版本升级,这类项目由用户自行迁移,不做部分升级。

## 步骤 2 · 识别需要迁移和保留的资料

已有项目核对 PROJECT、AGENTS、CLAUDE 和 README 的相关结构。项目事实留在 PROJECT，项目规则留在 AGENTS，README 原位保留。CLAUDE 应是导入 AGENTS 的一行普通文件。已存在的项目联动关系归项目所有。

有实体 CLAUDE 待迁移、链接、接入块内有自定义内容、现有项目入口需补齐、机制件来源不明、TOML 内联接线等情况时，先读[迁移和非标准接线细则](references/migration.md)，明确资料去向、备份、验证与授权要求。替换非标准 CLAUDE 必须额外确认。对未经识别的本地修改先看差异，不能按版本号推断可以覆盖。

## 步骤 3 · 确认范围

先给出来源和目标的版本、修订日期、项目资料去向、文件和接线变动、跳过项及原因。可把同类文件合在一起。缺少 Git 身份、需要 git init、确定主线、初始提交的完整说明和文件范围、首次建立 synced，可以一次列明。仅在涉及这些动作时征求相应授权。空目录不为未知业务或二进制策略追问。

涉及 Codex 接线变化时，在计划中说明装完后需要用户在项目目录的 Codex CLI 里用 `/hooks` 审查批准。桌面端可能不弹窗，未信任时提醒可能静默失效。Claude Code 依宿主提示确认。

用户同意执行后才写入，已有明确授权的部分不用反复问。安装授权不自动包含 Git 初始化、设主线、提交、创建基线或推送。

## 步骤 4 · 准备项目资料

标准入口由脚本处理，不提前手工再写一遍。需要迁移时先执行已批准的语义部分，再重新 plan，核对变化是否在授权内。准备已有项目的 PROJECT 时保留业务原文，按模板补齐入口及「待提交」「最近决策」。只有空目录由脚本生成 PROJECT。AGENTS 只改标准接入块，联动目录升级只换修订日期，已有许可副本不覆盖。业务内容的补充在文件验收后完成，不在 apply 和 finish 之间改变验收依据。

## 步骤 5 · 按计划写入

无待复核项且范围已获同意时，使用同一套件源、同一目录和刚才计划返回的 `plan_id`。保留 `receipt` 供中断后恢复和最终验收。脚本使用文件内容比对，不依赖时间戳。已知旧版本按路径和 SHA-256 识别，文本比较兼容 CRLF。没有自动覆盖定制内容的开关。

```bash
node "<INSTALL>" apply "<TARGET_DIR>" --plan "<plan_id>"
```

- `awaiting_verification` 表示文件已复核，VERSION 仍保留原状。继续步骤 6 至 8。apply 不执行 Git 初始化、提交或项目里的任何命令。
- `plan_stale` 表示确认后内容发生变化。停止使用旧计划，重新 plan 并核对变化。执行中断时先核对 `written` 和实际文件。原计划提供的 `receipt` 可用于 `plan "<TARGET_DIR>" --resume "<receipt>"`，核对剩余范围后，用新 `plan_id` 执行 apply 并同样附加 `--resume "<receipt>"`。恢复只认原计划的预期结果，凭据失效时不得补写版本。

手动处理非标准情形时按[细则](references/migration.md)逐项核对。来源不可信、旧格式未迁移、未确认降级、链接归属不明、计划过期时先解决这些问题，不能改用手工复制绕过。中断的新装只有在能核对原计划且 receipt 匹配时才继续，不能把遗留的未标记项目当作中断的新装。

## 步骤 6 · 核对项目联动和素材

空目录沿用生成的最小入口。已有项目按需要核对关键资料、稳定联动、素材和忽略规则，具体方法见[细则](references/migration.md)。仅补缺，保留用户的 .gitignore、.gitattributes 与 LFS 约定。安装器按计划增补 `.claude/worktrees/`。不把套件源仓库的项目文件、真实联动目录、设计说明、安装器或发布元数据拷进项目。

## 步骤 7 · 配置 canonical branch 并建立 synced horizon

- 不是 Git repo → 只有用户同意才初始化 Git;
- 读取 `git config --local --get projectConsistency.canonicalBranch`;缺失时显示当前 branch,询问用户是否把它设为项目 canonical branch,只有确认后才写入本地 Git config,不静默猜 `main` 或 `origin/HEAD`;
- 所有自动创建或推进 `synced` 的入口统一委托目标项目 `.agents/skills/wrapup/scripts/synced-guard.mjs`,安装器不得另写 `git tag` 逻辑;
- 有 commit 且无 `synced` → 用户确认初始 horizon 后调用 guard `advance`,把当前 canonical HEAD 建为 baseline。首次创建允许工作区已有 staged / unstaged / untracked 变化,它们仍完整留在 baseline 之后等待 wrapup;
- 无 commit → 先展示提交范围和完整 message，取得授权后等步骤 8 验证和 VERSION 写入结束再提交，随后调用 guard 建立 `synced`;
- 已有 `synced`(`refs/pck/synced`)→ 不推进检查边界;调用 guard `inspect` 报告 current / canonical branch、正确 `scope_base` 与安全状态。同一 clone 的 worktree 共享这个引用;普通 `push --tags` 不带它,显式 refspec 或镜像推送仍可带走;
- 当前不在已确认的 canonical branch、detached、冲突或历史无可靠共同祖先 → 不切 branch、不创建指针,报告 canonical setup / horizon pending,交给用户整理。

## 步骤 8 · 验证、写入版本并报告

在目标根目录复核实际内容与授权范围。验证前先看接线和脚本来源，自检会执行配置里的命令，不运行来历不明的命令。目标没有 Git 仓库且未获准初始化时，只完成可验证的文件检查。说明决策解析、Git 范围和基线仍待核对，保留原 VERSION 和本轮 receipt，等获准初始化后继续。不要跑父仓库的验收。

1. PROJECT 有目标与边界、总体状态、阅读入口、关键决策和两个决策小节。AGENTS 是普通文件，接入块引用运行规则。CLAUDE 只有一行 `@AGENTS.md`。联动目录登记 PROJECT，保留项目自有规则，README 可缺省。
2. 核对两个仓库级 Skill 与随附文件、Claude 命令薄适配和运行规则。跑以下命令并阅读结果。检查决策小节可解析，核对 branch 和基线或待配置原因，确认 scope 的启动检查范围。按当前宿主把 `<host>` 换成 codex、claude 或 unknown。
   ```bash
   node .agents/skills/wrapup/scripts/decisions.mjs plan
   node .agents/skills/wrapup/scripts/scope.mjs --overview --host <host>
   node .agents/skills/wrapup/scripts/synced-guard.mjs inspect
   node .agents/skills/wrapup/scripts/task.mjs --help
   node .agents/hooks/selfcheck.mjs --json
   ```
3. Claude Code 与 Codex 的每轮和压缩后提醒均要接线，Claude Code 另有用量提示。核对 Codex 的 Windows 适配与参数，无重复 JSON / TOML。核对自检的具体结果和未测平台，不能把脚本出声当成宿主信任或真实触发。
4. 完整验证通过后再写 VERSION。任一必需项未完成、权限不足、冲突未解决或验证失败时保留原版本，说明 mixed / pending 状态。同号修复失败时，原有版本号不能证明内容一致。

脚本流程用 apply 的 `receipt` 复核并写入版本。这里的 `--verified` 是执行者对完成上述验收的声明，脚本只复核文件。确认输出为 `current`。仅走人工迁移流程的项目，也要在上述验证通过后才最后写入来源 VERSION，报告脚本没有覆盖的范围。

```bash
node "<INSTALL>" finish "<TARGET_DIR>" --verified "<receipt>"
```

核对版本，完成用户确认的项目补充、初次提交和基线操作，再核对实际 Git 状态。原有业务内容的项目运行一次 catchup。刚生成的空项目跳过这次重复阅读。

需要用户批准 hook 时把操作放在报告最前面。分开说明已接线、已信任与已实测。报告引导器、来源与安装前后版本、修订日期、来源类型、URL 或本地路径、ref 和提交、文件和 Git 动作、跳过或失败项、未核对范围。没有确认的步骤不能写成完成。安装器不推送。
