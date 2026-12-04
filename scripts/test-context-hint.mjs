#!/usr/bin/env node
// 一致性机制 version: 2026-12-03
// 用量提示 hook 的回归测试:Claude Code 记录格式、默认线、过线只提示一次、跌到线的一半以下才重新计、线可配置、子代理不算、
// 自动消息触发的一轮不提示也不记录、按会话启动的 worktree 找仓库、认不出就静默。
// 运行:node scripts/test-context-hint.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".agents", "hooks", "context-hint.mjs");
const temps = [];
const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
function hook(input, cwd, projectDir) {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  if (projectDir) env.CLAUDE_PROJECT_DIR = projectDir;
  const r = spawnSync(process.execPath, [HOOK], { cwd, env, encoding: "utf8", input: typeof input === "string" ? input : JSON.stringify(input) });
  assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
  assert.equal(r.stderr, "", "hook 不往 stderr 写东西");
  assert.doesNotMatch(r.stdout, /[^\x00-\x7f]/, "输出只用 ASCII");
  return r.stdout ? JSON.parse(r.stdout) : null;
}
const text = (o) => (o ? o.hookSpecificOutput.additionalContext : null);
const row = (used, extra = {}) => JSON.stringify({ type: "assistant", isSidechain: false, message: { model: "m", usage: { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: used - 1500, output_tokens: 498 } }, ...extra });
const noise = JSON.stringify({ type: "user", message: { content: "正文".repeat(200) } });
const codexRow = JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 250000 }, model_context_window: 258400 } } });

