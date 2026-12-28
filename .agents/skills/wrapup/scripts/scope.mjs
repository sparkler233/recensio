#!/usr/bin/env node
// 一致性机制 version: 2026-12-28
// 一次输出 catchup / wrapup 需要的 Git 范围,JSON 格式,模型直接取值,不再抄写哈希。开头的 summary 是几行人读的摘要,细节在后面的字段。
// 用法:node scope.mjs            → 基线、基线后提交、改动清单、工作区(含未跟踪文件摘要;三类条目都有 status,未跟踪为 ?)、
//                                   本 worktree「待提交」里的决策(pending_decisions)
//       node scope.mjs --overview → 另加最近 15 条提交标题(沿 first-parent:一次并进主线只占一行,被合并进来的分支提交不逐条列出)、
//                                   本 worktree「待提交」里的决策(pending_decisions)、目录一层清单、分支状态(当前分支的任务检查点与和主线的关系,
//                                   其他分支的任务(任务名、进度、还剩、待定,取自各自最近的检查点)、领先 / 落后、是否已全部进主线、未提交改动、还没进主线的决策)、推送异常;
//                                   「待定」是那条分支留给别的会话或用户来定、来接的事(to_decide),摘要里逐条列出;
//                                   已进主线、没检出在任何 worktree 里却还留着的分支(merged_branches,没有则不给);
//                                   不变式的提醒:分支有主线之外的提交却找不到检查点(handoff_missing,如 rebase 之后),
//                                   与别的分支共有还没进主线的提交(shares_unmerged_with,分支之间直接合并过,对方的决策会被一起带进主线);
//                                   分支上另给主线一侧改动命中的联动规则(rules_hit_by_canonical);
//                                   上次 hook 自检通过以来 hook 留下的失败记录(hook_failures:条数与最近几行,没有则不给)
// --overview 可加 --host codex|claude|unknown,另给 startup_check:只读检查必要文件与当前宿主项目级接线;不执行 hook、不证明宿主已信任或运行。
// 默认模式另给 hints:整理线索,只供模型判断是否提醒整理——本次涉及的文档中大量重复的行(表格行、代码块、分隔线不算)、
// 没有被任何文档引用的文档(`_manifest.md` 不算)、PROJECT「总体状态」与 AGENTS.md 自上次整理以来涨了多少、本次是否只增未删(growth);
// 可能已不成立、只列不改的条目:「总体状态」里 30 天没动过的行(stale_status)、PROJECT 里指向不存在路径的链接与反引号路径(broken_entries)、
// 触发路径对不上任何文件的联动规则(stale_linkage);
// 以及 linkage:本次范围(基线后已提交与工作区改动)按路径命中的联动规则 rules_hit,和脚本判断不全、要模型自行判断的
// rules_not_checked(触发里没有路径,或还有文字条件而按路径没命中);是否成立、要不要改由模型按规则原文判断

import process from "node:process";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { existsSync, openSync, readSync, closeSync, lstatSync, statSync, readlinkSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LINKAGE, parseLinkage, ruleHits, notChecked } from "./linkage.mjs";
import { taskState as taskStateAt, remainingLine, taskLine, pendingDecisions, pendingIn, leadingComments, gitAtLeast } from "./checkpoints.mjs";
import { failuresSinceSelfcheck } from "./hook-trace.mjs";

// --help 只打印开头这段说明,不做任何改动;不认识的参数报错且不执行
let startupHost = null;
{
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(leadingComments(readFileSync(fileURLToPath(import.meta.url), "utf8")));
    process.exit(0);
  }
  const bad = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--overview') continue;
    if (args[i] === '--host' && startupHost === null && ['codex', 'claude', 'unknown'].includes(args[i + 1])) {
      startupHost = args[++i];
    } else bad.push(args[i]);
  }
  if (startupHost && !args.includes('--overview')) bad.push('--host requires --overview');
  if (bad.length) {
    process.stdout.write(JSON.stringify({ error: `unknown_option: ${bad.join(" ")}`, hint: "node scope.mjs --help 查看用法;未做任何改动" }) + "\n");
    process.exit(2);
  }
}
const here = path.dirname(fileURLToPath(import.meta.url));
const overview = process.argv.includes("--overview");
const HEAD_LINES = 3, LINE_MAX = 120, READ_MAX = 2 * 1024 * 1024, LIST_MAX = 200, WALK_MAX = 20000;

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}
const root = (run("git", ["rev-parse", "--show-toplevel"], process.cwd()) || "").trim();
if (!root) {
  process.stdout.write(JSON.stringify({ error: "not_a_git_repository" }) + "\n");
  process.exit(0);
}
const git = (args) => run("git", ["-c", "core.quotepath=false", ...args], root);
const lines = (s) => (s || "").split("\n").filter(Boolean);

