#!/usr/bin/env node
// 一致性机制 version: 2026-12-26
// 并进主线与收工不丢文件的回归测试:
// 1. 别的分支恰好在「核对完主线」与「快进主线」之间并进来:后完成的一方要么被拦下重来,要么两边的文件都在,不能用旧内容盖掉对方;
// 2. 收工只删确实属于这条分支的 worktree,不凭提交号相同去认;没进 Git 又只在那里有的文件先拦下;
// 3. 并进主线与同步主线不盖掉目录里不在 Git 里的同名文件。
// 交错用预加载模块包住子进程里的 spawnSync 实现,不依赖 shell,Windows 上同样能跑。

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const S = (name) => path.join(kitRoot, ".agents", "skills", "wrapup", "scripts", name);
const temps = [];
const temp = (name) => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), name))); temps.push(d, `${d}.worktrees`); return d; };

function run(command, args, cwd, expected = 0, env = process.env) {
  const r = spawnSync(command, args, { cwd, encoding: "utf8", windowsHide: true, env });
  if (expected !== null) assert.equal(r.status, expected, `${command} ${args.join(" ")} exited ${r.status}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}
const git = (cwd, ...args) => run("git", args, cwd);
const task = (cwd, args, expected = 0) => JSON.parse(run(process.execPath, [S("task.mjs"), ...args], cwd, expected));
const write = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const native = (p) => (p ? path.resolve(p) : p);
const inMain = (repo, file) => git(repo, "ls-tree", "-r", "--name-only", "main").split("\n").includes(file);

function init(name, ignore = "") {
  const repo = temp(name);
  run("git", ["init", "-q", "-b", "main", repo]);
  for (const [k, v] of [["user.name", "Fixture"], ["user.email", "fixture@example.invalid"], ["core.autocrlf", "false"], ["projectConsistency.canonicalBranch", "main"]]) git(repo, "config", k, v);
  write(repo, "PROJECT.md", "# 测试\n\n## 二、总体状态\n\n进行中\n\n## 关键决策\n\n### 待提交\n\n(暂无)\n\n### 最近决策\n\n(暂无)\n");
  if (ignore) write(repo, ".gitignore", ignore);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  git(repo, "update-ref", "refs/pck/synced", "HEAD");
  return repo;
}
// 开一条分支、加一个文件、走完合并版收尾,停在 land --finish 之前
function ready(repo, name) {
  const wt = native(task(repo, ["start", `task/${name}`]).worktree);
  write(wt, `${name}.md`, `${name}\n`);
  git(wt, "add", "-A");
  assert.equal(task(wt, ["land"]).status, "needs_wrapup");
  run(process.execPath, [S("decisions.mjs"), "apply", "--land", "--commit", "--title", `并入 ${name}`], wt);
  return wt;
}

try {
  // ---------- 1. 两条分支几乎同时并进主线 ----------
  // 预加载模块:甲的脚本第一次跑完符合 PCK_AFTER 的 git 命令后,先让乙完整地并进主线,再放甲继续
  const shimDir = temp("pck-shim-");
  const shim = path.join(shimDir, "interleave.cjs");
  fs.writeFileSync(shim, `
const cp = require("node:child_process"), real = cp.spawnSync;
let done = false;
cp.spawnSync = (cmd, args, opts) => {
  const r = real(cmd, args, opts);
  if (!done && cmd === "git" && args.join(" ").includes(process.env.PCK_AFTER)) {
    done = true;
    const other = real(process.execPath, [process.env.PCK_TASK, "land", "--finish"], { cwd: process.env.PCK_OTHER, encoding: "utf8" });
    require("node:fs").writeFileSync(process.env.PCK_RESULT, other.stdout);
  }
  return r;
};
require("node:module").syncBuiltinESMExports();
`);
  for (const [label, after] of [
    ["甲核对过主线之后、固定合并的父提交之前", "merge-base --is-ancestor refs/heads/main HEAD"],
    ["甲做好合并提交之后、快进主线之前", "commit-tree"],
  ]) {
    const repo = init("pck-race-");
    const a = ready(repo, "red"), b = ready(repo, "blue");
    const result = path.join(shimDir, `${after.slice(0, 6)}.json`);
    const env = { ...process.env, PCK_AFTER: after, PCK_OTHER: b, PCK_TASK: S("task.mjs"), PCK_RESULT: result };
    const first = JSON.parse(run(process.execPath, ["--require", shim, S("task.mjs"), "land", "--finish"], a, null, env));
    assert.equal(JSON.parse(fs.readFileSync(result, "utf8")).status, "landed", `${label}:乙应当已并进主线`);
    assert.equal(inMain(repo, "blue.md"), true, `${label}:乙的文件不能从主线上消失`);
    assert.equal(first.status, "blocked", `${label}:甲不能拿旧主线的内容完成合并`);
    assert.equal(first.blockers[0], "canonical_moved");
    assert.match(first.next, /task\.mjs land/);
    assert.equal(inMain(repo, "red.md"), false);
    // 照提示重来一次,两边都在
    assert.equal(task(a, ["land"]).status, "landed");
    for (const f of ["red.md", "blue.md"]) assert.equal(inMain(repo, f), true, `${label}:重来之后 ${f} 在主线上`);
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.equal(git(repo, "rev-parse", "refs/pck/synced"), git(repo, "rev-parse", "main"));
  }

  // ---------- 2. 收工不误删 ----------
  const repo = init("pck-close-", ["*.pdf", "_drafts/", "node_modules/", ".env", "字体", ""].join("\n"));
  const beside = (name) => path.join(`${repo}.worktrees`, name);

  // 无关的 worktree 碰巧停在同一个提交:只关分支,不动它
  git(repo, "branch", "done");
  const stranger = beside("无关");
  git(repo, "worktree", "add", "-q", "--detach", stranger, "done");
  write(stranger, "合同.pdf", "只有这一份");
  const cd = task(repo, ["close", "done"]);
  assert.equal(cd.status, "closed");
  assert.equal(cd.worktree_removed, null, "没有它来自这条分支的记录,不删");
  assert.deepEqual(cd.detached_worktrees_left.map(native), [stranger]);
  assert.match(cd.note_detached, /没有删/);
  assert.equal(fs.readFileSync(path.join(stranger, "合同.pdf"), "utf8"), "只有这一份");

  // 宿主归档会话时 reflog 里不写分支名,只留一条空记录:靠两边 reflog 里同一次提交认出归属
  const kept = native(task(repo, ["start", "task/归档", "--goal", "x"]).worktree);
  write(kept, "k.md", "k\n");
  git(kept, "add", "-A");
  git(kept, "commit", "-qm", "归档前的提交");
  const keptHead = git(kept, "rev-parse", "HEAD");
  git(kept, "update-ref", "--no-deref", "HEAD", keptHead);
  assert.equal(run("git", ["symbolic-ref", "-q", "HEAD"], kept, 1), "", "已脱离分支");
  const ck = task(repo, ["close", "task/归档", "--abandon"]);
  assert.equal(native(ck.worktree_removed), kept);
  assert.equal(ck.worktree_was_detached, true);
  assert.equal(fs.existsSync(kept), false);

  // 被忽略的文件只在这个 worktree 里有:拦下并列出,分支、目录、文件都不动;--abandon 只管提交,不代表同意删文件
  const w = native(task(repo, ["start", "task/素材"]).worktree);
  write(repo, ".env", "KEY=1\n");
  write(w, ".env", "KEY=1\n");
  write(w, "node_modules/a/index.js", "x\n");
  write(w, "_drafts/修改稿.txt", "只有这一份");
  write(w, "资料/发票.pdf", "只有这一份");
  try { fs.symlinkSync(shimDir, path.join(w, "字体"), "dir"); } catch {} // Windows 上没有权限时不建;删的只是链接,不该拦
  for (const extra of [[], ["--abandon"]]) {
    const cw = task(repo, ["close", "task/素材", ...extra], 3);
    assert.equal(cw.blockers[0], "ignored_files_only_here");
    assert.deepEqual(cw.ignored_only_here.map((x) => [x.path, x.files]), [["_drafts/", 1], ["资料/", 1]], "缓存、符号链接、主目录里有同样一份的不算");
    assert.deepEqual(cw.ignored_only_here[1].examples, ["资料/发票.pdf"]);
    assert.match(cw.next, /--discard-ignored/);
  }
  assert.equal(git(repo, "rev-parse", "--verify", "-q", "refs/heads/task/素材").length > 0, true);
  // 同名但内容和主目录不一样,也算只在这里有
  write(w, ".env", "KEY=2\n");
  assert.equal(task(repo, ["close", "task/素材"], 3).ignored_only_here.some((x) => x.path === ".env"), true);
  // 拷走之后正常收工,不用加选项
  for (const f of [".env", "_drafts/修改稿.txt", "资料/发票.pdf"]) write(repo, f, fs.readFileSync(path.join(w, f), "utf8"));
  assert.equal(native(task(repo, ["close", "task/素材"]).worktree_removed), w);
  assert.equal(fs.existsSync(w), false);
  assert.equal(fs.existsSync(shim), true, "链接指向的内容不受影响");
  // 确认不要的:加 --discard-ignored,输出里写明删了什么
  const x = native(task(repo, ["start", "task/不要了"]).worktree);
  write(x, "_drafts/废稿.txt", "x");
  const cx = task(repo, ["close", "task/不要了", "--discard-ignored"]);
  assert.equal(cx.status, "closed");
  assert.equal(cx.discarded_ignored[0].path, "_drafts/");
  assert.equal(fs.existsSync(x), false);

  // 用户设置了不显示未跟踪文件:普通新文件照样拦下,--discard-ignored 也不放行
  const h = native(task(repo, ["start", "task/隐藏"]).worktree);
  write(h, "草稿.md", "只有这一份");
  git(repo, "config", "status.showUntrackedFiles", "no");
  assert.equal(task(repo, ["close", "task/隐藏"], 3).blockers[0], "worktree_dirty");
  assert.equal(task(repo, ["close", "task/隐藏", "--discard-ignored"], 3).blockers[0], "worktree_dirty");
  assert.equal(fs.existsSync(path.join(h, "草稿.md")), true);
  git(repo, "config", "--unset", "status.showUntrackedFiles");

  // 点名的 worktree 目录不在了(挪走或所在磁盘没挂上):只清它自己的登记,别的离线目录不受影响
  const gone = native(task(repo, ["start", "task/离线甲"]).worktree), away = native(task(repo, ["start", "task/离线乙"]).worktree);
  for (const p of [gone, away]) fs.renameSync(p, `${p}.off`);
  assert.equal(task(repo, ["close", "task/离线甲"]).status, "closed");
  const listed = git(repo, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => native(l.slice(9)));
  assert.equal(listed.includes(gone), false);
  assert.equal(listed.includes(away), true, "没点名的登记留着");
  fs.renameSync(`${away}.off`, away);
  assert.equal(git(away, "symbolic-ref", "--short", "HEAD"), "task/离线乙", "目录回来后照常能用");

  // ---------- 3. 合并不盖掉目录里不在 Git 里的同名文件 ----------
  const o = init("pck-overwrite-", "资料/\n");
  // 并进主线:主线目录里有被忽略的本地表,分支把同名文件破例纳入了 Git
  write(o, "资料/选刊.csv", "本机的私人明细\n");
  write(o, "资料/同样.csv", "两边一样\n");
  const ow = native(task(o, ["start", "task/纳入"]).worktree);
  write(ow, "资料/选刊.csv", "分支里的另一份\n");
  write(ow, "资料/同样.csv", "两边一样\n");
  write(ow, "正文.md", "正文\n");
  git(ow, "add", "-f", "资料/选刊.csv", "资料/同样.csv");
  git(ow, "add", "正文.md");
  assert.equal(task(ow, ["land"]).status, "needs_wrapup");
  run(process.execPath, [S("decisions.mjs"), "apply", "--land", "--commit", "--title", "并入纳入"], ow);
  const mainBefore = git(o, "rev-parse", "main");
  const ob = task(ow, ["land", "--finish"], 3);
  assert.equal(ob.blockers[0], "would_overwrite_untracked");
  assert.deepEqual(ob.files, ["资料/选刊.csv"], "内容相同的不拦");
  assert.equal(native(ob.worktree), o);
  assert.equal(git(o, "rev-parse", "main"), mainBefore, "被拦下时主线不动");
  assert.equal(fs.readFileSync(path.join(o, "资料/选刊.csv"), "utf8"), "本机的私人明细\n");
  fs.renameSync(path.join(o, "资料/选刊.csv"), path.join(o, "资料/选刊-本机.csv"));
  assert.equal(task(ow, ["land", "--finish"]).status, "landed");
  assert.equal(fs.readFileSync(path.join(o, "资料/选刊.csv"), "utf8"), "分支里的另一份\n");
  assert.equal(fs.readFileSync(path.join(o, "资料/选刊-本机.csv"), "utf8"), "本机的私人明细\n");

  // 同步主线:分支目录里有被忽略的本地文件,主线新增了同名文件;sync 与 land 都先拦下,连自动检查点也不做
  const os2 = native(task(o, ["start", "task/同步"]).worktree);
  write(os2, "资料/新表.csv", "分支目录里的本地稿\n");
  write(os2, "改动.md", "还没提交\n");
  git(os2, "add", "改动.md");
  write(o, "资料/新表.csv", "主线纳入的\n");
  git(o, "add", "-f", "资料/新表.csv");
  git(o, "commit", "-qm", "主线纳入新表");
  const headBefore = git(os2, "rev-parse", "HEAD");
  const lb = task(os2, ["land"], 3);
  assert.equal(lb.blockers[0], "would_overwrite_untracked");
  assert.deepEqual(lb.files, ["资料/新表.csv"]);
  assert.equal(git(os2, "rev-parse", "HEAD"), headBefore, "被拦下时不提交检查点");
  git(os2, "commit", "-qm", "检查点");
  assert.equal(task(os2, ["sync"], 3).blockers[0], "would_overwrite_untracked");
  assert.equal(fs.readFileSync(path.join(os2, "资料/新表.csv"), "utf8"), "分支目录里的本地稿\n");
  fs.rmSync(path.join(os2, "资料/新表.csv"));
  assert.equal(task(os2, ["sync"]).status, "synced");
  assert.equal(fs.readFileSync(path.join(os2, "资料/新表.csv"), "utf8"), "主线纳入的\n");

  // ---------- 4. 开工时报出新目录里看不到的东西 ----------
  const u = init("pck-unseen-", "资料/\nnode_modules/\n");
  assert.equal(task(u, ["start", "task/干净"]).not_in_worktree, undefined, "主线目录干净时不给");
  write(u, "PROJECT.md", "# 测试\n\n刚记下、还没提交的决策\n");
  write(u, "新方案.md", "还没加进 Git\n");
  write(u, "资料/私人表.csv", "只在主目录\n");
  write(u, "node_modules/x/index.js", "x\n");
  const un = task(u, ["start", "task/派活", "--goal", "做一件事"]).not_in_worktree;
  assert.equal(native(un.main_worktree), u);
  assert.deepEqual([...un.uncommitted].sort(), ["PROJECT.md", "新方案.md"]);
  assert.deepEqual(un.ignored_only_in_main.map((x) => x.path), ["资料/"], "依赖目录不算");
  // 宿主已建好目录时(--here)同样报出
  const hw = `${u}-宿主建的`; temps.push(hw);
  git(u, "worktree", "add", "-q", "-b", "task/宿主", hw, "main");
  assert.deepEqual(task(hw, ["start", "--here", "--goal", "另一件事"]).not_in_worktree.ignored_only_in_main.map((x) => x.path), ["资料/"]);

  console.log("并进主线与收工不丢文件测试通过");
} finally {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
}
