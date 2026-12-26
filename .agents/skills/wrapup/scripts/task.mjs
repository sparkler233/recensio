#!/usr/bin/env node
// 一致性机制 version: 2026-12-26
// 并行的机械部分:开工、同步主线、并进主线、收工。只做 Git 操作并报告结果,JSON 格式;要判断的事留给模型与用户。
// 三条不变式:主线只前进,每一步都经过检查;交接写在分支上;不动别人的东西。满足它们,其余怎么做由 Harness 与用户决定,
// 本脚本只是便捷工具。存在未收工的任务分支就是在并行,全部收工即回到单线程。需要 Git 2.38 及以上,版本不够时拦下并说明。
// 用法(--help 只打印本段说明,不做任何改动;不认识的参数报错且不执行):
//   node task.mjs start <分支> [--goal "目标"] [--task "任务名"] [--path 目录] [--trailer "K: V"]
//       从主线建分支和 worktree(默认放在主 worktree 旁的「<仓库名>.worktrees/」下);给了 --goal 或 --task 时提交一个只带 `Task:`(与「目标:」)的空检查点,记下任务名与目标。
//       输出新会话该在哪里打开和一句开场白。任务名默认用分支名,可以是中文
//   node task.mjs start --here --goal "目标" [--task "任务名"]
//       宿主已建好分支和 worktree 时,在其中只写检查点
//       两种写法都会报出新目录里看不到的东西(not_in_worktree):主线所在目录没提交的改动、只在那里有的被忽略文件
//   node task.mjs sync [--continue | --abort]
//       在本分支上把主线 merge 进来(已跟踪文件须没有未提交改动)。合并干净时由脚本提交;PROJECT.md「最近决策」一段是按 git 生成的,
//       那里的冲突由脚本处理并重新生成;其余冲突留给模型(冲突块 ||||||| 之后是原文),解决并 git add 后用 --continue,--abort 放弃
//   node task.mjs land
//       用户说「并进主线」时运行。已跟踪文件有未提交的改动时,先自动提交为检查点;再同步主线;
//       然后提示走合并版 wrapup(decisions.mjs --land),或者(已走过合并版 wrapup、之后主线新增的改动与本分支不相关时)直接完成合并
//   node task.mjs land --finish
//       合并版 wrapup 提交之后运行:做一个合并提交(第一父提交是主线、第二父提交是本分支),把主线快进到它并推进 synced,本分支随之前进。
//       主线又前进了、或主线所在目录里没提交的改动与这次合并改到同一批文件时拒绝,不改动任何东西;改的是别的文件时照常完成,那些改动原样留着
//   node task.mjs land <分支> | land --abort
//       在主线所在目录里把一条分支并进来(不进那条分支的目录,它的会话已经不在时也能用;没有分支名的 worktree 可以给提交号)。
//       先查再动:主线所在目录有已暂存的改动、或没提交的改动与这条分支改到同一批文件时拒绝。然后开始合并、停在提交之前:
//       没有冲突就照主线 wrapup 收尾(范围里已含并进来的改动),decisions.mjs apply --commit 的那次提交就是合并提交,之后照常推进 synced;
//       有冲突时在这里解决后 git add 再收尾,或用 land --abort 撤销、交回那条分支的会话先 sync
//   sync 与 land 都会先看一件事:合并要新写进目录的文件里,目录中已经有、又不在 Git 里的(多半是被 .gitignore 忽略的本地文件)。
//       Git 合并时会直接用新来的那份盖掉它,原来的找不回,所以拦下并列出;内容相同的不拦
//   node task.mjs close <分支> [--abandon] [--discard-ignored]
//       收工:分支的改动已全部进主线、worktree 没有未提交改动时,删 worktree 和分支。还有未进主线的改动时拒绝,
//       列出会丢掉的提交与「待提交」决策;经用户确认放弃后加 --abandon。须在别的 worktree 中运行。
//       被 .gitignore 忽略、又只在这个 worktree 里有的文件不在 Git 里,删了找不回:拦下并列出,处理好或确认不要后加 --discard-ignored
//       (依赖与缓存目录、主目录同一位置有相同内容的不算)。
//       宿主归档会话后 worktree 可能已脱离分支(detached):只有一个停在该分支末端、且 Git 记录证明它来自这条分支时,才一并删除。
//       默认的「<仓库名>.worktrees/」目录空了就一并删掉。已进主线、没检出的分支(catchup 概览的 merged_branches)也用它删
// 退出码:0 完成或只是报告状态;1 执行出错;2 用法错误;3 被拦下(blocked,附原因)

