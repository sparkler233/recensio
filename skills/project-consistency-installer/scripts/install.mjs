#!/usr/bin/env node
// 一致性机制 version: 2026-12-12
// 只在步骤 0 已核验的套件源中运行。不执行目标命令。plan 读取 Git 配置和引用，不写 Git。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { loadKit, planFor, read, VERSION } from './install-plan.mjs';

const here = fileURLToPath(import.meta.url);
const source = path.resolve(path.dirname(here), '../../..');
const help = `node install.mjs check <目录>... [--source <已核验的对照套件>]
node install.mjs plan <目录> [--resume <receipt>]
node install.mjs apply <目录> --plan <plan_id> [--resume <receipt>]
node install.mjs finish <目录> --verified <receipt>

check 与 plan 只读。批量 check 只列各项目的差异数量、接线和问题，单项目另有逐文件清单。
按安装器 Skill 核对计划并取得用户同意后再 apply。
apply 只写机制件和已列出的入口改动。按 Skill 验证通过后才用 finish 写 VERSION。
中断后先核对已写文件。原计划的 receipt 可用于 --resume，重新 plan、确认、apply。
退出码 0 成功，1 发现差异、待人工处理或执行失败，2 参数错误。`;

function args(argv) {
  const [command, ...rest] = argv;
  if (argv.length === 1 && ['--help', '-h'].includes(command)) return { help: true };
  const options = { check: ['--source'], plan: ['--resume'], apply: ['--plan', '--resume'], finish: ['--verified'] };
  const opt = {},
    dirs = [];
  if (!Object.hasOwn(options, command)) return null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('-')) {
      if (!options[command].includes(a) || a in opt || !rest[i + 1] || rest[i + 1].startsWith('-')) return null;
      opt[a] = rest[++i];
      if (a !== '--source' && !/^[a-f0-9]{64}$/.test(opt[a])) return null;
    } else if (a) dirs.push(a);
    else return null;
  }
  if (
    !dirs.length ||
    (command !== 'check' && dirs.length !== 1) ||
    (command === 'apply' && !opt['--plan']) ||
    (command === 'finish' && !opt['--verified'])
  )
    return null;
  return { command, dirs, opt };
}

function unchanged(root, file, expected) {
  if (read(root, file) !== expected) throw new Error('concurrent_change:' + file);
}

// 仅为安装计划收集只读线索，不回显姓名、邮箱或远端地址。禁止把父仓库误认作目标仓库。
function gitHints(root) {
  function git(...args) {
    const p = spawnSync('git', ['--no-optional-locks', ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
    return p.status === 0 ? p.stdout.trim() : null;
  }
  const v = git('--version');
  if (!v) return { available: false };
  const top = git('rev-parse', '--show-toplevel');
  const isRoot = top && path.relative(fs.realpathSync.native(top), root) === '';
  return {
    version: v,
    repo: top ? (isRoot ? 'root' : 'parent') : 'none',
    identity_configured: Boolean(git('config', '--get', 'user.name') && git('config', '--get', 'user.email')),
    ...(isRoot
      ? {
          branch: git('symbolic-ref', '--short', '-q', 'HEAD'),
          canonical: git('config', '--local', '--get', 'projectConsistency.canonicalBranch'),
          head: git('rev-parse', '-q', '--verify', 'HEAD'),
          synced: git('rev-parse', '-q', '--verify', 'refs/pck/synced'),
        }
      : {}),
  };
}

// 只保证单文件完整替换。跨文件中断不盲目回滚覆盖新编辑，下次从内容重新计划。
function writeOne(root, file, expected, next, executable = false) {
  const dest = path.join(root, file);
  unchanged(root, file, expected);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  unchanged(root, file, expected);
  const tmp = dest + '.recensio-' + randomUUID() + '.tmp';
  const mode = expected === null ? (executable ? 0o755 : 0o644) & ~process.umask() : fs.lstatSync(dest).mode & 0o777;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, next);
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    unchanged(root, file, expected);
    if (expected === null)
      fs.linkSync(tmp, dest); // 同时有人新建同名文件时只报错
    else fs.renameSync(tmp, dest);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  unchanged(root, file, next);
}

function runOne(kit, dir, command, opt) {
  const { report: r, before, after } = planFor(kit, dir, opt['--resume'] ?? opt['--verified']);
  if (command === 'check') {
    const { plan_id, receipt, ...summary } = r;
    return summary;
  }
  if (command === 'plan') return { ...r, git: gitHints(r.root) };
  if (r.issues.length) return r;
  const written = [];
  const pending = (e) => ({
    root: r.root,
    state: 'pending',
    written,
    error: e.code || e.message,
    next:
      e.message === 'plan_stale'
        ? '计划已过期。重新 plan 并核对变更范围，不使用旧凭据。'
        : '核对磁盘和已写文件，确认是原任务中断后再用原计划 receipt 重新 plan --resume。',
  });
  const files = r.changes.map((c) => c.path).filter((f) => f !== VERSION);
  try {
    if (command === 'finish') {
      if (files.length || opt['--verified'] !== r.receipt) throw new Error('verification_stale');
      if (r.changes.length) {
        writeOne(r.root, VERSION, before[VERSION], after[VERSION]);
        written.push(VERSION);
      }
      const final = planFor(kit, r.root).report;
      if (final.state !== 'current') throw new Error('postcheck_failed');
      return { root: r.root, state: 'current', written, version: kit.version, host_trust: 'unchecked' };
    }
    if (opt['--plan'] !== r.plan_id) throw new Error('plan_stale');
    for (const f of files) {
      writeOne(r.root, f, before[f], after[f], kit.executable.includes(f));
      written.push(f);
    }
    const again = planFor(loadKit(kit.root), r.root, r.receipt).report;
    if (again.issues.length || again.changes.some((c) => c.path !== VERSION)) throw new Error('postcheck_failed');
    return {
      root: r.root,
      state: 'awaiting_verification',
      written,
      receipt: r.receipt,
      version_changed: false,
      next: '按安装器 Skill 验证项目和 hook。验证通过后运行 finish --verified，未通过不要写 VERSION。',
    };
  } catch (e) {
    return pending(e);
  }
}

function main(argv) {
  const parsed = args(argv);
  if (!parsed) {
    console.error(help);
    return 2;
  }
  if (parsed.help) {
    console.log(help);
    return 0;
  }
  const { command, dirs, opt } = parsed;
  const kit = loadKit(opt['--source'] ?? source);
  const results = dirs.map((dir) => {
    try {
      const r = runOne(kit, dir, command, opt);
      if (command !== 'check' || dirs.length === 1) return r;
      const { changes, ...row } = r;
      return { ...row, changes_count: changes.length };
    } catch (e) {
      return { root: dir, state: 'error', error: e.code || e.message };
    }
  });
  const counts = {};
  for (const { state } of results) counts[state] = (counts[state] ?? 0) + 1;
  console.log(
    JSON.stringify({ command, source: { root: kit.root, version: kit.version, revision: kit.date }, counts, results })
  );
  return results.some(
    (r) => ['review', 'pending', 'error'].includes(r.state) || (command === 'check' && r.state !== 'current')
  )
    ? 1
    : 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  console.log(JSON.stringify({ error: e.code || e.message }));
  process.exitCode = 1;
}