function guardState() {
  const candidates = [path.join(here, "synced-guard.mjs"), path.join(root, ".agents/skills/wrapup/scripts/synced-guard.mjs")];
  const guard = candidates.find(existsSync);
  if (!guard) return { error: "guard_not_found" };
  const out = run(process.execPath, [guard, "inspect"], root);
  try { return JSON.parse(out); } catch { return { error: "guard_failed" }; }
}

function commits(range, extra = []) {
  return lines(git(["log", "--format=%h%x09%s", ...extra, range])).map((l) => {
    const [hash, ...rest] = l.split("\t");
    return { hash, subject: rest.join("\t") };
  });
}

// 路径一律用 -z 取,文件名含空格、引号、制表符或中文都原样给出;改名给出新路径 path 与原路径 from
const fields = (s) => (s || "").split("\0");
function nameStatus(args) {
  const f = fields(git(["diff", "--name-status", "-z", ...args])), out = [];
  for (let i = 0; i + 1 < f.length && f[i]; ) {
    const status = f[i];
    if (/^[RC]/.test(status)) { out.push({ status: status[0], path: f[i + 2], from: f[i + 1] }); i += 3; }
    else { out.push({ status, path: f[i + 1] }); i += 2; }
  }
  return out;
}

function numstat(args) {
  const map = {}, f = fields(git(["diff", "--numstat", "-z", ...args]));
  for (let i = 0; i < f.length && f[i]; ) {
    const [a, d, p] = f[i].split("\t");
    const stat = { added: a === "-" ? null : Number(a), deleted: d === "-" ? null : Number(d) };
    if (p) { map[p] = stat; i += 1; } else { map[f[i + 2]] = stat; i += 3; } // 改名:空路径后跟原路径、新路径
  }
  return map;
}

// 未跟踪文件的摘要;符号链接只报指向,不跟进;读不了的报 unreadable,不中断整个输出
function fileSummary(rel) {
  const full = path.join(root, rel);
  let st;
  try { st = lstatSync(full); } catch { return { path: rel, missing: true }; }
  if (st.isSymbolicLink()) { let target = null; try { target = readlinkSync(full); } catch {} return { path: rel, symlink: true, target }; }
  if (!st.isFile()) return { path: rel, special: true };
  const bytes = st.size;
  const buf = Buffer.alloc(Math.min(bytes, READ_MAX));
  try {
    const fd = openSync(full, "r");
    try { readSync(fd, buf, 0, buf.length, 0); } finally { closeSync(fd); }
  } catch { return { path: rel, bytes, unreadable: true }; }
  const text = !buf.subarray(0, 8000).includes(0);
  if (!text) return { path: rel, bytes, text: false };
  const s = buf.toString("utf8");
  const head = s.split("\n").slice(0, HEAD_LINES).map((l) => (l.length > LINE_MAX ? l.slice(0, LINE_MAX) + "…" : l));
  const count = bytes > READ_MAX ? null : s.split("\n").length - (s.endsWith("\n") ? 1 : 0);
  return { path: rel, bytes, lines: count, text: true, head };
}

// 未跟踪目录的汇总;里面的 .git(嵌套仓库)不计入,标 nested_repo;读不了的子目录跳过;最多走 WALK_MAX 个文件
function dirSummary(rel) {
  let files = 0, bytes = 0, nested = false, skipped = 0, truncated = false;
  const sample = [];
  const walk = (d) => {
    let ents;
    try { ents = readdirSync(path.join(root, d), { withFileTypes: true }); } catch { skipped += 1; return; }
    for (const ent of ents) {
      if (files >= WALK_MAX) { truncated = true; return; }
      const r = path.posix.join(d, ent.name);
      if (ent.name === ".git") { nested = true; continue; }
      if (ent.isDirectory()) walk(r);
      else { files += 1; try { bytes += lstatSync(path.join(root, r)).size; } catch {} if (sample.length < 5) sample.push(r.slice(rel.length)); }
    }
  };
  walk(rel.replace(/\/$/, ""));
  return { path: rel, directory: true, files, bytes, sample, ...(nested ? { nested_repo: true } : {}),
    ...(skipped ? { unreadable_dirs: skipped } : {}), ...(truncated ? { files_truncated: true } : {}) };
}