import process from "node:process";
import { readSynced, writeSynced } from "./synced-ref.mjs";
import path from "node:path";
import { existsSync, lstatSync, readFileSync, rmdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { readFileSync as readText, writeFileSync } from "node:fs";
import { gitIn, gitAtLeast, findCheckpoint, taskLines, pendingDecisions, projectBody, leadingComments } from "./checkpoints.mjs";
import { LINKAGE, parseLinkage, ruleHits } from "./linkage.mjs";

const emit = (v, code = 0) => { process.stdout.write(JSON.stringify(v) + "\n"); process.exit(code); };
const usage = (msg) => emit({ status: "error", error: msg, hint: "node task.mjs --help 查看用法;未做任何改动" }, 2);
const argv = process.argv.slice(2);
if (!argv.length || argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(leadingComments(readFileSync(fileURLToPath(import.meta.url), "utf8")));
  process.exit(0);
}

// 参数:子命令、位置参数、带值选项、开关
const [cmd, ...rest] = argv;
const SPEC = {
  start: { values: ["--goal", "--task", "--path", "--trailer"], flags: ["--here"] },
  sync: { values: [], flags: ["--continue", "--abort"] },
  land: { values: [], flags: ["--finish", "--abort"] },
  close: { values: [], flags: ["--abandon", "--discard-ignored"] },
};
if (!SPEC[cmd]) usage(`unknown_command: ${cmd}`);
const opt = { trailer: [] }, pos = [];
for (let i = 0; i < rest.length; i += 1) {
  const a = rest[i];
  if (SPEC[cmd].values.includes(a)) {
    if (rest[i + 1] === undefined) usage(`missing_value: ${a}`);
    const k = a.slice(2);
    if (k === "trailer") opt.trailer.push(rest[i + 1]); else opt[k] = rest[i + 1];
    i += 1;
  } else if (SPEC[cmd].flags.includes(a)) opt[a.slice(2)] = true;
  else if (a.startsWith("-")) usage(`unknown_option: ${a}`);
  else pos.push(a);
}

const cwd = process.cwd();
const top = gitIn(cwd)(["rev-parse", "--show-toplevel"]);
if (top.status !== 0) emit({ status: "error", error: "not_a_git_repository" }, 1);
const root = top.out.trim();
const git = gitIn(root);
const ok = (args) => { const r = git(args); return r.status === 0 ? r.out : null; };
const lines = (s) => (s || "").split("\n").filter(Boolean);
const canonical = (ok(["config", "--get", "projectConsistency.canonicalBranch"]) || "").trim();
const current = (ok(["symbolic-ref", "--quiet", "--short", "HEAD"]) || "").trim();
const canonicalRef = `refs/heads/${canonical}`;
const merging = () => git(["rev-parse", "-q", "--verify", "MERGE_HEAD"]).status === 0;
const dirtyTracked = () => lines(ok(["status", "--porcelain", "--untracked-files=no"]));
const unresolved = () => lines(ok(["diff", "--name-only", "--diff-filter=U"]));
const blocked = (blockers, extra = {}) => emit({ status: "blocked", command: cmd, canonical_branch: canonical || null, current_branch: current || null, blockers, ...extra }, 3);
// 同步用到 Git 2.35 的冲突格式(zdiff3),试合并用到 2.38 的 merge-tree --write-tree;版本不够时在这里说明,不让后面的命令以看不懂的错误失败
const gitVersion = (ok(["version"]) || "").trim();
if (gitAtLeast(gitVersion, 2, 38) === false) blocked(["git_older_than_2.38"], { git: gitVersion, next: "并行脚本需要 Git 2.38 及以上:升级 Git 后再运行" });
if (!canonical) blocked(["canonical_unconfigured"]);

function worktrees() {
  const list = [];
  let wt = null;
  for (const l of lines(ok(["worktree", "list", "--porcelain"]))) {
    if (l.startsWith("worktree ")) { wt = { path: l.slice(9), branch: null, head: null, detached: false }; list.push(wt); }
    else if (l.startsWith("HEAD ") && wt) wt.head = l.slice(5);
    else if (l.startsWith("branch refs/heads/") && wt) wt.branch = l.slice(18);
    else if (l === "detached" && wt) wt.detached = true;
  }
  return list;
}
// 任务分支:有主线没有的提交,或检出在某个 worktree 中;不含主线
function taskBranches() {
  const unmerged = lines(ok(["branch", "--no-merged", canonicalRef, "--format=%(refname:short)"]));
  return [...new Set([...unmerged, ...worktrees().map((w) => w.branch).filter(Boolean)])].filter((b) => b !== canonical).sort();
}
// 从 from 到 to 新增的文件里,dir 中已经有、又不在 Git 里的。Git 把被忽略的文件当作可以覆盖,合并时直接换成新来的那份,
// 原来的不在 Git 里,找不回;没被忽略的未跟踪文件 Git 自己会拒绝,这里一并报出,说法更清楚。内容与新来的相同的不算。
// from 是 dir 现在所在的提交,或它与 to 的共同起点(dir 的分支自己也有的文件已被跟踪,会被排除)
function wouldOverwrite(dir, from, to) {
  const g = gitIn(dir), split = (r) => (r.status === 0 ? r.out : "").split("\0").filter(Boolean);
  const onDisk = (f) => { try { return lstatSync(path.join(dir, f)); } catch { return null; } };
  const present = split(g(["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", from, to, "--"])).filter(onDisk);
  const tracked = new Set();
  for (let i = 0; i < present.length; i += 200) for (const f of split(g(["--literal-pathspecs", "ls-files", "-z", "--", ...present.slice(i, i + 200)]))) tracked.add(f);
  return present.filter((f) => {
    if (tracked.has(f)) return false;
    if (!onDisk(f).isFile()) return true;
    const mine = g(["hash-object", "--", f]), theirs = g(["rev-parse", "-q", "--verify", `${to}:${f}`]);
    return !(mine.status === 0 && theirs.status === 0 && mine.out.trim() === theirs.out.trim());
  });
}
const OVERWRITE_NEXT = "这些文件在该目录里有、不在 Git 里,合并会用新来的同名文件盖掉,盖掉后找不回:要保留的先挪开或改名,确认不要的删掉,拿不准的请用户决定;处理后重新运行";
function guardOverwrite(dir, from, to) {
  const files = wouldOverwrite(dir, from, to);
  if (files.length) blocked(["would_overwrite_untracked"], { worktree: dir, files: files.slice(0, 20), total: files.length, next: OVERWRITE_NEXT });
}
// 同步主线会新写进本目录的文件:主线自共同起点以来新增的
const guardSync = () => { const base = (ok(["merge-base", "HEAD", canonicalRef]) || "").trim(); if (base) guardOverwrite(root, base, canonicalRef); };

// 提交说明经 stdin 传给 git,不经 shell 拼接
const commitWith = (message, cwdFor, extra = []) => gitIn(cwdFor)(["commit", "-q", ...extra, "-F", "-"], { input: message });

// worktree 里被忽略、又只在那里有的文件,按最上层目录归类;读不出清单时返回 null。
// 不算的:装依赖或运行时自动生成的目录,符号链接(删的只是链接),主目录同一位置有相同内容的
const REGENERATED = new Set(["node_modules", ".venv", "__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache", ".DS_Store", "Thumbs.db"]);
const COMPARE_LIMIT = 100 * 1024 * 1024; // 更大的文件不逐字节比较,当作只在那里有
function ignoredOnlyHere(dir, mainDir) {
  const r = gitIn(dir)(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]);
  if (r.status !== 0) return null;
  const spare = (file) => {
    try {
      const here = path.join(dir, file), there = path.join(mainDir, file), a = lstatSync(here);
      if (a.isSymbolicLink()) return true;
      const b = lstatSync(there);
      return a.isFile() && b.isFile() && a.size === b.size && a.size <= COMPARE_LIMIT && readFileSync(here).equals(readFileSync(there));
    } catch { return false; }
  };
  const groups = new Map();
  for (const file of r.out.split("\0").filter(Boolean)) {
    const parts = file.split("/");
    if (parts.some((x) => REGENERATED.has(x)) || spare(file)) continue;
    const key = parts.length > 1 ? `${parts[0]}/` : file;
    const g = groups.get(key) || { path: key, files: 0, examples: [] };
    g.files += 1;
    if (g.examples.length < 3) g.examples.push(file);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
}

// 新 worktree 从主线已提交的内容起步:主线所在目录里没提交的改动、只在那里有的被忽略文件,那边看不到。
// 只报出来,要不要先提交、要不要指给对方路径,由派活的一方定
function unseenFrom(here) {
  const all = worktrees(), mainDir = (all.find((w) => w.branch === canonical) || all[0]).path;
  if (!existsSync(mainDir) || path.resolve(mainDir) === path.resolve(here)) return null;
  const st = gitIn(mainDir)(["status", "--porcelain", "--untracked-files=normal", "-z"]);
  const uncommitted = [];
  if (st.status === 0) { const e = st.out.split("\0").filter(Boolean); for (let i = 0; i < e.length; i += 1) { uncommitted.push(e[i].slice(3)); if (/^[RC]/.test(e[i])) i += 1; } }
  const ignored = ignoredOnlyHere(mainDir, here) || [];
  if (!uncommitted.length && !ignored.length) return null;
  return { main_worktree: mainDir,
    ...(uncommitted.length ? { uncommitted: uncommitted.slice(0, 20), uncommitted_total: uncommitted.length } : {}),
    ...(ignored.length ? { ignored_only_in_main: ignored.slice(0, 20) } : {}),
    note: "新的工作目录从主线已提交的内容起步,这些在主线所在目录里有、那边看不到:任务用得上时,先在主线收尾提交,或在派活时写明到哪里读" };
}

// ---------- start ----------
if (cmd === "start") {
  const goal = (opt.goal || "").trim();
  if (opt.here && !goal) usage("--here 只写检查点,需要 --goal");
  let branch, where;
  if (opt.here) {
    if (pos.length) usage("--here 不带分支名");
    if (!current || current === canonical) blocked([current ? "on_canonical" : "detached_head"]);
    const prev = findCheckpoint(root, "Task", `refs/heads/${current}`);
    if (prev) blocked(["already_started"], { task: prev.value, checkpoint: prev.commit.slice(0, 12) });
    branch = current; where = root;
  } else {
    if (pos.length !== 1) usage("start 需要一个分支名");
    branch = pos[0];
    if (git(["check-ref-format", "--branch", branch]).status !== 0) usage(`invalid_branch_name: ${branch}`);
    if (ok(["rev-parse", "--verify", "-q", `refs/heads/${branch}`])) blocked(["branch_exists"], { branch });
    const main = worktrees()[0].path;
    where = path.resolve(opt.path || path.join(path.dirname(main), `${path.basename(main)}.worktrees`, branch.replace(/\//g, "-")));
    if (existsSync(where)) blocked(["path_exists"], { worktree: where });
    const add = git(["worktree", "add", "-q", "-b", branch, where, canonicalRef]);
    if (add.status !== 0) emit({ status: "error", error: add.err || "git worktree add failed", branch, worktree: where }, 1);
  }
  const task = (opt.task || branch).trim();
  let checkpoint = null;
  if (goal || opt.task) {
    const message = [`开工:${task}`, ...(goal ? [`目标:${goal}`] : []), [`Task: ${task}`, ...opt.trailer].join("\n")].join("\n\n") + "\n";
    const c = commitWith(message, where, ["--allow-empty"]);
    if (c.status !== 0) emit({ status: "error", error: c.err || "git commit failed", branch, worktree: where }, 1);
    checkpoint = (gitIn(where)(["rev-parse", "--short=12", "HEAD"]).out || "").trim();
  }
  emit({
    status: "started", branch, task, worktree: where, checkpoint, created_worktree: !opt.here,
    ...(unseenFrom(where) ? { not_in_worktree: unseenFrom(where) } : {}),
    opening: `这是「${task}」的工作目录(分支 ${branch})。先运行 catchup 再开始${goal ? `;目标:${goal}` : ""}。`,
    next: opt.here ? "在本会话中按目标开始工作" : `在 ${where} 打开一个新会话,把 opening 作为第一句话发给它`,
  });
}

// ---------- 同步 ----------
const conflictNext = (then) => `冲突块中 ||||||| 之后是原文:按两边意图解决后 git add,再运行 task.mjs sync --continue${then};放弃用 task.mjs sync --abort`;
const PROJECT = "PROJECT.md";
const decisionsScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "decisions.mjs");

// PROJECT.md「最近决策」一段按 git 生成:冲突块全部落在这一段时,两边的行合在一起,提交后由 decisions.mjs regen 重新生成
function resolveRecent() {
  const file = path.join(root, PROJECT);
  let text;
  try { text = readText(file, "utf8"); } catch { return false; }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const rows = text.split(/\r?\n/);
  const start = rows.findIndex((l) => /^#{2,6}\s*最近决策/.test(l));
  if (start < 0) return false;
  let end = rows.findIndex((l, i) => i > start && /^#{1,6}\s/.test(l));
  if (end < 0) end = rows.length;
  const out = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (!rows[i].startsWith("<<<<<<< ")) { out.push(rows[i]); continue; }
    const close = rows.findIndex((l, k) => k > i && l.startsWith(">>>>>>> "));
    if (i < start || close < 0 || close >= end) return false;
    const block = rows.slice(i + 1, close);
    const baseAt = block.findIndex((l) => l.startsWith("||||||| ")), mid = block.indexOf("=======");
    if (mid < 0) return false;
    const ours = block.slice(0, baseAt >= 0 && baseAt < mid ? baseAt : mid), theirs = block.slice(mid + 1);
    for (const l of [...theirs, ...ours]) if (!out.includes(l) || !l.trim()) out.push(l);
    i = close;
  }
  writeFileSync(file, out.join(eol));
  return git(["add", "--", PROJECT]).status === 0;
}

// 同步后按 git 历史重新生成「最近决策」;有变化就并进刚才的同步提交
function regenRecent() {
  const r = spawnSync(process.execPath, [decisionsScript, "regen"], { cwd: root, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return false;
  if (git(["diff", "--quiet", "--", PROJECT]).status === 0) return false;
  return git(["add", "--", PROJECT]).status === 0 && git(["commit", "-q", "--amend", "--no-edit"]).status === 0;
}

function finishMerge() {
  const r = git(["commit", "-q", "--no-edit"]);
  if (r.status !== 0) return { status: "error", error: r.err || "git commit failed" };
  return { status: "synced", commit: (ok(["rev-parse", "--short=12", "HEAD"]) || "").trim(), behind: 0, recent_regenerated: regenRecent() };
}

// 把主线 merge 进本分支;返回 up_to_date / synced / conflict / error
function syncCore() {
  const behind = Number((ok(["rev-list", "--count", `HEAD..${canonicalRef}`]) || "0").trim()) || 0;
  if (!behind) return { status: "up_to_date", behind: 0 };
  const base = (ok(["merge-base", "HEAD", canonicalRef]) || "").trim();
  const subjects = lines(ok(["log", "--first-parent", "--format=%s", `${base}..${canonicalRef}`]));
  const shown = subjects.slice(0, 10).map((x) => `- ${x}`).concat(subjects.length > 10 ? [`- 等共 ${subjects.length} 项`] : []);
  const head = (ok(["rev-parse", "--short=12", canonicalRef]) || "").trim();
  const m = git(["-c", "merge.conflictStyle=zdiff3", "merge", "-q", "-m", `同步主线:合并 ${canonical}(${head})到 ${current}`, "-m", `主线新增:\n${shown.join("\n")}`, canonicalRef]);
  const extra = { merged: head, canonical_commits: subjects.slice(0, 10) };
  if (m.status === 0) return { ...extra, status: "synced", commit: (ok(["rev-parse", "--short=12", "HEAD"]) || "").trim(), behind: 0, recent_regenerated: regenRecent() };
  let conflicts = unresolved();
  const autoResolved = conflicts.includes(PROJECT) && resolveRecent() ? [`${PROJECT}「最近决策」`] : [];
  conflicts = unresolved();
  if (merging() && !conflicts.length) return { ...extra, ...finishMerge(), auto_resolved: autoResolved };
  if (conflicts.length && merging()) return { ...extra, status: "conflict", conflicts, auto_resolved: autoResolved };
  return { status: "error", error: m.err || m.out.trim() || `git merge exited ${m.status}`, merge_in_progress: merging() };
}

if (cmd === "sync") {
  if (pos.length) usage("sync 不带分支名:在本分支的 worktree 中运行");
  if (!current || current === canonical) blocked([current ? "on_canonical" : "detached_head"]);
  if (opt.abort) {
    if (!merging()) emit({ status: "nothing_to_abort" });
    const r = git(["merge", "--abort"]);
    emit(r.status === 0 ? { status: "aborted" } : { status: "error", error: r.err }, r.status === 0 ? 0 : 1);
  }
  if (opt.continue) {
    if (!merging()) emit({ status: "nothing_to_continue" });
    const left = unresolved();
    if (left.length) emit({ status: "conflict", conflicts: left, next: conflictNext("") });
    const r = finishMerge();
    emit(r, r.status === "error" ? 1 : 0);
  }
  if (merging()) blocked(["merge_in_progress"], { next: "有进行中的合并:解决后用 task.mjs sync --continue,或用 --abort 放弃" });
  const dirty = dirtyTracked();
  if (dirty.length) blocked(["dirty_worktree"], { files: dirty.slice(0, 20), next: "已跟踪文件有未提交改动:先做检查点(wrapup),再同步" });
  guardSync();
  const r = syncCore();
  emit(r.status === "conflict" ? { ...r, next: conflictNext("") } : r, r.status === "error" ? 1 : 0);
}

// ---------- 并进主线 ----------
// 合并版 wrapup 的提交带 `Land-Checked: <主线提交>`。从 HEAD 沿 first-parent 跳过同步提交,找到最近一个这样的提交,且它还没进主线
function checked() {
  for (const row of lines(ok(["log", "--first-parent", "-n", "50", "--format=%H%x1f%s%x1f%(trailers:key=Land-Checked,valueonly,separator=%x2C)", "HEAD"]))) {
    const [h, subject, against] = row.split("\x1f");
    if (subject.startsWith("同步主线:")) continue;
    if (!against || !against.trim() || git(["merge-base", "--is-ancestor", h, canonicalRef]).status === 0) return null;
    return { commit: h, against: against.trim(), subject };
  }
  return null;
}

const projectAt = (rev) => { const r = git(["show", `${rev}:${PROJECT}`]); return r.status === 0 ? projectBody(r.out) : null; };

// 检查之后主线新增的改动与本分支是否相关:文件交集(PROJECT.md 只比人写的部分)、主线一侧命中联动规则
function relation(against, mine) {
  const now = (ok(["rev-parse", canonicalRef]) || "").trim();
  if (now === against || git(["merge-base", "--is-ancestor", now, against]).status === 0) return { related: false, canonical_changed: [], overlap: [], rules: [] };
  const names = (a, b) => lines(ok(["diff", "--name-only", "--no-renames", a, b, "--"])).filter((f) => f !== PROJECT);
  const theirs = names(against, now), ours = names(against, mine);
  const b0 = projectAt(against), bt = projectAt(now), bo = projectAt(mine);
  if (bt !== b0) theirs.push(PROJECT);
  if (bo !== b0) ours.push(PROJECT);
  const overlap = theirs.filter((f) => ours.includes(f));
  let rules = [];
  try { const l = parseLinkage(readText(path.join(root, LINKAGE), "utf8"), LINKAGE); if (l.recognized) rules = ruleHits(l, theirs).map((x) => x.rule); } catch {}
  return { related: overlap.length > 0 || rules.length > 0, canonical_changed: theirs.slice(0, 50), overlap, rules };
}

// 别的任务分支还在进行:有主线没有的提交(只有开工检查点也算),或 worktree 里有未提交改动;已并进主线还没收工的不算
function otherTaskBranches() {
  const wtOf = Object.fromEntries(worktrees().filter((w) => w.branch).map((w) => [w.branch, w.path]));
  return taskBranches().filter((b) => {
    if (b === current) return false;
    if (git(["merge-base", "--is-ancestor", `refs/heads/${b}`, canonicalRef]).status !== 0) return true;
    const p = wtOf[b];
    return Boolean(p && existsSync(p) && lines(gitIn(p)(["status", "--porcelain"]).out).length);
  });
}

const MOVED = "主线刚被别人推进,主线没有改动:运行 task.mjs land 重新同步";

// 做合并提交,快进主线,推进 synced,本分支随之前进。任何一步前的检查不通过都不改动东西。
// 主线与本分支的位置在这里各读一次,之后只用这两个值:合并提交的内容整份取自本分支,主线这时若已有本分支没同步过的提交,
// 照做就会用旧内容盖掉别人刚并进来的文件(提交还在历史里,文件却没了),所以读到之后要再核对一次
function finishLanding(ck, recheckSkipped) {
  const syncedBefore = readSynced(root);
  if (syncedBefore.blockers.length) blocked(syncedBefore.blockers);
  const tip = (ok(["rev-parse", canonicalRef]) || "").trim();
  if (syncedBefore.commit && git(["merge-base", "--is-ancestor", syncedBefore.commit, tip]).status !== 0) blocked(["synced_not_ancestor"]);
  const head = (ok(["rev-parse", "HEAD"]) || "").trim();
  if (!tip || !head || git(["merge-base", "--is-ancestor", tip, head]).status !== 0) blocked(["canonical_moved"], { next: MOVED });
  // 主线所在目录:没提交的改动与这次合并改到同一批文件时拦下;改的是别的文件时快进不会碰它们,照常进行
  const mainWt = worktrees().find((w) => w.branch === canonical);
  const there = mainWt && existsSync(mainWt.path) ? mainWt.path : null;
  let kept = [];
  if (there) {
    const z = (args) => { const r = gitIn(there)(args); return r.status === 0 ? r.out.split("\0").filter(Boolean) : null; };
    const dirty = z(["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"]);
    const incoming = z(["diff", "--name-only", "--no-renames", "-z", tip, head, "--"]);
    const busy = gitIn(there)(["rev-parse", "-q", "--verify", "MERGE_HEAD"]).status === 0;
    const overlap = dirty && incoming ? dirty.filter((f) => incoming.includes(f)) : null;
    if (busy || !overlap || overlap.length) blocked(["canonical_worktree_dirty"], { worktree: there, files: (overlap && overlap.length ? overlap : dirty || []).slice(0, 20),
      next: busy || !overlap ? "主线所在目录有进行中的合并或读不出状态,主线没有改动:请用户处理后,再运行 task.mjs land --finish"
        : "主线所在目录里这些文件有未提交的改动,这次合并也改了它们,主线没有改动:请主线上的会话先收尾(提交),或由用户处理(提交或放弃)后,再运行 task.mjs land --finish" });
    guardOverwrite(there, tip, head);
    kept = dirty;
  }
  const message = `${ck.subject}\n\n合并 ${current} 到 ${canonical}:本分支的检查与决策全文见第二父提交。\n`;
  const tree = (ok(["rev-parse", `${head}^{tree}`]) || "").trim();
  const m = git(["commit-tree", tree, "-p", tip, "-p", head, "-F", "-"], { input: message });
  if (m.status !== 0) emit({ status: "error", error: m.err || "git commit-tree failed" }, 1);
  const landed = m.out.trim();
  if (there) {
    const f = gitIn(there)(["merge", "--ff-only", "-q", landed]);
    if (f.status !== 0) {
      if ((ok(["rev-parse", canonicalRef]) || "").trim() !== tip) blocked(["canonical_moved"], { next: MOVED });
      emit({ status: "error", error: f.err || "git merge --ff-only failed", worktree: there }, 1);
    }
  } else {
    const u = git(["update-ref", canonicalRef, landed, tip]);
    if (u.status !== 0) blocked(["canonical_moved"], { next: MOVED });
  }
  // 主线已前进;本分支随之前进(内容相同,不改文件)
  const own = git(["merge", "--ff-only", "-q", landed]);
  // synced 只会落后、不会超前:主线推进之后再推进它
  const updated = writeSynced(root, syncedBefore, landed, canonicalRef, landed);
  const synced = updated.ok ? "advanced" : `not_advanced:${updated.reason}`;
  const others = otherTaskBranches();
  emit({
    status: "landed", canonical_branch: canonical, commit: landed.slice(0, 12), checked: ck.commit.slice(0, 12), recheck_skipped: recheckSkipped,
    branch_advanced: own.status === 0, synced, other_task_branches: others,
    ...(kept.length ? { canonical_worktree_uncommitted: kept.slice(0, 20), canonical_worktree_note: "主线所在目录里这些未提交的改动原样留着,这次合并没有碰它们" } : {}),
    note: others.length ? "主线已前进,其他任务分支下一轮开始时按相关性收到提示" : "已没有别的任务分支在并行:可以回到主线单线程工作,或留在本分支继续",
  });
}

// 在主线所在目录里并入一条分支:真正的合并,停在提交之前,由照主线做的 wrapup 提交
function landFromCanonical() {
  if (opt.finish) usage("在主线所在目录并入分支不用 --finish:合并后照主线 wrapup,那次提交就是合并提交");
  if (opt.abort) {
    if (pos.length) usage("land --abort 不带分支名");
    if (!merging()) emit({ status: "nothing_to_abort" });
    const r = git(["merge", "--abort"]);
    emit(r.status === 0 ? { status: "aborted" } : { status: "error", error: r.err }, r.status === 0 ? 0 : 1);
  }
  if (pos.length !== 1) usage("在主线所在目录并入分支:land <分支>");
  const name = pos[0], isBranch = Boolean(ok(["rev-parse", "--verify", "-q", `refs/heads/${name}^{commit}`]));
  const target = isBranch ? `refs/heads/${name}` : name;
  const head = (ok(["rev-parse", "--verify", "-q", `${target}^{commit}`]) || "").trim();
  if (!head || name === canonical) blocked([head ? "is_canonical" : "branch_missing"], { branch: name });
  if (merging()) blocked(["merge_in_progress"], { next: "有进行中的合并:解决冲突并 git add 后照主线 wrapup 收尾,或用 task.mjs land --abort 撤销" });
  if (git(["merge-base", "--is-ancestor", head, "HEAD"]).status === 0) emit({ status: "nothing_to_land", branch: name, next: "这条分支没有主线之外的改动,不需要合并" });
  const base = (ok(["merge-base", "HEAD", head]) || "").trim();
  if (!base) blocked(["no_merge_base"], { branch: name });
  const z = (args) => (ok(args) || "").split("\0").filter(Boolean);
  const staged = z(["diff", "--cached", "--name-only", "--no-renames", "-z"]);
  const incoming = z(["diff", "--name-only", "--no-renames", "-z", base, head, "--"]);
  const overlap = z(["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"]).filter((f) => incoming.includes(f));
  if (staged.length || overlap.length) blocked(["canonical_worktree_dirty"], { files: (overlap.length ? overlap : staged).slice(0, 20),
    next: "主线所在目录有已暂存的改动,或没提交的改动与这条分支改到同一批文件:先照常 wrapup 提交,再运行 task.mjs land <分支>" });
  guardOverwrite(root, base, head);
  // 那条分支的目录里还有没提交的改动时,它们不在这次合并里:报出来,由合并的一方判断
  const wt = isBranch ? worktrees().find((w) => w.branch === name) : null;
  const left = wt && existsSync(wt.path) ? lines(gitIn(wt.path)(["status", "--porcelain"]).out).length : 0;
  const m = git(["-c", "merge.conflictStyle=zdiff3", "merge", "--no-ff", "--no-commit", "-q", target]);
  let conflicts = unresolved();
  const autoResolved = conflicts.includes(PROJECT) && resolveRecent() ? [`${PROJECT}「最近决策」`] : [];
  conflicts = unresolved();
  if (!merging()) emit({ status: "error", error: m.err || m.out.trim() || `git merge exited ${m.status}`, branch: name }, 1);
  const task = findCheckpoint(root, "Task", target);
  emit({
    status: conflicts.length ? "conflict" : "merging", branch: name, head: head.slice(0, 12), ...(task ? { task: task.value } : {}),
    ...(conflicts.length ? { conflicts } : {}), ...(autoResolved.length ? { auto_resolved: autoResolved } : {}),
    incoming_pending_decisions: pendingDecisions(root, head),
    ...(left ? { branch_worktree_uncommitted: left, branch_worktree: wt.path, branch_note: "那条分支的目录里还有没提交的改动,不在这次合并里" } : {}),
    next: `${conflicts.length ? "冲突块中 ||||||| 之后是原文:按两边意图解决后 git add;该由那条分支自己处理时用 task.mjs land --abort 撤销,请它的会话先 task.mjs sync。解决后," : "合并已开始、还没提交:"}照主线 wrapup 收尾(范围里已含并进来的改动:检查联动、更新 PROJECT 状态与阅读入口,「待提交」里并进来的决策一起迁出),decisions.mjs apply --commit 的那次提交就是合并提交,之后照常推进 synced;放弃用 task.mjs land --abort`,
  });
}

if (cmd === "land") {
  if (current && current === canonical && (pos.length || opt.abort)) landFromCanonical();
  if (opt.abort) usage("land --abort 只用于在主线所在目录里开始的合并;分支上放弃同步用 task.mjs sync --abort");
  if (pos.length) usage("在分支自己的目录里 land 不带分支名;带分支名的写法在主线所在目录里运行");
  if (!current || current === canonical) blocked([current ? "on_canonical" : "detached_head"], { next: "主线自己的改动照常 wrapup;要在这里并入某条分支,运行 task.mjs land <分支>" });
  if (merging()) blocked(["merge_in_progress"], { next: "有进行中的合并:解决冲突后运行 task.mjs sync --continue,再运行 task.mjs land" });
  if (opt.finish) {
    if (dirtyTracked().length) blocked(["dirty_worktree"], { next: "有未提交的改动:运行 task.mjs land(会先把它们提交为检查点)" });
    if (git(["merge-base", "--is-ancestor", canonicalRef, "HEAD"]).status !== 0) blocked(["canonical_moved"], { next: "主线又前进了:运行 task.mjs land 重新同步" });
    const ck = checked();
    if (!ck) blocked(["not_checked"], { next: "还没有走合并版 wrapup:按 wrapup 收尾,decisions.mjs 加 --land,提交后再运行 task.mjs land --finish" });
    const rel = relation(ck.against, ck.commit);
    if (rel.related) blocked(["recheck_needed"], { ...rel, next: "检查之后主线新增的改动与本分支相关:重新走合并版 wrapup(--land),再运行 task.mjs land --finish" });
    finishLanding(ck, ck.against !== (ok(["rev-parse", canonicalRef]) || "").trim());
  }
  guardSync();
  // 1. 未提交的改动自动提交为检查点:沿用上一个检查点的任务名与三行
  let autoCheckpoint = null;
  const dirty = dirtyTracked();
  if (dirty.length) {
    const prev = findCheckpoint(root, "Task", `refs/heads/${current}`);
    const task = prev ? prev.value : current;
    const carried = prev ? taskLines(ok(["log", "-1", "--format=%B", prev.commit])) : [];
    const message = ["合并前检查点:提交未提交的改动", ...(carried.length ? [carried.join("\n")] : []), `Task: ${task}`].join("\n\n") + "\n";
    const c = commitWith(message, root, ["-a"]);
    if (c.status !== 0) emit({ status: "error", error: c.err || "git commit failed" }, 1);
    autoCheckpoint = { commit: (ok(["rev-parse", "--short=12", "HEAD"]) || "").trim(), files: dirty.length };
  }
  const untracked = lines(ok(["ls-files", "--others", "--exclude-standard"])).slice(0, 20);
  const base = { auto_checkpoint: autoCheckpoint, ...(untracked.length ? { untracked, untracked_note: "未跟踪文件没有自动提交:合并版 wrapup 时判断是否纳入" } : {}) };
  // 2. 同步主线
  const s = syncCore();
  if (s.status === "error") emit({ ...base, sync: s, status: "error" }, 1);
  if (s.status === "conflict") emit({ ...base, status: "conflict", sync: s, conflicts: s.conflicts, next: conflictNext(",再运行 task.mjs land") });
  if (git(["diff", "--quiet", canonicalRef, "HEAD", "--"]).status === 0) emit({ ...base, sync: s, status: "nothing_to_land", next: "本分支没有主线之外的改动,不需要合并" });
  // 3. 已检查过、之后主线新增的改动不相关(同步干净):直接完成合并;否则走合并版 wrapup
  const ck = checked();
  if (ck && !untracked.length) {
    const rel = relation(ck.against, ck.commit);
    if (!rel.related) finishLanding(ck, true);
    emit({ ...base, sync: s, status: "needs_wrapup", reason: "recheck", relation: rel,
      next: "检查之后主线新增的改动与本分支相关:重新走合并版 wrapup(decisions.mjs 加 --land),提交后运行 task.mjs land --finish" });
  }
  emit({ ...base, sync: s, status: "needs_wrapup", reason: ck ? "untracked_files" : "first_check",
    next: "按 wrapup 合并模式收尾:照主线的做法检查联动、更新 PROJECT 状态与阅读入口;「待提交」有决策时先 decisions.mjs plan --land,按输出的 next 处理;分支上不等确认,直接 decisions.mjs apply --land --commit --title \"<标题>\",再运行 task.mjs land --finish" });
}

// ---------- close ----------
// 脱离分支的 worktree 是不是这条分支留下的。停在同一个提交不算证据:别的会话的目录也可能碰巧停在这里。
// 在分支上提交或合并时,Git 在 worktree 的 HEAD 与分支两边的 reflog 各记一条相同的记录(提交、时间、说明都一样);
// 最近一次让 HEAD 到达现在位置的那条,分支那边也有,才算。没有 reflog 或对不上就当作不是,留着不删
function cameFrom(w, ref) {
  const log = (dir, name) => lines(gitIn(dir)(["log", "-g", "--date=raw", "--format=%H%x1f%gd%x1f%gs", name]).out).map((l) => {
    const [hash, at = "", subject] = l.split("\x1f");
    return { hash, key: [hash, at.slice(at.lastIndexOf("@")), subject].join(" ") };
  });
  const own = log(w.path, "HEAD");
  const arrived = own.find((e, i) => e.hash !== own[i + 1]?.hash);
  return Boolean(arrived) && log(root, ref).some((e) => e.key === arrived.key);
}

if (cmd === "close") {
  if (pos.length !== 1) usage("close 需要一个分支名");
  const branch = pos[0], ref = `refs/heads/${branch}`;
  if (branch === canonical) blocked(["is_canonical"], { branch });
  const head = (ok(["rev-parse", "--verify", "-q", `${ref}^{commit}`]) || "").trim();
  if (!head) blocked(["branch_missing"], { branch });
  if (current === branch) blocked(["run_from_other_worktree"], { branch, next: "在主线或别的 worktree 中运行 close" });
  const all = worktrees();
  // 宿主归档会话后留下的 worktree 脱离了分支:停在分支末端的只有一个、且确实来自这条分支才认;不是主 worktree,也不是运行本命令的这个
  const loose = all.slice(1).filter((w) => w.detached && w.head === head && path.resolve(w.path) !== path.resolve(root));
  const wt = all.find((w) => w.branch === branch) || (loose.length === 1 && cameFrom(loose[0], ref) ? loose[0] : null);
  const base = (ok(["merge-base", canonicalRef, ref]) || "").trim();
  const unintegrated = base ? git(["diff", "--quiet", base, ref, "--"]).status !== 0 : true;
  let dropped = null;
  if (unintegrated) {
    const pending = pendingDecisions(root, ref);
    dropped = { commits: lines(ok(["log", "--first-parent", "--format=%h %s", `${canonicalRef}..${ref}`])).slice(0, 20), pending_decisions: pending };
    if (!opt.abandon) emit({ status: "not_integrated", branch, ...dropped,
      next: "还有未进主线的改动:要保留,就在该分支的会话里说「并进主线」;经用户确认放弃后,加 --abandon 再运行" });
  }
  let ignored = [];
  if (wt && existsSync(wt.path)) {
    // 用户可能设置了不显示未跟踪文件,这里明确要求列出;读不出状态时不当作干净
    const st = gitIn(wt.path)(["status", "--porcelain", "--untracked-files=normal"]);
    if (st.status !== 0) emit({ status: "error", error: st.err || "git status failed", branch, worktree: wt.path }, 1);
    const dirty = lines(st.out);
    if (dirty.length) blocked(["worktree_dirty"], { branch, worktree: wt.path, files: dirty.slice(0, 20), next: "该 worktree 有未提交的改动或未跟踪文件:先让任务会话提交,或由用户决定丢弃,再收工" });
    ignored = ignoredOnlyHere(wt.path, all[0].path);
    if (!ignored) emit({ status: "error", error: "git ls-files failed: 列不出被忽略的文件,没有删除", branch, worktree: wt.path }, 1);
    if (ignored.length && !opt["discard-ignored"]) blocked(["ignored_files_only_here"], { branch, worktree: wt.path, ignored_only_here: ignored.slice(0, 20),
      next: "这些文件不在 Git 里,只在这个 worktree 里有,删了找不回:看得出能重新生成的(构建产物、缓存)可以不要;原稿、素材或拿不准的,先拷到主目录同一位置,或请用户决定。都处理好后加 --discard-ignored 再运行" });
  }
  // 目录已经不在时,只清掉它自己的登记;不用 worktree prune,那会连带清掉别的暂时离线的目录
  if (wt) {
    const r = git(["worktree", "remove", wt.path]);
    if (r.status !== 0) emit({ status: "error", error: r.err || "git worktree remove failed", branch, worktree: wt.path }, 1);
  }
  // 默认放在主 worktree 旁的「<仓库名>.worktrees/」下:最后一个收工后,这个目录空了就删掉,不留空壳
  const parent = wt ? path.dirname(path.resolve(wt.path)) : null;
  if (parent && parent === path.resolve(path.dirname(all[0].path), `${path.basename(all[0].path)}.worktrees`)) { try { rmdirSync(parent); } catch {} }
  const d = git(["branch", "-D", branch]);
  if (d.status !== 0) emit({ status: "error", error: d.err || "git branch -D failed", branch }, 1);
  const left = taskBranches();
  emit({
    status: "closed", branch, head, abandoned: Boolean(unintegrated), ...(dropped ? { dropped } : {}),
    worktree_removed: wt ? wt.path : null, ...(wt && wt.detached ? { worktree_was_detached: true } : {}),
    ...(ignored.length ? { discarded_ignored: ignored.slice(0, 20) } : {}),
    ...(!wt && loose.length ? { detached_worktrees_left: loose.map((w) => w.path), note_detached: loose.length > 1
      ? "有几个脱离分支的 worktree 都停在这个分支末端,分不清是哪一个,没有删"
      : "有一个脱离分支的 worktree 停在同一个提交,但没有记录说明它来自这条分支,没有删:可能是别的会话的,要删先看里面的内容" } : {}),
    remaining_task_branches: left,
    note: left.length ? "仍有任务分支在并行" : "已没有任务分支,回到单线程",
    recover: `误删时,在 git gc 之前可用 git branch ${branch} ${head.slice(0, 12)} 找回分支`,
  });
}
