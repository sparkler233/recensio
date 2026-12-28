#!/usr/bin/env node
// 一致性机制 version: 2026-12-28

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scripts = path.join(sourceRoot, ".agents", "skills", "wrapup", "scripts");
const decisions = path.join(scripts, "decisions.mjs");
const scope = path.join(scripts, "scope.mjs");
const fixtures = [];

function run(command, args, { cwd, expected = 0, env } = {}) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", shell: false, windowsHide: true });
  assert.equal(result.status, expected, `${command} ${args.join(" ")} exited ${result.status}: ${result.stderr || result.stdout}`);
  return result;
}
const git = (cwd, ...args) => run("git", args, { cwd }).stdout.trim();
const json = (cwd, script, args = [], expected = 0) => JSON.parse(run(process.execPath, [script, ...args], { cwd, expected }).stdout);

function project(pending, recent) {
  return [
    "# 测试项目", "", "## 关键决策", "", "> 说明放在这里。", "", "### 待提交", "",
    ...(pending.length ? pending : ["(暂无)"]), "", "### 最近决策", "", ...recent, "",
  ].join("\n");
}
const entry = (n, title, extra = []) => [`- 2026-09-25 · 决策 ${n}:${title}`, `  - 决定:${title}。`, ...extra].join("\n");

function createRepo(recent) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pck-wrapup-scripts-测试-"));
  fixtures.push(repo);
  run("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@example.invalid");
  git(repo, "config", "core.autocrlf", "false");
  git(repo, "config", "projectConsistency.canonicalBranch", "main");
  fs.writeFileSync(path.join(repo, "PROJECT.md"), project([], recent));
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "初始");
  git(repo, "update-ref", "refs/pck/synced", "HEAD");
  return repo;
}
function setPending(repo, pending) {
  const file = path.join(repo, "PROJECT.md");
  const text = fs.readFileSync(file, "utf8").replace(/### 待提交\n\n[\s\S]*?\n\n### 最近决策/, `### 待提交\n\n${pending.join("\n")}\n\n### 最近决策`);
  fs.writeFileSync(file, text);
}
function commitApplied(repo) {
  git(repo, "add", "-A");
  run("git", ["commit", "-q", "-F", path.join(repo, ".git", "pck-commit-message.txt")], { cwd: repo });
  return json(repo, decisions, ["check"]);
}

try {
  const recent10 = Array.from({ length: 10 }, (_, i) => `- 2026-09-${String(i + 1).padStart(2, "0")}:旧决策${i + 1}(决策 ${i + 1})`);

  // 1. 迁出一条决策:删最老的行,git 中无全文的旧行逐字写入正文并加 Decision-Archive
  const repo = createRepo(recent10);
  setPending(repo, [entry(11, "报名容量改为 80", ["  - 理由:场地可容纳 80 人。"])]);
  let plan = json(repo, decisions, ["plan"]);
  assert.deepEqual(plan.problems, []);
  assert.equal(plan.recent_count_after, 10);
  assert.equal(plan.removed.length, 1);
  assert.equal(plan.removed[0].number, 1);
  assert.equal(plan.removed[0].full_text_in_git, false);
  assert.match(plan.body, /决策 11 · 2026-09-25 · 报名容量改为 80\n {2}决定:报名容量改为 80。\n {2}理由:场地可容纳 80 人。/);
  assert.match(plan.body, /- 2026-09-01:旧决策1\(决策 1\)/);
  assert.match(plan.body, /Decision: 11\nDecision-Archive: 1\n$/);
  const applied = json(repo, decisions, ["apply", "--title", "中文标题〔决策 11〕", "--trailer", "Co-Authored-By: 测试 <t@example.invalid>"]);
  assert.equal(applied.applied, true);
  assert.equal(applied.pending_left, 0);
  assert.equal(applied.recent_count, 10);
  let check = commitApplied(repo);
  assert.equal(check.ok, true, JSON.stringify(check));
  const message = git(repo, "log", "-1", "--format=%B");
  assert.match(message, /^中文标题〔决策 11〕\n/);
  assert.match(message, /Co-Authored-By: 测试 <t@example.invalid>$/);
  assert.match(fs.readFileSync(path.join(repo, "PROJECT.md"), "utf8"), /### 待提交\n\n\(暂无\)\n\n### 最近决策\n\n- 2026-09-02:旧决策2\(决策 2\)/);

  // 2. 推翻与部分调整:mentions_undecided 提示,选项生效;被推翻的行已有全文,不再存档
  setPending(repo, [entry(12, "容量改回 60,推翻决策 11", ["  - 取代:决策 11。"]), entry(13, "报名页小改,部分调整决策 3", ["  - 取代:决策 3 中的报名页写法。"])]);
  fs.writeFileSync(path.join(repo, "报名说明.md"), "按决策 3 的写法做报名页。\n");
  plan = json(repo, decisions, ["plan"]);
  assert.deepEqual(plan.mentions_undecided.map((m) => `${m.new}:${m.old}:${m.suggest}`).sort(), ["12:11:supersede", "13:3:partial"], "按「取代」行的措辞预判");
  assert.ok(plan.next.some((n) => /决策 3\(「取代」行写了决策 3,看起来是部分调整\)/.test(n)), JSON.stringify(plan.next));
  assert.equal(plan.old_mentions, undefined, "没给 --supersede / --partial 时不列");
  plan = json(repo, decisions, ["plan", "--supersede", "12:11", "--partial", "13:3"]);
  assert.deepEqual(plan.mentions_undecided, []);
  assert.ok(plan.old_mentions.find((m) => m.old === 3).files.includes("报名说明.md"), "列出仍提到旧决策的文件");
  fs.rmSync(path.join(repo, "报名说明.md"));
  // plan 带标题时给出与 apply 写入的相同的完整提交说明
  const planned = json(repo, decisions, ["plan", "--supersede", "12:11", "--partial", "13:3", "--title", "推翻与部分调整", "--intro", "说明段", "--trailer", "K: V"]).message;
  assert.match(planned, /^推翻与部分调整〔决策 12\/13〕\n\n说明段\n\n决策 12 · /);

  const dropped = plan.removed.find((r) => r.number === 11);
  assert.equal(dropped.full_text_in_git, true);
  assert.match(plan.body, /Supersedes: 11/);
  assert.doesNotMatch(plan.body, /Decision-Archive:.*11/);
  json(repo, decisions, ["apply", "--supersede", "12:11", "--partial", "13:3", "--title", "推翻与部分调整", "--intro", "说明段", "--trailer", "K: V"]);
  assert.equal(fs.readFileSync(path.join(repo, ".git", "pck-commit-message.txt"), "utf8"), planned, "plan 给的提交说明与 apply 写入的相同");
  assert.match(fs.readFileSync(path.join(repo, "PROJECT.md"), "utf8"), /旧决策3\(决策 3\)\(部分被决策 13 调整\)/);
  check = commitApplied(repo);
  assert.equal(check.ok, true, JSON.stringify(check));

  // 3. 撞号:与已迁出的编号重复时列出提到它的文件,apply 拒绝执行
  fs.writeFileSync(path.join(repo, "笔记.md"), "按决策 4、12 做的\n");
  setPending(repo, [entry(12, "另一条也叫 12")]);
  plan = json(repo, decisions, ["plan"]);
  assert.equal(plan.collisions.length, 1);
  assert.equal(plan.collisions[0].number, 12);
  assert.ok(plan.collisions[0].files.includes("笔记.md"), JSON.stringify(plan.collisions));
  const refused = json(repo, decisions, ["apply", "--title", "x"], 1);
  assert.equal(refused.applied, false);

  // 4. 分支模式:非 canonical 分支不迁出,apply 只写提交说明文件;提交是任务检查点,说明段由模型按需填写、脚本不检查
  setPending(repo, [entry(14, "分支上的决策")]);
  git(repo, "checkout", "-qb", "feature");
  plan = json(repo, decisions, ["plan"]);
  assert.equal(plan.branch_mode.branch, "feature");
  assert.equal(plan.branch_mode.task, "feature");
  assert.equal(plan.branch_mode.task_source, "branch_name");
  const before = fs.readFileSync(path.join(repo, "PROJECT.md"), "utf8");
  assert.deepEqual(plan.problems, [], "没写说明段也不报问题");
  const branchApply = json(repo, decisions, ["apply", "--title", "分支检查点", "--intro", "目标:x\\n进度:y\\n还剩:无"]);
  assert.equal(branchApply.applied, false);
  assert.equal(branchApply.pending_kept, 1);
  assert.equal(branchApply.task, "feature");
  assert.equal(fs.readFileSync(path.join(repo, "PROJECT.md"), "utf8"), before);
  check = commitApplied(repo);
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.match(git(repo, "log", "-1", "--format=%B"), /^分支检查点\n\n目标:x\n进度:y\n还剩:无\n\nTask: feature$/, "字面 \\n 按换行处理,Task 在 trailer 段");
  git(repo, "checkout", "-q", "main");

  // 5. 无编号的旧行被删时,Decision-Archive 写“无编号”
  const plain = createRepo(Array.from({ length: 10 }, (_, i) => `- 2026-08-${String(i + 1).padStart(2, "0")}:无编号的旧行${i + 1}`));
  setPending(plain, [entry(1, "第一条带编号的决策")]);
  plan = json(plain, decisions, ["plan"]);
  assert.match(plan.body, /Decision-Archive: 无编号\n$/);

  // 6. 范围脚本:基线、未跟踪文件摘要(含中文开头行)、未跟踪目录汇总、概况层字段
  const scoped = createRepo(recent10);
  fs.writeFileSync(path.join(scoped, "说明.md"), "第一行\n第二行\n第三行\n第四行\n");
  fs.mkdirSync(path.join(scoped, "素材"));
  for (let i = 0; i < 3; i += 1) fs.writeFileSync(path.join(scoped, "素材", `图${i}.txt`), "x");
  const out = json(scoped, scope);
  assert.equal(out.base, git(scoped, "rev-parse", "refs/pck/synced"));
  assert.equal(out.commits_since_base.length, 0);
  const file = out.worktree.untracked.find((u) => u.path === "说明.md");
  assert.deepEqual(file.head, ["第一行", "第二行", "第三行"]);
  const dir = out.worktree.untracked.find((u) => u.directory);
  assert.equal(dir.path, "素材/");
  assert.equal(dir.files, 3);
  const overview = json(scoped, scope, ["--overview"]);
  assert.equal(overview.recent_commits[0].subject, "初始");
  // 只有主线一条线:没有 current_branch_state,other_branches 与 anomalies 为空
  assert.equal(overview.current_branch_state, undefined);
  assert.deepEqual(overview.other_branches, []);
  assert.deepEqual(overview.anomalies, []);
  assert.ok(overview.top_files.includes("PROJECT.md"), JSON.stringify(overview.top_files));

  // 7. 任务状态:分支检查点由 decisions.mjs 写入,scope.mjs --overview 读出;经过集成周期仍能读出
  // 分支上不写说明段也能提交检查点,仍带 Task 标记
  git(scoped, "checkout", "-qb", "quick-fix");
  fs.writeFileSync(path.join(scoped, "说明.md"), "改一行\n");
  git(scoped, "add", "说明.md");
  const quick = json(scoped, decisions, ["apply", "--title", "小改动"]);
  git(scoped, "commit", "-q", "-F", quick.message_file);
  assert.equal(git(scoped, "log", "-1", "--format=%B"), "小改动\n\nTask: quick-fix");
  assert.equal(json(scoped, scope, ["--overview"]).current_branch_state.task.name, "quick-fix");
  git(scoped, "checkout", "-q", "main");

  const tsRepo = createRepo(recent10);
  fs.writeFileSync(path.join(tsRepo, "第三章.md"), "第三章\n");
  fs.writeFileSync(path.join(tsRepo, "研究问题.md"), "研究问题 A\n");
  git(tsRepo, "add", "-A");
  git(tsRepo, "commit", "-qm", "素材");
  const wt = `${tsRepo}-第三章`;
  fixtures.push(wt);
  git(tsRepo, "worktree", "add", "-q", "-b", "agent/第三章", wt, "main");
  const state = (cwd) => json(cwd, scope, ["--overview"]);
  const checkpoint = (file, text, title, intro, extra = []) => {
    fs.writeFileSync(path.join(wt, file), text);
    const applied = json(wt, decisions, ["apply", "--title", title, "--intro", intro, "--trailer", "Co-Authored-By: 测试 <t@example.invalid>", ...extra]);
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-F", applied.message_file); // worktree 里 .git 是文件,用 apply 给出的路径
  };

  // 还没有检查点:任务为空,与主线的关系照常给出;主线上能看到这个分支
  let cur = state(wt).current_branch_state;
  assert.equal(cur.task, null);
  assert.equal(cur.ahead, 0);
  let others = state(tsRepo).other_branches;
  assert.deepEqual(others.map((b) => [b.branch, b.worktree !== null, b.task]), [["agent/第三章", true, null]]);

  checkpoint("第三章.md", "第三章\n结构\n", "第三章:结构调整完成", "目标:让第三章与新的研究问题一致\n进度:结构调整完成\n还剩:重写第二节");
  assert.match(git(wt, "log", "-1", "--format=%B"), /\n\nTask: agent\/第三章\nCo-Authored-By: /);
  cur = state(wt).current_branch_state;
  assert.equal(cur.task.name, "agent/第三章");
  assert.match(cur.task.message, /还剩:重写第二节/);
  assert.deepEqual(cur.task.commits_since_checkpoint, []);
  assert.equal(cur.ahead, 1);
  assert.deepEqual(cur.branch_changed, ["第三章.md"]);

  // 普通提交不是检查点,但列在「检查点之后的提交」里;主线上看到任务名与「还剩」
  fs.writeFileSync(path.join(wt, "第三章.md"), "第三章\n结构\n第二节草稿\n");
  git(wt, "commit", "-qam", "第二节草稿");
  cur = state(wt).current_branch_state;
  assert.deepEqual(cur.task.commits_since_checkpoint.map((c) => c.subject), ["第二节草稿"]);
  others = state(tsRepo).other_branches;
  assert.deepEqual(others[0].task, { name: "agent/第三章", progress: "结构调整完成", remaining: "还剩:重写第二节", commits_since_checkpoint: 1 });
  assert.equal(others[0].merge_into_canonical.status, git(tsRepo, "version").match(/2\.(\d+)/) && Number(git(tsRepo, "version").match(/2\.(\d+)/)[1]) >= 38 ? "clean" : "unavailable");

  // 主线改了同一个文件:分支上看到交集与冲突
  fs.writeFileSync(path.join(tsRepo, "第三章.md"), "第三章(主线改)\n");
  git(tsRepo, "commit", "-qam", "主线:改第三章");
  cur = state(wt).current_branch_state;
  assert.equal(cur.behind, 1);
  assert.deepEqual(cur.overlap, ["第三章.md"]);
  if (cur.merge_into_canonical.status !== "unavailable") assert.deepEqual(cur.merge_into_canonical.conflicts, ["第三章.md"]);
  git(tsRepo, "revert", "--no-edit", "HEAD");

  // 第二个检查点沿用任务名;集成周期:主线 --no-ff 合并分支、再前进,分支快进接回主线后仍能读出任务
  assert.equal(json(wt, decisions, ["plan"]).branch_mode.task_source, "previous_checkpoint");
  checkpoint("第三章.md", "第三章\n结构\n第二节\n", "第三章:第二节完成", "目标:同上\n进度:第二节完成\n还剩:第三节");
  git(tsRepo, "merge", "-q", "--no-ff", "--no-edit", "agent/第三章");
  fs.writeFileSync(path.join(tsRepo, "研究问题.md"), "研究问题 B\n");
  git(tsRepo, "commit", "-qam", "主线:研究问题改为 B");
  git(wt, "merge", "-q", "--no-edit", "main");
  assert.equal(git(wt, "rev-parse", "HEAD"), git(tsRepo, "rev-parse", "main"), "接回主线是一次快进");
  cur = state(wt).current_branch_state;
  assert.equal(cur.task.name, "agent/第三章", "快进接回主线后仍能读出本分支的任务");
  assert.match(cur.task.message, /进度:第二节完成/);
  assert.equal(cur.behind, 0);

  // 换任务用 --task;从主线新开的分支读不到别人的任务;主线上的提交不带 Task
  checkpoint("第三章.md", "第三章\n结构\n第二节\n第三节\n", "第三章:按 B 修订", "目标:按研究问题 B 修订全章\n进度:第三节完成\n还剩:通读", ["--task", "按研究问题 B 修订第三章"]);
  assert.equal(state(wt).current_branch_state.task.name, "按研究问题 B 修订第三章");
  const wt2 = `${tsRepo}-文献`;
  fixtures.push(wt2);
  git(tsRepo, "worktree", "add", "-q", "-b", "agent/文献", wt2, "main");
  assert.equal(state(wt2).current_branch_state.task, null);
  assert.equal(git(tsRepo, "log", "--first-parent", "-2", "--format=%(trailers:key=Task,valueonly)").trim(), "");
  const main = state(tsRepo);
  assert.equal(main.current_branch_state, undefined);
  assert.deepEqual(Object.fromEntries(main.other_branches.map((b) => [b.branch, b.task && b.task.name])), {
    "agent/文献": null,
    "agent/第三章": "按研究问题 B 修订第三章",
  });

  // 8. --help 只打印用法、不做任何改动;不认识的命令或参数报错且不执行(防止为查用法而误执行有副作用的命令)
  const guard = path.join(scripts, "synced-guard.mjs");
  const hp = createRepo(recent10);
  setPending(hp, [entry(11, "只为测试 --help")]);
  const snap = () => [fs.readFileSync(path.join(hp, "PROJECT.md"), "utf8"), git(hp, "rev-parse", "HEAD"), git(hp, "rev-parse", "refs/pck/synced"),
    fs.existsSync(path.join(hp, ".git", "pck-commit-message.txt"))];
  const before8 = snap();
  for (const [script, args] of [[decisions, ["--help"]], [decisions, ["apply", "--help"]], [decisions, ["apply", "-h", "--title", "x"]],
    [scope, ["--help"]], [guard, ["--help"]]]) {
    const out = run(process.execPath, [script, ...args], { cwd: hp }).stdout;
    assert.ok(out.length > 0 && !out.startsWith("{"), `${path.basename(script)} ${args.join(" ")} 应只打印用法`);
  }
  for (const [script, args] of [[decisions, ["apply", "--titel", "x"]], [decisions, ["apply", "--title"]], [decisions, ["frob"]],
    [scope, ["--overvew"]], [guard, ["advance", "--force"]]]) {
    run(process.execPath, [script, ...args], { cwd: hp, expected: 2 });
  }
  assert.deepEqual(snap(), before8, "--help 与不认识的参数都不应改动 PROJECT、HEAD、synced 或写提交说明文件");

  // 9. 联动命中:按规则触发行中的反引号路径列出本次范围(已提交与工作区)命中的规则;没有路径可比的列入 rules_not_checked
  const lk = createRepo(recent10);
  const noCatalog = json(lk, scope);
  assert.deepEqual(noCatalog.linkage, { recognized: false, reason: "linkage_file_missing" });
  fs.mkdirSync(path.join(lk, "一致性机制"));
  fs.writeFileSync(path.join(lk, "一致性机制", "文件联动目录.md"), [
    "# 文件联动目录", "", "## 项目联动关系", "",
    "### 报名规则变化 → 对外说明", "", "**触发**:`docs/报名规则.md` 变化。", "**动作**:核对 `public/报名说明.md`。", "",
    "### 素材目录变化 → 对账", "", "**触发**:`assets/` 下的文件变化。", "**动作**:对账 manifest。", "",
    "### 研究问题调整 → 全书", "", "**触发**:研究问题调整,或出现 `.docx`、`v*` 这类文件。", "**动作**:检查各章。", "",
    "## 格式", "", "```", "### 规则名", "", "**触发**:`示例/路径.md`", "```", "",
  ].join("\n"));
  fs.mkdirSync(path.join(lk, "docs"));
  fs.writeFileSync(path.join(lk, "docs", "报名规则.md"), "容量 50\n");
  git(lk, "add", "-A");
  git(lk, "commit", "-qm", "已提交的改动");
  fs.mkdirSync(path.join(lk, "assets"));
  fs.writeFileSync(path.join(lk, "assets", "logo.txt"), "未跟踪\n");
  const hits = json(lk, scope).linkage;
  assert.deepEqual(hits.rules_hit, [
    { rule: "报名规则变化 → 对外说明", files: ["docs/报名规则.md"] },
    { rule: "素材目录变化 → 对账", files: ["assets/"] }, // 未跟踪目录整体列出,仍按目录命中
  ]);
  assert.deepEqual(hits.rules_not_checked, ["研究问题调整 → 全书"]);
  assert.equal(json(lk, scope, ["--overview"]).linkage, undefined);
  fs.writeFileSync(path.join(lk, "一致性机制", "文件联动目录.md"), "# 文件联动目录\n\n改了报名规则要看对外说明。\n");
  assert.equal(json(lk, scope).linkage.reason, "no_rule_with_trigger_line");
  // 触发跨行、通配、反斜杠、Windows 换行都能认出路径;路径之外还有文字条件而没命中的,列入 rules_not_checked;
  // 带路径的限定语(「`a.md` 中的资格变化」)不算文字条件
  fs.writeFileSync(path.join(lk, "一致性机制", "文件联动目录.md"), [
    "## 项目联动关系", "",
    "### 多行", "", "**触发**:", "- `docs/报名规则.md`", "- `public/`", "", "**动作**:看。", "",
    "### 通配", "", "**触发**:`chapters/*.md` 或 `**/*.csv` 变化。", "**动作**:看。", "",
    "### 反斜杠", "", "**触发**:`assets\\logo.txt` 变化。", "**动作**:看。", "",
    "### 限定", "", "**触发**:`docs/报名规则.md` 中的报名资格变化。", "**动作**:看。", "",
    "### 混合", "", "**触发**:`data/` 变化,或新增顶层目录。", "**动作**:看。", "",
  ].join("\r\n"));
  fs.mkdirSync(path.join(lk, "chapters"));
  fs.writeFileSync(path.join(lk, "chapters", "01.md"), "一\n");
  fs.mkdirSync(path.join(lk, "raw", "2026"), { recursive: true });
  fs.writeFileSync(path.join(lk, "raw", "2026", "t.csv"), "a,b\n");
  git(lk, "add", "-A");
  const mixed = json(lk, scope).linkage;
  assert.deepEqual(mixed.rules_hit.map((h) => h.rule), ["多行", "通配", "反斜杠", "限定"]);
  assert.deepEqual(mixed.rules_hit.find((h) => h.rule === "通配").files, ["chapters/01.md", "raw/2026/t.csv"]);
  assert.deepEqual(mixed.rules_not_checked, ["混合"]);

  // 10. 决策脚本的边界:认不出的内容不删、HEAD 不在分支上不迁出、Windows 换行、只改两个小节、选项值检查、PROJECT 缺失
  const dz = createRepo(recent10);
  const projectFile = path.join(dz, "PROJECT.md");
  setPending(dz, ["1. 2026-09-25 · 决策 11:用编号列表写的决策", "   - 决定:不能被悄悄删掉。"]);
  let refusedApply = json(dz, decisions, ["apply", "--title", "t"], 1);
  assert.equal(refusedApply.applied, false);
  assert.ok(refusedApply.problems.some((x) => x.includes("认不出")), JSON.stringify(refusedApply.problems));
  assert.match(fs.readFileSync(projectFile, "utf8"), /不能被悄悄删掉/, "unrecognized pending content must survive a refused apply");
  setPending(dz, [entry(11, "报名容量改为 80")]);
  git(dz, "checkout", "-q", "--detach");
  refusedApply = json(dz, decisions, ["apply", "--title", "t"], 1);
  assert.ok(refusedApply.problems.some((x) => x.includes("detached")), JSON.stringify(refusedApply.problems));
  git(dz, "checkout", "-q", "main");
  const crlf = project([entry(11, "报名容量改为 80")], recent10).replace("> 说明放在这里。", "段落一\n\n\n\n段落二").replace(/\n/g, "\r\n");
  fs.writeFileSync(projectFile, crlf);
  plan = json(dz, decisions, ["plan"]);
  assert.deepEqual(plan.added, ["- 2026-09-25:报名容量改为 80(决策 11)"], "no stray \\r in titles");
  assert.ok(!plan.body.includes("\r"));
  json(dz, decisions, ["apply", "--title", "t"]);
  const after = fs.readFileSync(projectFile, "utf8");
  assert.ok(!/[^\r]\n/.test(after), "keeps the file's CRLF line endings");
  assert.match(after, /段落一\r\n\r\n\r\n\r\n段落二/, "lines outside the two sections are left untouched");
  for (const bad of [["--limit", "abc"], ["--limit", "0"], ["--supersede", "12-3"]]) {
    assert.match(json(dz, decisions, ["plan", ...bad], 2).error, /invalid_value/);
  }
  assert.deepEqual(json(dz, decisions, ["plan", "--partial", "12：11"]).problems, [], "full-width colon is accepted");
  fs.renameSync(projectFile, `${projectFile}.bak`);
  assert.equal(json(dz, decisions, ["plan"], 1).error, "project_missing");
  fs.renameSync(`${projectFile}.bak`, projectFile);
  // 没有要迁出的决策时 apply 只写提交说明文件,不改 PROJECT(每次提交都用它写说明)
  git(dz, "add", "-A");
  git(dz, "commit", "-qm", "迁出后");
  const untouched = fs.readFileSync(projectFile, "utf8");
  const msgOnly = json(dz, decisions, ["apply", "--title", "只改文档", "--intro", "说明段", "--trailer", "Co-Authored-By: 测试 <t@example.invalid>"]);
  assert.equal(msgOnly.applied, true);
  assert.equal(fs.readFileSync(projectFile, "utf8"), untouched, "apply without pending decisions must not touch PROJECT");
  assert.equal(fs.readFileSync(msgOnly.message_file, "utf8"), "只改文档\n\n说明段\n\nCo-Authored-By: 测试 <t@example.invalid>\n");
  assert.equal(git(dz, "status", "--porcelain"), "");
  // 推翻 / 部分调整已不在「最近决策」里、但 git 中有全文的决策:可以,正文加 trailer;两处都没有的报错
  const old = createRepo(recent10);
  git(old, "commit", "-q", "--allow-empty", "-m", "旧决策", "-m", "决策 3 · 2026-09-03 · 旧三\n\nDecision: 3");
  setPending(old, [entry(11, "推翻旧三")]);
  plan = json(old, decisions, ["plan", "--supersede", "11:3", "--partial", "11:4"]);
  assert.deepEqual(plan.problems, []);
  assert.match(plan.body, /Supersedes: 3\nAdjusts: 4 by 11/);
  assert.match(json(old, decisions, ["plan", "--supersede", "11:99"]).problems.join(), /都没有决策 99/);

  // 11. 范围脚本的边界:特殊文件名与改名、读不了的未跟踪文件、指向目录的符号链接、嵌套仓库;被 reset 放弃的检查点不再算
  const sz = createRepo(recent10);
  const odd = process.platform === "win32" ? "单'引号.md" : "q\"uote.md"; // Windows 文件名不能含双引号
  for (const name of ["a b.md", odd, "中文 名.md"]) fs.writeFileSync(path.join(sz, name), "x\n");
  git(sz, "add", "-A");
  git(sz, "commit", "-qm", "特殊文件名");
  git(sz, "mv", "a b.md", "c d.md");
  fs.appendFileSync(path.join(sz, odd), "y\n");
  run("git", ["init", "-q", path.join(sz, "nested")]);
  fs.writeFileSync(path.join(sz, "nested", "a.txt"), "n\n");
  if (process.platform !== "win32") {
    fs.symlinkSync(sz, path.join(sz, "link-to-dir"));
    fs.writeFileSync(path.join(sz, "secret.txt"), "s\n");
    fs.chmodSync(path.join(sz, "secret.txt"), 0o000);
  }
  const st = json(sz, scope);
  assert.deepEqual(st.committed_since_base.map((x) => x.path).sort(), ["a b.md", odd, "中文 名.md"].sort());
  assert.deepEqual(st.worktree.staged, [{ status: "R", path: "c d.md", from: "a b.md", added: 0, deleted: 0 }]);
  assert.deepEqual(st.worktree.unstaged.map((x) => [x.path, x.added]), [[odd, 1]]);
  const nested = st.worktree.untracked.find((x) => x.path === "nested/");
  assert.equal(nested.nested_repo, true);
  assert.deepEqual(nested.sample, ["a.txt"]);
  if (process.platform !== "win32") {
    fs.chmodSync(path.join(sz, "secret.txt"), 0o644);
    assert.equal(st.worktree.untracked.find((x) => x.path === "link-to-dir").symlink, true);
    const secret = st.worktree.untracked.find((x) => x.path === "secret.txt");
    assert.ok(secret.unreadable || process.getuid() === 0, JSON.stringify(secret)); // root 读得了
  }
  const ab = createRepo(recent10);
  git(ab, "switch", "-q", "-c", "agent/废弃");
  fs.writeFileSync(path.join(ab, "草稿.md"), "x\n");
  git(ab, "add", "-A");
  git(ab, "commit", "-qm", "检查点", "-m", "Task: 旧任务");
  git(ab, "reset", "-q", "--hard", "main");
  assert.equal(json(ab, scope, ["--overview"]).current_branch_state.task, null, "a checkpoint reset away is not the current task");
  assert.equal(json(ab, decisions, ["plan"]).branch_mode.task, "agent/废弃");

  // 12. --commit 必须带标题(没有标题时提交说明的第一段会被当成标题);迁出决策时标题末尾的〔决策 N〕由脚本补上
  const tt = createRepo([]);
  setPending(tt, [entry(1, "第一条")]);
  const ttBefore = { head: git(tt, "rev-parse", "HEAD"), project: fs.readFileSync(path.join(tt, "PROJECT.md"), "utf8") };
  const ttNoTitle = json(tt, decisions, ["apply", "--commit"], 2);
  assert.equal(ttNoTitle.error, "title_required");
  assert.equal(ttNoTitle.committed, false);
  assert.equal(json(tt, decisions, ["apply", "--commit", "--title", "   "], 2).error, "title_required", "a blank title is no title");
  assert.equal(git(tt, "rev-parse", "HEAD"), ttBefore.head, "no commit without a title");
  assert.equal(fs.readFileSync(path.join(tt, "PROJECT.md"), "utf8"), ttBefore.project, "PROJECT is untouched when the title is missing");
  const ttTagged = json(tt, decisions, ["apply", "--commit", "--title", "记下第一条"]);
  assert.equal(ttTagged.committed, true);
  assert.equal(ttTagged.title, "记下第一条〔决策 1〕");
  assert.equal(git(tt, "log", "-1", "--format=%s"), "记下第一条〔决策 1〕", "the script appends the decision tag");
  setPending(tt, [entry(2, "第二条")]);
  json(tt, decisions, ["apply", "--commit", "--title", "记下第二条〔决策 2〕"]);
  assert.equal(git(tt, "log", "-1", "--format=%s"), "记下第二条〔决策 2〕", "a tag already in the title is not repeated");
  setPending(tt, [entry(3, "第三条"), entry(4, "第四条")]);
  json(tt, decisions, ["apply", "--commit", "--title", "记下两条〔决策 3〕"]);
  assert.equal(git(tt, "log", "-1", "--format=%s"), "记下两条〔决策 3/4〕", "a wrong tag is replaced with the script's");
  fs.writeFileSync(path.join(tt, "a.md"), "x\n");
  git(tt, "add", "a.md");
  json(tt, decisions, ["apply", "--commit", "--title", "只是改文件"]);
  assert.equal(git(tt, "log", "-1", "--format=%s"), "只是改文件", "no decision migrated, the title is kept as written");

  // 13. 范围脚本的人读摘要、默认模式也给「待提交」、三类条目都有 status;整理线索:表格行、代码块、分隔线不算重复行,
  // `_manifest.md` 不算没被引用,PROJECT「总体状态」自上次变小以来涨得多、本次只增未删时给 growth
  const gr = createRepo([]);
  const statusRows = (from, n) => Array.from({ length: n }, (_, i) => `- 状态 ${from + i}:${"进展记录".repeat(25)}`).join("\n");
  const withStatus = (rows) => project([], []).replace("## 关键决策", `## 二、总体状态\n\n${rows}\n\n## 关键决策`);
  const commitAll = (dir, msg, date) => { git(dir, "add", "-A"); run("git", ["commit", "-qm", msg], { cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }); };
  fs.writeFileSync(path.join(gr, "PROJECT.md"), withStatus(statusRows(0, 40)));
  commitAll(gr, "状态写长了", "2026-10-01T10:00:00");
  fs.writeFileSync(path.join(gr, "PROJECT.md"), withStatus(statusRows(0, 8)));
  commitAll(gr, "整理状态", "2026-10-05T10:00:00");
  fs.writeFileSync(path.join(gr, "PROJECT.md"), withStatus(statusRows(0, 30)));
  commitAll(gr, "又加了状态", "2026-10-06T10:00:00");
  git(gr, "update-ref", "refs/pck/synced", "HEAD");
  fs.writeFileSync(path.join(gr, "PROJECT.md"), withStatus(statusRows(0, 50)));
  setPending(gr, [entry(7, "新的决策")]);
  const table = ["| 列一 | 列二 |", "|------|------|", ...Array.from({ length: 6 }, () => "| 相同的单元格内容 | 相同的单元格内容 |")];
  const fenced = ["```", ...Array.from({ length: 6 }, () => "    重复的代码行内容很长"), "```"];
  const prose = Array.from({ length: 5 }, () => "这一句正文重复了五次之多。");
  fs.writeFileSync(path.join(gr, "说明.md"), [...table, "", ...fenced, "", ...Array.from({ length: 6 }, () => "---"), "", ...prose, ""].join("\n"));
  fs.mkdirSync(path.join(gr, "素材"));
  fs.writeFileSync(path.join(gr, "素材", "_manifest.md"), "# 素材清单\n");
  const grOut = json(gr, scope);
  assert.ok(Array.isArray(grOut.summary) && /^分支 main\(主线\)/.test(grOut.summary[0]), JSON.stringify(grOut.summary));
  assert.ok(grOut.summary.some((l) => /「待提交」1 条:决策 7/.test(l)), JSON.stringify(grOut.summary));
  assert.deepEqual(grOut.pending_decisions, ["2026-09-25 · 决策 7:新的决策"], "默认模式也给「待提交」");
  assert.ok(grOut.worktree.untracked.every((u) => u.status === "?"), "未跟踪条目也有 status");
  assert.deepEqual(grOut.hints.repeated_lines.map((r) => r.line), ["这一句正文重复了五次之多。"], "表格行、代码块、分隔线不算重复行");
  assert.ok(!(grOut.hints.unreferenced_docs || []).includes("素材/_manifest.md"), "_manifest.md 不算没被引用");
  const g = grOut.hints.growth.find((x) => x.file === "PROJECT.md");
  assert.equal(g.section, "总体状态");
  assert.equal(g.last_trim, "2026-10-05");
  assert.equal(g.changes_since_trim, 1);
  assert.ok(g.chars > g.chars_after_last_trim + 3000, JSON.stringify(g));
  assert.equal(g.only_added_this_time, true);
  // 本次删了一行:不再是只增未删;本次在变小:不给
  fs.writeFileSync(path.join(gr, "PROJECT.md"), withStatus(statusRows(1, 49)));
  assert.equal(json(gr, scope).hints.growth.find((x) => x.file === "PROJECT.md").only_added_this_time, false);
  fs.writeFileSync(path.join(gr, "PROJECT.md"), withStatus(statusRows(0, 20)));
  assert.equal((json(gr, scope).hints.growth || []).length, 0, "本次在变小时不给");


  // 提交被钩子拒绝：精确保留已部分暂存的 PROJECT、其他文件和待提交原文，从子目录也可重试。
  const retry = createRepo([]);
  const pf = path.join(retry, "PROJECT.md");
  const hdir = path.join(retry, ".git", "accept-hooks");
  fs.mkdirSync(hdir);
  const hfile = path.join(hdir, "pre-commit");
  fs.writeFileSync(hfile, "#!/bin/sh\nexit 1\n", {mode:0o755});
  git(retry, "config", "core.hooksPath", hdir);
  fs.mkdirSync(path.join(retry, "docs"));
  fs.writeFileSync(path.join(retry,"docs","a.md"), "先暂存");
  fs.writeFileSync(pf, "# 部分暂存\n" + project([], []));
  git(retry, "add", "PROJECT.md", "docs/a.md");
  fs.appendFileSync(path.join(retry,"docs","a.md"), "再编辑");
  setPending(retry, [entry(1, "重试", ["  - 理由:唯一的原因不能丢。"])]);
  const previousText = fs.readFileSync(pf), previousIndex = git(retry, "ls-files", "--stage");
  const tryCommit = ["apply", "--commit", "--title", "提交重试"];
  const failed = json(retry, decisions, tryCommit, 1);
  assert.equal(failed.committed, false);
  assert.equal(failed.project_restored, true, JSON.stringify(failed));
  assert.deepEqual(fs.readFileSync(pf), previousText);
  assert.equal(git(retry,"ls-files","--stage"), previousIndex);
  assert.equal(fs.readFileSync(path.join(retry,"docs","a.md"),"utf8"), "先暂存再编辑");
  assert.match(fs.readFileSync(failed.message_file, "utf8"), /唯一的原因不能丢/);
  fs.unlinkSync(hfile);
  const saved = json(path.join(retry,"docs"),decisions,tryCommit);
  assert.equal(saved.check.ok,true);
  assert.deepEqual(saved.check.checked_numbers,[1]);
  assert.match(git(retry,"log","-1","--format=%B"),/唯一的原因不能丢。\n\nDecision: 1/);
  assert.equal(git(retry,"show","HEAD:docs/a.md"),"先暂存");
  assert.equal(git(retry,"rev-parse","refs/pck/synced"),git(retry,"rev-parse","HEAD~1"));
  // 拒绝时钩子另有修改，不得回滚覆盖，也不得因重试覆盖仅存的说明。
  setPending(retry,[entry(2,"保留编辑",["  - 理由:第二份唯一原文。"])]);
  fs.writeFileSync(hfile,"#!/bin/sh\necho extra >> PROJECT.md\nexit 1\n",{mode:0o755});
  const edited = json(retry,decisions,tryCommit,1);
  assert.equal(edited.project_restored,false);
  assert.match(fs.readFileSync(pf,"utf8"),/extra/);
  fs.unlinkSync(hfile);
  const protectedMsg = fs.readFileSync(edited.message_file,"utf8");
  assert.match(protectedMsg,/第二份唯一原文/);
  assert.equal(json(retry,decisions,tryCommit,1).error,"unfinished_migration");
  assert.equal(fs.readFileSync(edited.message_file,"utf8"),protectedMsg);

  // 完整回滚后，修改编号、修正 lint 或撤回决策都是合法操作；不需要手工清除脚本状态。
  const revise = createRepo([]);
  const lock = path.join(revise, ".git", "index.lock");
  const afterRollbackState = path.join(revise, ".git", "pck-decision-state.json");
  setPending(revise,[entry(4,"准备改号")]);
  fs.writeFileSync(lock,"模拟其他进程占用索引");
  const addFailed = json(revise,decisions,tryCommit,1);
  assert.equal(addFailed.project_restored,true,JSON.stringify(addFailed));
  assert.equal(fs.readFileSync(lock,"utf8"),"模拟其他进程占用索引");
  fs.unlinkSync(lock);
  assert.equal(JSON.parse(fs.readFileSync(afterRollbackState,"utf8")).prepared,undefined);
  setPending(revise,[entry(5,"已改号")]);
  const renumbered = json(revise,decisions,tryCommit);
  assert.deepEqual(renumbered.check.checked_numbers,[5]);
  assert.match(git(revise,"log","-1","--format=%B"),/^Decision: 5$/m);
  assert.doesNotMatch(git(revise,"log","-1","--format=%B"),/Decision: 4/);
  const noPending = createRepo([]);
  const noFile = path.join(noPending,"PROJECT.md");
  const noHook = path.join(noPending,".git","reject");
  fs.mkdirSync(noHook);
  git(noPending,"config","core.hooksPath",noHook);
  fs.writeFileSync(path.join(noHook,"pre-commit"),"#!/bin/sh\nexit 1\n",{mode:0o755});
  const noFailure = json(noPending,decisions,tryCommit,1);
  assert.equal(noFailure.project_restored,true,JSON.stringify(noFailure));
  fs.unlinkSync(path.join(noHook,"pre-commit"));
  fs.writeFileSync(noFile,"# 修正格式\n"+fs.readFileSync(noFile,"utf8"));
  git(noPending,"add","PROJECT.md");
  assert.equal(json(noPending,decisions,tryCommit).committed,true);

  // 同一提交上 apply 写完说明但尚未提交，不应允许下一次空迁出覆盖说明。
  const interrupted = createRepo([]);
  setPending(interrupted,[entry(1,"中断后原文")]);
  const partial = json(interrupted,decisions,["apply","--title","先准备"]);
  assert.equal(json(interrupted,decisions,tryCommit,1).error,"unfinished_migration");
  assert.match(fs.readFileSync(partial.message_file,"utf8"),/中断后原文/);
  // 兼容历史上没有日期的决策正文。
  const legacy = createRepo([]);
  git(legacy,"commit","--allow-empty","-qm","旧记录","-m","决策 7 ·  · 兼容旧标题\n\nDecision: 7");
  assert.equal(json(legacy,decisions,["regen"]).regenerated,true);
  assert.match(fs.readFileSync(path.join(legacy,"PROJECT.md"),"utf8"),/兼容旧标题\(决策 7\)/);

  // 未跟踪目录在概览层保持折叠；匹配层要看到里面的真实文件，不能把被忽略的素材带入。
  const links = createRepo([]);
  const linkDir = path.join(links,"一致性机制");
  fs.mkdirSync(linkDir);
  const rule = (name,trigger) => ["### "+name,"","**触发**:"+trigger+" 变化。","**动作**:核对文档。",""].join("\n");
  fs.writeFileSync(path.join(linkDir,"文件联动目录.md"),[
    "# 测试",rule("通配","`chapters/*.md`"),rule("精确","`chapters/新章.md`"),
    rule("忽略项","`chapters/ignored.md`"),rule("点文件","`docs/spec.md` 或 `.gitignore`"),
    rule("无扩展名","`a.md` 或 `Makefile`"),rule("许可","`LICENSE`"),
    rule("歧义","`a.md` 或 `v*`")].join("\n"));
  fs.mkdirSync(path.join(links,"chapters"));
  for (const f of ["chapters/新章.md","chapters/ignored.md","Makefile","LICENSE"]) fs.writeFileSync(path.join(links,f),"text");
  fs.writeFileSync(path.join(links,".gitignore"),"chapters/ignored.md\n");
  const preview = json(links,scope);
  assert.deepEqual(preview.linkage.rules_hit.map(x=>x.rule),["通配","精确","点文件","无扩展名","许可"]);
  assert.deepEqual(preview.linkage.rules_hit[0].files,["chapters/新章.md"]);
  assert.deepEqual(preview.linkage.rules_not_checked,["歧义"]);
  assert(preview.worktree.untracked.some(x=>x.path==="chapters/" && x.directory));
  assert(!preview.worktree.untracked.some(x=>x.path==="chapters/新章.md"));

  // Git blob 用 LF，磁盘用 CRLF。已收尾的大幅增长不能反复提醒。
  const growthRepo=createRepo([]);
  git(growthRepo,"config","core.autocrlf","true");
  const ag=path.join(growthRepo,"AGENTS.md");
  for(const n of [1,600]){
    fs.writeFileSync(ag, "已有规则一行\r\n".repeat(n));
    git(growthRepo,"add","AGENTS.md");git(growthRepo,"commit","-qm","规则 "+n);
  }
  git(growthRepo,"update-ref","refs/pck/synced","HEAD");
  assert.equal(json(growthRepo,scope).hints?.growth,undefined);

  // 14. 可能已不成立的条目,只列不改:「总体状态」里 30 天没动过的行(新提交、未提交的不算)、PROJECT 里指向不存在路径的链接与反引号路径
  // (有效路径、网址、锚点、命令、ref、通配、占位符不算)、触发路径对不上任何文件的联动规则;都没有时不给 hints
  const ex = createRepo([]);
  const exProject = (status, entries) => fs.writeFileSync(path.join(ex, "PROJECT.md"),
    project([], []).replace("## 关键决策", `## 二、总体状态\n\n${status.join("\n")}\n\n## 阅读入口\n\n${entries.join("\n")}\n\n## 关键决策`));
  const exRule = (name, trigger) => [`### ${name}`, "", `**触发**:${trigger}`, "**动作**:核对。", ""];
  const exLinkage = (...rules) => fs.writeFileSync(path.join(ex, "一致性机制", "文件联动目录.md"), ["# 文件联动目录", "", "## 项目联动关系", "", ...rules.flat()].join("\n"));
  fs.mkdirSync(path.join(ex, "docs", "子目录"), { recursive: true });
  fs.mkdirSync(path.join(ex, "一致性机制"));
  fs.writeFileSync(path.join(ex, "docs", "a.md"), "a\n");
  fs.writeFileSync(path.join(ex, "docs", "子目录", "b c.md"), "b\n");
  const validEntries = ["- 见 [a](docs/a.md)、[b](docs/%E5%AD%90%E7%9B%AE%E5%BD%95/b%20c.md#节)、[官网](https://example.invalid/x)、[本页](#二总体状态)",
    "- 目录 `docs/子目录/`、文件 `docs/a.md`、`./docs/a.md:3`,命令 `git log --grep=决策`、`refs/pck/synced`、`docs/*.md`、`docs/<名字>.md`"];
  const validRules = [exRule("文档", "`docs/a.md` 变化。"), exRule("通配", "`docs/*.md` 变化。"), exRule("子目录", "`docs/子目录/` 变化。"), exRule("纯文字", "新增顶层目录。")];
  exProject(["- 当前:刚写的状态"], validEntries);
  exLinkage(...validRules);
  git(ex, "add", "-A");
  git(ex, "commit", "-qm", "有效的入口");
  assert.equal(json(ex, scope).hints, undefined, "都不成立时不给 hints");
  exProject(["- 当前:刚写的状态", "- 旧状态:六十天前写的"], validEntries);
  commitAll(ex, "旧状态", `${Math.floor(Date.now() / 1000) - 60 * 86400} +0000`);
  exProject(["- 当前:刚写的状态", "- 旧状态:六十天前写的", "- 未提交的状态"],
    [...validEntries, "- [坏链接](docs/没有.md#节)、[不是目录](docs/a.md/)、`docs/丢失.md`、`docs/子目录/没有/`"]);
  exLinkage(...validRules, exRule("旧目录 → 对账", "`legacy/` 或 `old/gone.md` 变化。"));
  const exHints = json(ex, scope).hints;
  assert.deepEqual(exHints.stale_status.map((x) => x.line), ["- 旧状态:六十天前写的"], JSON.stringify(exHints));
  assert.ok(exHints.stale_status[0].days >= 60, JSON.stringify(exHints.stale_status));
  assert.deepEqual(exHints.broken_entries, ["docs/没有.md", "docs/a.md/", "docs/丢失.md", "docs/子目录/没有/"]);
  assert.deepEqual(exHints.stale_linkage, ["旧目录 → 对账"]);
  git(ex, "rm", "-q", "--cached", "PROJECT.md");
  git(ex, "commit", "-qm", "不再跟踪 PROJECT");
  assert.equal(json(ex, scope).hints.stale_status, undefined, "PROJECT 未跟踪时不给,也不报错");

  console.log("wrapup scripts tests passed");
} finally {
  for (const dir of fixtures) fs.rmSync(dir, { recursive: true, force: true });
}