function worktree() {
  const staged = numstat(["--cached"]), unstagedStat = numstat([]);
  const result = { staged: [], unstaged: [], untracked: [] };
  const f = fields(git(["status", "--porcelain=v1", "-z", "--untracked-files=normal"]));
  for (let i = 0; i < f.length && f[i]; i += 1) {
    const x = f[i][0], y = f[i][1], p = f[i].slice(3);
    if (x === "?") { result.untracked.push(p); continue; }
    if (x === "!") continue;
    const from = /[RC]/.test(x) ? f[(i += 1)] : null; // 改名 / 复制:下一个字段是原路径
    const where = from ? { path: p, from } : { path: p };
    if (x !== " ") result.staged.push({ status: x, ...where, ...(staged[p] || {}) });
    if (y !== " ") result.unstaged.push({ status: y, ...where, ...(unstagedStat[p] || {}) });
  }
  const total = result.untracked.length;
  result.untracked = result.untracked.slice(0, LIST_MAX).map((p) => ({ status: "?", ...(p.endsWith("/") ? dirSummary(p) : fileSummary(p)) }));
  if (total > LIST_MAX) result.untracked_truncated = total - LIST_MAX;
  return result;
}

// 分支:任务检查点是分支上 wrapup 的提交,带 `Task:` trailer。找法见 checkpoints.mjs
const taskState = (ref) => taskStateAt(root, ref);