try {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pck-context-hint-测试-"));
  temps.push(repo);
  git(repo, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.name", "Fixture"], ["user.email", "fixture@example.invalid"], ["projectConsistency.canonicalBranch", "main"]]) git(repo, "config", k, v);
  fs.writeFileSync(path.join(repo, "a.md"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "初始");
  const log = path.join(repo, "..", `${path.basename(repo)}-session.jsonl`);
  temps.push(log);
  const append = (...rows) => fs.appendFileSync(log, rows.join("\n") + "\n");
  const ask = (session = "s1", extra = {}) => hook({ session_id: session, transcript_path: log, cwd: repo, hook_event_name: "UserPromptSubmit", ...extra }, repo);

  // 默认一条线 55 万:没过线不提示;过线提示一次;同一条线不再提示
  fs.writeFileSync(log, "");
  append(noise, row(200000), noise);
  assert.equal(ask(), null, "没过线不提示");
  append(row(560000), row(900000, { isSidechain: true }), JSON.stringify({ type: "attachment" }));
  const first = ask();
  assert.equal(first.systemMessage, first.hookSpecificOutput.additionalContext, "同一段文字给用户也给模型");
  assert.equal(first.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(text(first), /^\[一致性机制\] 本会话的上下文已用约 56 万 token。手上的事到一个段落时,向用户建议收尾\(wrapup\);/, "按 token 数提示;子代理的用量不算");
  assert.match(text(first), /要不要收尾由用户决定。$/, "主线上不附分支那一句");
  assert.equal(ask(), null, "同一条线只提示一次");
  append(row(580000));
  assert.equal(ask(), null, "还在同一条线内");
  // 宿主清掉旧的思考内容,用量小幅回落:不算重新计,回到线上也不再提示
  append(row(480000));
  assert.equal(ask(), null);
  append(row(570000));
  assert.equal(ask(), null, "小幅回落后回到线上不重复提示");
  // 压缩后用量回落到线的一半以下:不提示,重新计;再次过线时再提示
  append(row(60000));
  assert.equal(ask(), null, "用量回落不提示");
  append(row(560000));
  assert.match(text(ask()), /已用约 56 万 token/, "压缩后再次过线,重新提示");
  // 另一个会话各记各的
  assert.match(text(ask("s2")), /已用约 56 万 token/, "去重按会话分开");
  assert.equal(ask("s2"), null);
  // 后台任务回报等自动消息触发的一轮:不提示,也不记为提示过
  assert.equal(ask("s3", { prompt: "<task-notification>\n<status>completed</status>" }), null, "自动消息触发的一轮不提示");
  assert.match(text(ask("s3", { prompt: "继续" })), /已用约 56 万 token/, "下一条用户消息时照常提示");

  // 线可以配置,可以有几条
  git(repo, "config", "projectConsistency.contextHintTokens", "120000,500000");
  append(row(130000));
  assert.match(text(ask("c1")), /已用约 13 万 token/);
  append(row(510000));
  assert.match(text(ask("c1")), /已用约 51 万 token/, "过了第二条线再提示一次");
  git(repo, "config", "projectConsistency.contextHintTokens", "600000");
  assert.equal(ask("c2"), null, "线改成 60 万后 51 万不提示");
  git(repo, "config", "--unset", "projectConsistency.contextHintTokens");
  append(row(600000));

  // 任务分支上多一句
  git(repo, "switch", "-q", "-c", "task/x");
  assert.match(text(ask("c3")), /在任务分支上,收尾就是做一次检查点。$/);
  git(repo, "switch", "-q", "main");

  // Claude Code 按项目目录找仓库:主线会话的 shell 停在任务 worktree 里时,不附分支那一句,去重记在主线这边
  const wt = path.join(path.dirname(repo), `${path.basename(repo)}-wt`);
  temps.push(wt);
  git(repo, "worktree", "add", "-q", "-b", "task/y", wt);
  const at = (session, cwd, projectDir) => hook({ session_id: session, transcript_path: log, cwd, hook_event_name: "UserPromptSubmit" }, cwd, projectDir);
  assert.match(text(at("p1", wt, repo)), /要不要收尾由用户决定。$/, "项目目录在主线上,cwd 在任务 worktree:按主线算");
  assert.equal(at("p1", repo, repo), null, "去重记在项目目录这边");
  assert.match(text(at("p2", wt, wt)), /在任务分支上,收尾就是做一次检查点。$/, "项目目录就是任务 worktree");
  assert.match(text(at("p3", repo, wt)), /要不要收尾由用户决定。$/, "cwd 落在别的 worktree:说不准在哪条分支上,不附分支那一句");
  // 会话记录放在以启动目录命名的文件夹里:桌面版自建 worktree 的会话,项目目录也指向主目录,按这个文件夹认出它属于任务 worktree
  // 启动目录取完整长名:Windows 的临时目录可能是 8.3 短名(如 GitHub 机器上的 RUNNER~1),Git 记下的 worktree 路径是长名
  const logFrom = (dir) => {
    const d = path.join(path.dirname(repo), fs.realpathSync.native(dir).replace(/[^a-zA-Z0-9]/g, "-"));
    temps.push(d);
    fs.mkdirSync(d, { recursive: true });
    fs.copyFileSync(log, path.join(d, "s.jsonl"));
    return path.join(d, "s.jsonl");
  };
  const from = (session, startDir, cwd) => hook({ session_id: session, transcript_path: logFrom(startDir), cwd, hook_event_name: "UserPromptSubmit" }, cwd, repo);
  assert.match(text(from("w1", wt, wt)), /在任务分支上,收尾就是做一次检查点。$/, "从任务 worktree 启动的会话,项目目录指向主目录也按分支算");
  assert.equal(from("w1", wt, wt), null, "同一会话不再提示");
  assert.ok(fs.existsSync(path.join(git(wt, "rev-parse", "--absolute-git-dir"), "pck-context-hint.json")), "去重记在任务 worktree 自己的 Git 目录");
  assert.match(text(from("w2", repo, wt)), /要不要收尾由用户决定。$/, "从主目录启动、shell 停在任务 worktree:按主线算");
  const sub = path.join(wt, "子目录");
  fs.mkdirSync(sub);
  assert.match(text(from("w3", sub, sub)), /在任务分支上,收尾就是做一次检查点。$/, "从任务 worktree 的子目录启动也认得出");
  git(repo, "worktree", "remove", "--force", wt);

  // 认不出、读不到、不在仓库里:都静默
  fs.writeFileSync(log, "不是 JSON\n{\"type\":\"other\"}\n" + codexRow + "\n");
  assert.equal(ask("g1"), null, "没有 Claude Code 用量记录时静默(Codex 的记录不认)");
  assert.equal(hook({ session_id: "g2", transcript_path: path.join(repo, "没有这个文件.jsonl"), cwd: repo }, repo), null);
  assert.equal(hook({ session_id: "g3", cwd: repo }, repo), null, "输入里没有记录路径时静默");
  assert.equal(hook("", repo), null, "没有输入时静默");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pck-context-hint-外-"));
  temps.push(outside);
  fs.writeFileSync(log, row(500000) + "\n");
  assert.equal(hook({ session_id: "g4", transcript_path: log, cwd: outside }, outside), null, "不在 Git 仓库里时不提示(没处记去重)");
  // 记录很大时只读末尾
  fs.writeFileSync(log, [row(500000), ...Array.from({ length: 6000 }, () => noise), row(100000), ""].join("\n"));
  assert.equal(ask("big"), null, "以最后一条用量为准");

  assert.equal(git(repo, "status", "--porcelain"), "", "不往工作区写东西");
  assert.doesNotMatch(fs.readFileSync(HOOK, "utf8"), /决策 ?\d/, "分发文件不写套件仓库的决策编号");
  console.log("context hint: all checks passed");
} finally {
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
}
