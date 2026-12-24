#!/usr/bin/env node
// 一致性机制 version: 2026-12-24
// 用量提示 hook:每轮开始时运行,只接在 Claude Code 的 UserPromptSubmit。
// 从 Claude Code 的会话记录里读出上下文已经用了多少;过线时提示一次,同时给模型(additionalContext)和用户(systemMessage)。
// 只报用量和一句做法:手上的事是否到了一个段落由模型判断,要不要收尾由用户决定;不保存任何工作内容,不做 Git 改动。
// Codex 不接:它压缩频繁,用量回落后会反复提示。
// 会话记录是宿主的内部格式,没有公开约定:读不到、认不出就不提示,不阻塞宿主;意外出错只在 Git 目录留一行失败记录。
// Claude Code 的记录里没有窗口大小,按 token 数提示,默认一条线 55 万;可用 Git 配置改(逗号分隔):
//   git config projectConsistency.contextHintTokens "550000"
// 同一条线在一个会话里只提示一次;用量跌到线的一半以下(上下文被压缩)后重新计,宿主清掉旧的思考内容那种小幅回落不算。
// 去重记录放在本 worktree 的 Git 目录(pck-context-hint.json)。后台任务回报等自动消息触发的一轮(提示词以 `<标签` 开头)不提示、不记录,
// 免得提示落在没有用户的回合里、却已记为提示过。
// 仓库按会话启动时所在的 worktree 找(见 hook-trace.mjs 的 hookStartDir);会话的 shell 停在别的 worktree 里时,说不准会话在哪条分支上工作,不附分支那一句。

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { gitIn } from "../skills/wrapup/scripts/checkpoints.mjs";
import { readHookInput, traceFailure, hookStartDir } from "../skills/wrapup/scripts/hook-trace.mjs";

const DEFAULT_TOKENS = [550000];
const TAILS = [1024 * 1024, 8 * 1024 * 1024]; // 先读末尾 1 MB,找不到用量记录再读 8 MB
const KEEP_SESSIONS = 20;

// 输出只用 ASCII(中文转成 \uXXXX):Windows PowerShell 5.1 经管道转发时按系统代码页解码,非 ASCII 会被解乱
function asciiJson(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// 一行记录里的用量(token 数);不是本会话的用量记录时返回 null。
// Claude Code:{"type":"assistant","message":{"usage":{...}}};子代理(isSidechain)有自己的上下文,不算
function usageOf(entry) {
  if (!entry || entry.type !== "assistant" || entry.isSidechain || !entry.message?.usage) return null;
  const u = entry.message.usage;
  const used = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"].reduce((n, k) => n + (Number(u[k]) || 0), 0);
  return used > 0 ? used : null;
}

// 读记录文件末尾,返回最后一条用量
function lastUsage(file) {
  let size;
  try { size = fs.statSync(file).size; } catch { return null; }
  for (const span of TAILS) {
    const start = Math.max(0, size - span);
    let text;
    try {
      const fd = fs.openSync(file, "r");
      try { const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start); text = buf.toString("utf8"); } finally { fs.closeSync(fd); }
    } catch { return null; }
    const rows = text.split("\n");
    for (let i = rows.length - 1; i >= (start > 0 ? 1 : 0); i -= 1) { // 从中间读起时第一行可能不完整,跳过
      if (!rows[i].trim()) continue;
      let entry;
      try { entry = JSON.parse(rows[i]); } catch { continue; }
      const used = usageOf(entry);
      if (used) return used;
    }
    if (start === 0) break;
  }
  return null;
}

const thresholds = (s) => {
  const list = (s || "").split(",").map((x) => Number(x.trim())).filter((x) => x > 0).sort((a, b) => a - b);
  return list.length ? list : DEFAULT_TOKENS;
};
const wan = (n) => `${(n / 10000).toFixed(n >= 100000 ? 0 : 1)} 万`;

function main() {
  const input = readHookInput("context-hint");
  if (typeof input.prompt === "string" && /^\s*<[a-z][\w-]*[\s>]/i.test(input.prompt)) return null; // 自动消息触发的一轮
  const transcript = input.transcript_path;
  if (!transcript || typeof transcript !== "string") return null;
  const used = lastUsage(transcript);
  if (!used) return null;

  const git = gitIn(hookStartDir(input));
  const ok = (args) => { const r = git(args); return r.status === 0 ? r.out.trim() : ""; };
  const gitDir = ok(["rev-parse", "--absolute-git-dir"]);
  if (!gitDir) return null; // 不在 Git 仓库里:没处记去重,宁可不提示
  const statePath = path.join(gitDir, "pck-context-hint.json");

  const lines = thresholds(ok(["config", "--get", "projectConsistency.contextHintTokens"]));
  const level = lines.filter((x) => used >= x).length; // 已经过了几条线
  const session = String(input.session_id || "nosession").slice(0, 160);
  let state = {};
  try { state = JSON.parse(fs.readFileSync(statePath, "utf8")); } catch {}
  if (!state || typeof state !== "object" || Array.isArray(state)) state = {};
  const seen = Number(state[session]?.level) || 0;
  // 过了新的线就提示;用量回落时只更新记录、不提示,跌到线的一半以下这条线才重新计
  const now = level > seen ? level : Math.min(seen, lines.filter((x) => used >= x / 2).length);
  if (now === seen) return null;
  const keep = Object.entries(state).filter(([k]) => k !== session).slice(-(KEEP_SESSIONS - 1));
  const next = Object.fromEntries([...keep, [session, { level: now, at: new Date().toISOString() }]]);
  try { fs.writeFileSync(statePath, JSON.stringify(next)); } catch (e) {
    traceFailure("context-hint", `hint state not saved: ${e.code || e.message}`, gitDir);
    return null; // 记不下来就不提示,免得每轮都重复
  }
  if (now < seen) return null;

  const parts = [`[一致性机制] 本会话的上下文已用约 ${wan(used)} token。手上的事到一个段落时,向用户建议收尾(wrapup);收尾后可以开新会话用 catchup 接上,比压缩后继续更稳妥。要不要收尾由用户决定。`];
  const canonical = ok(["config", "--get", "projectConsistency.canonicalBranch"]);
  const current = ok(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const top = ok(["rev-parse", "--show-toplevel"]);
  const cwdTop = input.cwd ? gitIn(input.cwd)(["rev-parse", "--show-toplevel"]) : null;
  const elsewhere = cwdTop && cwdTop.status === 0 && path.resolve(cwdTop.out.trim()) !== path.resolve(top);
  if (canonical && current && current !== canonical && !elsewhere) parts.push("在任务分支上,收尾就是做一次检查点。");
  return parts.join("");
}

try {
  const text = main();
  if (text) process.stdout.write(asciiJson({ systemMessage: text, hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text } }));
} catch (error) {
  // 提示只是补充信息,任何意外都静默,只留一行记录
  traceFailure("context-hint", error);
}
process.exitCode = 0;