function tryMerge(a, b) {
  if (gitAtLeast(git(["version"]), 2, 38) !== true) return { status: "unavailable", reason: "git_older_than_2.38" };
  const r = spawnSync("git", ["-c", "core.quotepath=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", a, b], { cwd: root, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 0) return { status: "clean" };
  if (r.status === 1) return { status: "conflict", conflicts: [...new Set((r.stdout || "").split("\0").filter(Boolean).slice(1))] };
  return { status: "error" };
}

// 分支与主线的关系:分叉点、领先 / 落后、两边自分叉点以来改动的文件及交集、试合并进主线的结果。只看已提交的内容。
function relation(ref, canonicalRef, detail) {
  const bases = lines(git(["merge-base", "--all", canonicalRef, ref]));
  if (bases.length !== 1) return { error: bases.length ? "ambiguous_merge_base" : "no_merge_base" };
  const [behind, ahead] = (git(["rev-list", "--left-right", "--count", `${canonicalRef}...${ref}`]) || "0 0").trim().split(/\s+/).map(Number);
  const merge = ahead ? tryMerge(canonicalRef, ref) : { status: "nothing_to_merge" };
  if (!detail) return { ahead, behind, merge_into_canonical: merge };
  const changed = (to) => (git(["diff", "--name-only", "--no-renames", "-z", bases[0], to, "--"]) || "").split("\0").filter(Boolean);
  const cap = (list) => (list.length > LIST_MAX ? { items: list.slice(0, LIST_MAX), truncated: list.length - LIST_MAX } : list);
  const mine = changed(ref), theirs = changed(canonicalRef);
  const theirSet = new Set(theirs);
  let rules = null;
  try { const l = parseLinkage(readFileSync(path.join(root, LINKAGE), "utf8"), LINKAGE); if (l.recognized) rules = ruleHits(l, theirs); } catch {}
  return { base: bases[0].slice(0, 12), ahead, behind, branch_changed: cap(mine), canonical_changed: cap(theirs),
    overlap: mine.filter((f) => theirSet.has(f)), rules_hit_by_canonical: rules, merge_into_canonical: merge };
}

// 当前在分支上:current_branch_state 给出任务状态与和主线的关系;other_branches 列出其他有主线没有的提交、或检出在某个 worktree 中的分支;
// merged_branches 列出已进主线、没检出在任何 worktree 里却还留着的分支(收工时没删、或宿主自己建的),不列就越积越多
function branchInfo(canonical, current, worktreeOf) {
  const canonicalRef = `refs/heads/${canonical}`;
  if (!git(["rev-parse", "--verify", "-q", `${canonicalRef}^{commit}`])) return { branches_note: "canonical_ref_missing" };
  const info = {};
  const unmerged = lines(git(["branch", "--no-merged", canonicalRef, "--format=%(refname:short)"]));
  const all = [...new Set([...unmerged, ...Object.keys(worktreeOf), ...(current && current !== canonical ? [current] : [])])].filter((b) => b !== canonical).sort();
  const left = lines(git(["branch", "--merged", canonicalRef, "--format=%(refname:short)"])).filter((b) => b !== canonical && !all.includes(b)).sort();
  if (left.length) info.merged_branches = left;
  // 各分支还没进主线的提交;两个分支共有这样的提交,说明它们之间直接合并过
  const own = new Map(all.map((b) => [b, new Set(lines(git(["rev-list", "-n", "500", `refs/heads/${b}`, `^${canonicalRef}`])))]));
  const shares = (b) => all.filter((o) => o !== b && [...own.get(b)].some((h) => own.get(o).has(h)));
  // 交接写在分支上:有主线之外的提交,就应能在分支历史里找到检查点
  const handoffMissing = (b, task) => own.get(b).size > 0 && !task;
  if (current && current !== canonical) {
    const ref = `refs/heads/${current}`;
    const task = taskState(ref);
    info.current_branch_state = { task, handoff_missing: handoffMissing(current, task), shares_unmerged_with: shares(current), ...relation(ref, canonicalRef, true) };
  }
  const others = all.filter((b) => b !== current);
  info.other_branches = others.map((b) => {
    const ref = `refs/heads/${b}`;
    const task = taskState(ref);
    const wt = worktreeOf[b] || null;
    // 是否已全部进主线:看分叉点之后的内容差异(合并后又同步过主线时,分支头不在主线里,但没有未进主线的内容)
    const base = (git(["merge-base", canonicalRef, ref]) || "").trim();
    const merged = Boolean(base) && spawnSync("git", ["diff", "--quiet", base, ref, "--"], { cwd: root, windowsHide: true }).status === 0;
    let uncommitted = null;
    if (wt && existsSync(wt)) {
      const r = spawnSync("git", ["status", "--porcelain"], { cwd: wt, encoding: "utf8", windowsHide: true });
      uncommitted = r.status === 0 ? lines(r.stdout).length : null;
    }
    return { branch: b, worktree: wt, last_commit: (git(["log", "-1", "--format=%s", ref]) || "").trim(),
      task: task ? { name: task.name, ...(taskLine(task.message, "进度") ? { progress: taskLine(task.message, "进度") } : {}), remaining: remainingLine(task.message),
        ...(toDecide(task.message) ? { to_decide: toDecide(task.message) } : {}), commits_since_checkpoint: task.commits_since_checkpoint.length } : null,
      merged, uncommitted, pending_decisions: merged ? [] : pendingDecisions(root, ref),
      handoff_missing: handoffMissing(b, task), shares_unmerged_with: shares(b),
      ...relation(ref, canonicalRef, false) };
  });
  return info;
}

// 检查点里的「待定」:写了「无」或没写都当作没有
function toDecide(message) {
  const v = taskLine(message, "待定");
  return v && !/^(无|没有|none)[。.]?$/i.test(v) ? v : null;
}

function overviewInfo(guard) {
  const dirs = lines(git(["ls-tree", "-d", "--name-only", "HEAD"]));
  const tree = {};
  for (const d of dirs) tree[d] = lines(git(["ls-tree", "--name-only", "HEAD", `${d}/`])).map((p) => p.slice(d.length + 1));
  const top_files = lines(git(["ls-tree", "--name-only", "HEAD"])).filter((p) => !dirs.includes(p));
  const anomalies = [];
  const worktreeOf = {}, detached = [];
  let wt = null;
  for (const l of lines(git(["worktree", "list", "--porcelain"]))) {
    if (l.startsWith("worktree ")) wt = l.slice(9);
    else if (l.startsWith("branch refs/heads/")) worktreeOf[l.slice(18)] = wt;
    else if (l === "detached" && path.resolve(wt) !== path.resolve(root)) detached.push(wt);
  }
  if (detached.length) anomalies.push({ kind: "detached_worktrees", items: detached });
  // 本目录停在合并中(在主线所在目录并入分支时会话断了,或同步没做完):接手的会话要先知道
  if (git(["rev-parse", "-q", "--verify", "MERGE_HEAD"])) anomalies.push({ kind: "merge_in_progress", unresolved: lines(git(["diff", "--name-only", "--diff-filter=U"])) });
  const upstream = (git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]) || "").trim();
  if (upstream) {
    const [behind, ahead] = (git(["rev-list", "--left-right", "--count", "@{u}...HEAD"]) || "0 0").trim().split(/\s+/).map(Number);
    if (behind || ahead) anomalies.push({ kind: "upstream_diverged", upstream, ahead, behind });
  }
  const branches = guard.canonical_branch ? branchInfo(guard.canonical_branch, guard.current_branch ?? null, worktreeOf) : { branches_note: "canonical_unconfigured" };
  // 最近提交沿 first-parent:并进主线的合并提交与它的第二父提交标题相同,再加同步提交,逐条列出会把一次合并写成两三行
  const hook_failures = failuresSinceSelfcheck(root);
  return { recent_commits: commits("HEAD", ["-15", "--first-parent"]), top_files, tree, ...branches, anomalies,
    ...(hook_failures ? { hook_failures } : {}) };
}

const MECH = [".agents/", ".claude/", ".codex/", "一致性机制/"];
// 数重复行时不算的:代码块里的行、表格行(含分隔行)、分隔线——它们本来就重复
function proseLines(s) {
  const out = [];
  let fence = null;
  for (const raw of s.split("\n")) {
    const l = raw.trim(), f = l.match(/^(`{3,}|~{3,})/);
    if (f) { fence = fence ? (l.startsWith(fence) ? null : fence) : f[1]; continue; }
    if (fence || l.startsWith("|") || /^([-*_])(\s*\1){2,}$/.test(l)) continue;
    if (l.length >= 8) out.push(l);
  }
  return out;
}
// 只增不减的入口没有信号:PROJECT「总体状态」与 AGENTS.md 自上次整理(比上一版少一成以上,删掉几句不算)以来涨了多少字。
// 沿 first-parent 往回看最近 GROWTH_LOOKBACK 次改动,涨了 GROWTH_MIN 字以上、且本次改过时才给;本次就在整理时不给。
// only_added_this_time:本次(基线之后)只加了行、没删也没改
const GROWTH = [{ file: "PROJECT.md", section: "总体状态" }, { file: "AGENTS.md" }], GROWTH_MIN = 3000, GROWTH_LOOKBACK = 60, TRIMMED = 0.9;
const level = (l) => (l.match(/^(#{1,6})\s/) || [, ""])[1].length;
function sectionRange(rows, name) { // 标题行到下一个同级或更高标题(不含);找不到为 null
  const start = rows.findIndex((l) => level(l) >= 2 && l.includes(name));
  if (start < 0) return null;
  const end = rows.findIndex((l, i) => i > start && level(l) && level(l) <= level(rows[start]));
  return [start, end < 0 ? rows.length : end];
}
function sectionText(s, name) {
  if (s === null) return null;
  s = s.replace(/\r\n/g, "\n");
  if (!name) return s;
  const rows = s.split("\n"), r = sectionRange(rows, name);
  return r ? rows.slice(...r).join("\n") : null;
}
function blobs(specs) { // 一次 cat-file 取多个版本;取不到的为 null
  if (!specs.length) return [];
  const r = spawnSync("git", ["cat-file", "--batch"], { cwd: root, input: specs.join("\n") + "\n", maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  if (r.status !== 0) return specs.map(() => null);
  const buf = r.stdout, out = [];
  let at = 0;
  for (let k = 0; k < specs.length; k += 1) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) { out.push(null); continue; }
    const head = buf.subarray(at, nl).toString("utf8").split(" ");
    if (head[1] !== "blob") { out.push(null); at = nl + 1; continue; }
    const size = Number(head[2]);
    out.push(buf.subarray(nl + 1, nl + 1 + size).toString("utf8"));
    at = nl + 1 + size + 1;
  }
  return out;
}
function growthHints(text, base) {
  const out = [];
  for (const { file, section } of GROWTH) {
    const now = sectionText(text(file), section);
    if (now === null) continue;
    const hist = lines(git(["log", "--first-parent", `-${GROWTH_LOOKBACK}`, "--format=%H %as", "HEAD", "--", file])).map((l) => l.split(" "));
    const old = blobs(hist.map(([h]) => `${h}:${file}`)).map((t) => sectionText(t, section));
    const sizes = [now.length, ...old.map((t) => (t === null ? null : t.length))];
    const trim = sizes.findIndex((n, i) => i + 1 < sizes.length && n !== null && sizes[i + 1] !== null && n < sizes[i + 1] * TRIMMED);
    if (trim === 0) continue; // 本次就在整理
    const floor = trim > 0 ? sizes[trim] : sizes.filter((n) => n !== null).pop();
    const before = base ? sectionText(blobs([`${base}:${file}`])[0], section) : null;
    if (before === now || now.length - floor < GROWTH_MIN) continue;
    const kept = new Set(now.split("\n"));
    out.push({ file, ...(section ? { section } : {}), chars: now.length, chars_after_last_trim: floor,
      last_trim: trim > 0 ? hist[trim - 1][1] : null, changes_since_trim: trim > 0 ? trim - 1 : hist.length,
      only_added_this_time: before === null ? null : before.split("\n").every((l) => kept.has(l)) });
  }
  return out;
}
// 可能已不成立的条目,只列出、不改;删不删由模型和用户定
// 「总体状态」里 STALE_DAYS 天以上没动过的行(按 git blame 的作者时间;未提交的行算新的),最老的在前
const STALE_DAYS = 30;
function staleStatus(s) {
  const rows = (s || "").replace(/\r\n/g, "\n").split("\n"), r = sectionRange(rows, "总体状态");
  const last = Math.min(r ? r[1] : 0, rows.length - (rows[rows.length - 1] === "" ? 1 : 0)); // 1 起算的最后一行
  if (!r || last < r[0] + 2) return [];
  const now = Date.now() / 1000, found = [];
  let sha = "", time = now;
  for (const l of lines(git(["blame", "--line-porcelain", "-L", `${r[0] + 2},${last}`, "--", "PROJECT.md"]))) {
    if (l.startsWith("\t")) {
      const t = l.slice(1).trim(), days = Math.floor((now - time) / 86400);
      if (t && !level(t) && !/^0+$/.test(sha) && days > STALE_DAYS) found.push({ line: t.slice(0, 80), days });
    } else if (/^[0-9a-f]{40,64} /.test(l)) sha = l.slice(0, l.indexOf(" "));
    else if (l.startsWith("author-time ")) time = Number(l.slice(12));
  }
  return found.sort((a, b) => b.days - a.days).slice(0, 3);
}
// PROJECT 里指向不存在路径的条目:链接目标(网址、锚点不算),和首段在仓库根下存在的反引号路径(命令、ref、通配、占位符不算);末尾 / 指目录
function brokenEntries(s) {
  const body = (s || "").replace(/\r\n?/g, "\n").replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, ""); // 代码块里的示例不算
  const at = (p) => { try { return statSync(path.join(root, p)); } catch { return null; } };
  const targets = [];
  for (const [, t] of body.replace(/`[^`\n]*`/g, " ").matchAll(/\]\(\s*(<[^>\n]*>|[^)\s]+)/g)) {
    const raw = t.replace(/^<|>$/g, "").split("#")[0];
    if (!raw || /^[a-z][\w+.-]*:|^\/\//i.test(raw)) continue;
    try { targets.push(decodeURIComponent(raw)); } catch { targets.push(raw); }
  }
  for (const [, t] of body.matchAll(/`([^`\n]+)`/g)) {
    const p = t.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/:\d+(-\d+)?$/, "");
    if (/[\s*?<>{}$|()="'…]|\.\.\.|YYYY|XXX/.test(p) || p.startsWith(".git/")) continue;
    const first = p.split("/")[0];
    if (first && first !== ".." && at(first)) targets.push(p);
  }
  const ok = (p) => { const st = at(p.replace(/\/+$/, "") || "."); return Boolean(st) && (!p.endsWith("/") || st.isDirectory()); };
  return [...new Set(targets)].filter((p) => !ok(p)).slice(0, 10);
}
// 联动规则的触发路径对不上任何文件(已跟踪与未忽略的未跟踪文件,匹配同 rules_hit)
function staleLinkage() {
  let l;
  try { l = parseLinkage(readFileSync(path.join(root, LINKAGE), "utf8"), LINKAGE); } catch { return []; }
  const files = fields(git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).filter(Boolean);
  if (!l.recognized || !files.length) return [];
  const hit = new Set(ruleHits(l, files).map((h) => h.rule));
  return l.rules.filter((r) => r.paths.length && !hit.has(r.rule)).map((r) => r.rule).slice(0, 10);
}
function hints(out) {
  const text = (rel) => { try { const s = readFileSync(path.join(root, rel), "utf8"); return s.includes("\u0000") ? null : s; } catch { return null; } };
  const md = lines(git(["ls-files", "*.md"])).filter((f) => !MECH.some((m) => f.startsWith(m)));
  const touched = new Set([
    ...(out.committed_since_base || []).map((x) => x.path),
    ...out.worktree.staged.map((x) => x.path), ...out.worktree.unstaged.map((x) => x.path),
    ...out.worktree.untracked.filter((x) => !x.directory).map((x) => x.path), "PROJECT.md",
  ].filter((f) => f.endsWith(".md")));
  const repeated_lines = [];
  for (const f of touched) {
    const counts = {};
    for (const l of proseLines(text(f) || "")) counts[l] = (counts[l] || 0) + 1;
    for (const [line, count] of Object.entries(counts)) if (count >= 5) repeated_lines.push({ file: f, count, line: line.slice(0, 80) });
  }
  const corpus = md.map((f) => [f, text(f) || ""]);
  const referenced = (f) => {
    const keys = [f, path.posix.basename(f)];
    for (let d = path.posix.dirname(f); d.includes("/"); d = path.posix.dirname(d)) keys.push(`${d}/`); // 只认两层以上的目录,`docs/` 这类处处出现
    return corpus.some(([g, s]) => g !== f && keys.some((k) => s.includes(k)));
  };
  const top = new Set(["PROJECT.md", "AGENTS.md", "CLAUDE.md", "README.md"]);
  const unreferenced_docs = md.filter((f) => !top.has(f) && path.posix.basename(f) !== "_manifest.md" && !referenced(f)).slice(0, 10);
  const growth = growthHints(text, out.base);
  const h = {};
  if (repeated_lines.length) h.repeated_lines = repeated_lines.slice(0, 10);
  if (unreferenced_docs.length) h.unreferenced_docs = unreferenced_docs;
  if (growth.length) h.growth = growth;
  const project = text("PROJECT.md"), stale_status = staleStatus(project), broken_entries = brokenEntries(project), stale_linkage = staleLinkage();
  if (stale_status.length) h.stale_status = stale_status;
  if (broken_entries.length) h.broken_entries = broken_entries;
  if (stale_linkage.length) h.stale_linkage = stale_linkage;
  return Object.keys(h).length ? h : null;
}

function linkageInfo(out) {
  let text = null;
  try { text = readFileSync(path.join(root, LINKAGE), "utf8"); } catch {}
  const l = parseLinkage(text, LINKAGE);
  if (!l.recognized) return l;
  const w = out.worktree;
  // 概览和展示仍折叠目录。仅收尾匹配时由 Git 枚举未忽略的实际路径，不读取目录内的正文。
  const expand = w.untracked_truncated || w.untracked.some((item) => item.directory);
  const extra = expand ? git(["ls-files", "--others", "--exclude-standard", "-z"]) : "";
  const files = [...new Set([
    ...[...(out.committed_since_base || []), ...w.staged, ...w.unstaged].flatMap(({path, from}) => from ? [path, from] : [path]),
    ...w.untracked.map((x) => x.path), ...fields(extra).filter(Boolean),
  ])];
  const hits = ruleHits(l, files);
  if (extra === null) {
    const marked = new Set(hits.map((h) => h.rule));
    return { rules_hit: hits, rules_not_checked: l.rules.map((r) => r.rule).filter((rule) => !marked.has(rule)), untracked_incomplete: true };
  }
  return { rules_hit: hits, rules_not_checked: notChecked(l, files, hits) };
}

// 几行人读的摘要,放在输出开头;细节以后面的字段为准
function summary(out) {
  const short = (h) => (h ? h.slice(0, 7) : "无");
  const w = out.worktree, s = [];
  const where = out.branch ? `分支 ${out.branch}${out.branch === out.canonical_branch ? "(主线)" : out.canonical_branch ? `(主线是 ${out.canonical_branch})` : "(主线未配置)"}` : "HEAD 不在分支上";
  s.push(`${where};基线 ${short(out.base)}${out.base && out.base === out.synced ? "(synced)" : ""};可推进 synced:${out.can_advance ? "是" : `否(${out.blockers.join("、") || "见 blockers"})`}`);
  if (out.commits_since_base) s.push(`基线后 ${out.commits_since_base.length} 个提交、${out.committed_since_base.length} 个文件已提交;工作区:暂存 ${w.staged.length}、未暂存 ${w.unstaged.length}、未跟踪 ${w.untracked.length + (w.untracked_truncated || 0)}`);
  else s.push(`没有可靠基线;工作区:暂存 ${w.staged.length}、未暂存 ${w.unstaged.length}、未跟踪 ${w.untracked.length + (w.untracked_truncated || 0)}`);
  if (out.pending_decisions.length) s.push(`「待提交」${out.pending_decisions.length} 条:${out.pending_decisions.map((d) => (d.match(/决策\s*\d+/) || [d.slice(0, 30)])[0]).join("、")}`);
  const l = out.linkage;
  if (l && l.recognized !== false && l.rules_hit) s.push(`联动:按路径命中 ${l.rules_hit.length} 条、要自行判断 ${(l.rules_not_checked || []).length} 条`);
  if (out.hints) s.push(`整理线索:${Object.keys(out.hints).join("、")}`);
  if (out.other_branches?.length) {
    const done = out.other_branches.filter((b) => b.merged).length;
    s.push(`其他分支 ${out.other_branches.length} 个${done ? `(${done} 个已全部进主线)` : ""}:${out.other_branches.map((b) => b.branch).join("、")}`);
  }
  for (const b of out.other_branches || []) if (!b.merged && b.task?.to_decide) s.push(`${b.branch} 待定:${b.task.to_decide}`);
  if (out.merged_branches?.length) {
    const m = out.merged_branches, show = m.slice(0, 10).join("、") + (m.length > 10 ? ` 等` : "");
    s.push(`已进主线还留着的分支 ${m.length} 个:${show}(不再用时可用 task.mjs close 收工)`);
  }
  if (out.anomalies?.length) s.push(`异常:${out.anomalies.map((a) => a.kind).join("、")}`);
  if (out.hook_failures) s.push(`hook 失败记录 ${out.hook_failures.count} 条`);
  if (out.startup_check?.issues?.length) s.push(`启动检查发现 ${out.startup_check.issues.length} 个问题`);
  return s;
}

const guard = guardState();
const base = guard && guard.scope_base ? guard.scope_base : null;
// 本 worktree「待提交」里还没迁出的决策(读工作区的 PROJECT.md,含未提交的改动)
let pending_decisions = [];
try { pending_decisions = pendingIn(readFileSync(path.join(root, "PROJECT.md"), "utf8")); } catch {}
const out = {
  branch: guard.current_branch ?? null,
  canonical_branch: guard.canonical_branch ?? null,
  base,
  head: guard.head ?? null,
  synced: guard.synced ?? null,
  can_advance: guard.can_advance ?? false,
  blockers: guard.blockers ?? [],
  commits_since_base: base ? commits(`${base}..HEAD`) : null,
  committed_since_base: base ? nameStatus([base, "HEAD"]) : null, // 基线后已提交的文件(改名另给原路径 from);未提交的见 worktree
  worktree: worktree(),
  pending_decisions,
};
if (!base) out.note = "no_reliable_base: 不猜替代基线,见 guard 字段";
if (guard.error) out.guard_error = guard.error;
if (overview) {
  Object.assign(out, overviewInfo(guard));
  if (startupHost) {
    try {
      const { inspectStartup } = await import('./startup-check.mjs');
      out.startup_check = inspectStartup(root, startupHost);
    } catch {
      out.startup_check = { host: startupHost, issues: [{ code: 'startup_check_unavailable', source: '.agents/skills/wrapup/scripts/startup-check.mjs' }], unchecked: [] };
    }
  }
}
else { out.linkage = linkageInfo(out); const h = hints(out); if (h) out.hints = h; }
process.stdout.write(JSON.stringify({ summary: summary(out), ...out }) + "\n");
