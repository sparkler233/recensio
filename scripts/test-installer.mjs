#!/usr/bin/env node
// 一致性机制 version: 2026-12-24
// 真实 CLI、隔离文件系统与故障注入。测试不触碰其他项目、安装缓存或当前仓库的 Git 状态。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { copies, loadKit, VERSION } from '../skills/project-consistency-installer/scripts/install-plan.mjs';

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
assert.ok(!args.length || (args.length === 2 && args[0] === '--kit'), 'node scripts/test-installer.mjs [--kit DIR]');
const kit = loadKit(args[1] ?? src);
if (args.length) assert.ok(fs.existsSync(path.join(kit.root, 'DISTRIBUTION-MANIFEST.sha256')));
const cli = path.join(kit.root, 'skills/project-consistency-installer/scripts/install.mjs');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'recensio-installer-')));
const claude = '.claude/settings.json',
  codex = '.codex/hooks.json',
  links = '一致性机制/文件联动目录.md';
const get = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
const put = (dir, file, data) => {
  const f = path.join(dir, file);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
};
const make = (name) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  return dir;
};
function snapshot(dir) {
  const all = {};
  function list(prefix) {
    for (const d of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
      const f = prefix + d.name;
      if (d.isDirectory()) list(f + '/');
      else if (d.isSymbolicLink()) all[f] = fs.readlinkSync(path.join(dir, f));
      else all[f] = fs.readFileSync(path.join(dir, f)).toString('base64');
    }
  }
  list('');
  return all;
}
function exec(file, args, expected = 0, cwd = tmp) {
  const r = spawnSync(file, args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(
    r.status,
    expected,
    JSON.stringify({ args, out: r.stdout?.slice(0, 1100), err: r.stderr?.slice(0, 700), error: r.error })
  );
  return r.stdout;
}
function cmd(expected, ...args) {
  return JSON.parse(exec(process.execPath, [cli, ...args], expected));
}
const run = (...args) => cmd(0, ...args).results[0];
const denied = (...args) => cmd(1, ...args).results[0];
const plan = (dir, ...args) => run('plan', dir, ...args);
const apply = (dir, p, ...args) => run('apply', dir, '--plan', p.plan_id, ...args);
const finish = (dir, p) => run('finish', dir, '--verified', p.receipt);
function checked(dir) {
  const node = (...args) => JSON.parse(exec(process.execPath, args, 0, dir));
  exec('git', ['init', '-q'], 0, dir);
  assert.equal(node('.agents/skills/wrapup/scripts/decisions.mjs', 'plan').error, undefined);
  for (const host of ['codex', 'claude'])
    assert.deepEqual(
      node('.agents/skills/wrapup/scripts/scope.mjs', '--overview', '--host', host).startup_check.issues,
      []
    );
  assert.equal(node('.agents/skills/wrapup/scripts/synced-guard.mjs', 'inspect').head, null);
  const result = node('.agents/hooks/selfcheck.mjs', '--json');
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.results.filter((r) => r.status === 'ok').length, 5);
}
let count = 0;
const test = (name, fn) => {
  fn();
  count++;
  console.log('✓ ' + name);
};
const seed = make('空 项目 $&');
let fixture;
function installed(name) {
  const dir = make(name);
  for (const [file, content] of Object.entries(fixture)) put(dir, file, Buffer.from(content, 'base64'));
  return dir;
}

try {
  test('只复制白名单中的项目机制件', () => {
    const files = get(src, 'distribution/manifest.txt')
      .split(/\r?\n/)
      .filter(
        (f) =>
          /^\.agents\//.test(f) ||
          /^\.claude\/commands\/(catchup|wrapup)\.md$/.test(f) ||
          f === '一致性机制/运行规则.md'
      );
    assert.deepEqual([...copies].sort(), files.sort());
  });
  test('空目录只读计划、逐项写入、验收通过才写版本、重复运行零变化', () => {
    const p = plan(seed);
    assert.equal(p.state, 'new');
    assert.ok(['none', 'parent'].includes(p.git.repo));
    assert.deepEqual(snapshot(seed), {});
    assert.equal(p.plan_id, plan(seed).plan_id);
    const a = apply(seed, p);
    assert.equal(a.state, 'awaiting_verification');
    assert.equal(a.receipt, p.receipt);
    assert.deepEqual(
      a.written,
      p.changes.filter((c) => c.path !== VERSION).map((c) => c.path)
    );
    assert.deepEqual(Object.keys(snapshot(seed)).sort(), [...a.written].sort());
    if (process.platform !== 'win32') {
      for (const f of kit.executable)
        assert.equal(fs.statSync(path.join(seed, f)).mode & 0o111, 0o111 & ~process.umask());
    }
    assert.equal(fs.existsSync(path.join(seed, '.git')), false);
    assert.match(get(seed, 'PROJECT.md'), /^# 空 项目 \$&/);
    for (const f of ['AGENTS.md', 'PROJECT.md', links]) assert.doesNotMatch(get(seed, f), /〔|接入时替换|报名资格/);
    assert.equal(get(seed, 'CLAUDE.md'), '@AGENTS.md\n');
    const partial = snapshot(seed);
    checked(seed);
    assert.equal(fs.existsSync(path.join(seed, VERSION)), false);
    assert.deepEqual(finish(seed, a).written, [VERSION]);
    assert.equal(get(seed, VERSION).trim(), kit.version);
    fixture = { ...partial, [VERSION]: Buffer.from(get(seed, VERSION)).toString('base64') };
    const ready = snapshot(seed);
    assert.equal(run('check', seed).state, 'current');
    const p2 = plan(seed);
    assert.equal(p2.git.repo, 'root');
    // 保持 temp 原始拼写，让 8.3 短目录和原生长路径都实际进入安装器。
    const longSeed = fs.realpathSync.native(seed);
    assert.equal(p2.root, longSeed);
    const longPlan = plan(longSeed);
    assert.equal(longPlan.git.repo, 'root');
    assert.equal(longPlan.plan_id, p2.plan_id);
    assert.equal(longPlan.receipt, p2.receipt);
    assert.equal(p2.changes.length, 0);
    assert.deepEqual(apply(seed, p2).written, []);
    assert.deepEqual(finish(seed, p2).written, []);
    assert.deepEqual(snapshot(seed), ready);
    // 模拟 Skill 在文件验收后独立完成已授权的初始提交。只操作临时项目。
    const git = (...args) => exec('git', args, 0, seed).trim();
    const branch = git('symbolic-ref', '--short', 'HEAD');
    git('config', '--local', 'projectConsistency.canonicalBranch', branch);
    git('add', '--', '.');
    git(
      '-c',
      'user.name=Installer test',
      '-c',
      'user.email=installer@example.invalid',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=' + path.join(tmp, 'empty-hooks'),
      'commit',
      '-qm',
      'Initial test project'
    );
    const head = git('rev-parse', 'HEAD');
    exec(process.execPath, ['.agents/skills/wrapup/scripts/synced-guard.mjs', 'advance'], 0, seed);
    assert.equal(git('rev-parse', 'refs/pck/synced'), head);
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(plan(seed).git.synced, head);
    assert.equal(run('check', seed).state, 'current');
  });
  test('父仓库不能误判为当前项目的仓库', () => {
    const outer = make('父目录');
    exec('git', ['init', '-q'], 0, outer);
    const inner = path.join(outer, '子项目');
    fs.mkdirSync(inner);
    const childPlan = plan(inner);
    assert.equal(childPlan.git.repo, 'parent');
    assert.equal(childPlan.git.head, undefined);
    assert.deepEqual(snapshot(inner), {});
  });
  test('旧版升级保留项目正文与用户 hook，补用量提示与 Windows 接线', () => {
    const dir = installed('已有项目'),
      custom = { type: 'command', command: 'echo KEEP' };
    put(dir, VERSION, '2.0.1\n');
    put(dir, 'README.md', '业务说明\n');
    put(
      dir,
      'AGENTS.md',
      '前文\r\n' + get(dir, 'AGENTS.md').replace(kit.date, '2026-10-03').replace(/\n/g, '\r\n') + '后文\r\n'
    );
    put(dir, links, get(dir, links).replace(kit.date, '2026-10-03') + '\n自定义联动\n');
    put(dir, '.gitignore', 'example.bin');
    const c = JSON.parse(get(dir, claude)),
      cod = JSON.parse(get(dir, codex));
    c.hooks.UserPromptSubmit.pop();
    c.hooks.UserPromptSubmit.unshift({ matcher: 'x', hooks: [custom] });
    c.key = '业务设置';
    cod.hooks.SessionStart[0].hooks[0].command = cod.hooks.SessionStart[0].hooks[0].command.replace(
      / --host=codex$/,
      ''
    );
    delete cod.hooks.UserPromptSubmit[0].hooks[0].commandWindows;
    put(dir, claude, JSON.stringify(c));
    put(dir, codex, JSON.stringify(cod));
    fs.unlinkSync(path.join(dir, '.agents/hooks/context-hint.mjs'));
    const p = plan(dir);
    assert.equal(p.state, 'upgrade');
    assert.deepEqual(p.hooks[claude], ['add:context-hint']);
    assert.equal(p.hooks[codex].length, 2);
    const a = apply(dir, p);
    assert.equal(get(dir, VERSION).trim(), '2.0.1');
    assert.equal(get(dir, 'README.md'), '业务说明\n');
    assert.equal(get(dir, 'PROJECT.md'), get(seed, 'PROJECT.md'));
    assert.equal(get(dir, '.gitignore'), 'example.bin\n.claude/worktrees/\n');
    assert.ok(get(dir, 'AGENTS.md').startsWith('前文\r\n') && get(dir, 'AGENTS.md').endsWith('后文\r\n'));
    assert.doesNotMatch(get(dir, 'AGENTS.md'), /(?<!\r)\n/);
    assert.equal(get(dir, links), get(seed, links) + '\n自定义联动\n');
    const merged = JSON.parse(get(dir, claude));
    assert.equal(merged.key, '业务设置');
    assert.deepEqual(merged.hooks.UserPromptSubmit[0], { matcher: 'x', hooks: [custom] });
    assert.deepEqual(JSON.parse(get(dir, codex)), JSON.parse(get(seed, codex)));
    checked(dir);
    finish(dir, a);
    assert.equal(run('check', dir).state, 'current');
  });
  test('更新旧版 Windows 命令时保留第三方配置，定制命令留待复核', () => {
    const dir = installed('旧版 Windows 接线');
    put(dir, VERSION, '2.1.0\n');
    const previous = JSON.parse(get(dir, codex));
    const base = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path (git rev-parse --show-toplevel) '.agents/hooks/run-hook.ps1') ";
    previous.hooks.UserPromptSubmit[0].hooks[0].commandWindows = base + 'parallel-notice';
    previous.hooks.SessionStart[0].hooks[0].commandWindows = base + 'compact-reminder -Codex';
    const other = { type: 'command', command: 'echo KEEP', commandWindows: 'Write-Output KEEP' };
    previous.hooks.UserPromptSubmit[0].hooks.push(other);
    put(dir, codex, JSON.stringify(previous));
    const p = plan(dir);
    assert.equal(p.state, 'upgrade');
    assert.deepEqual(p.hooks[codex], ['update:parallel-notice', 'update:compact-reminder']);
    apply(dir, p);
    const expected = JSON.parse(get(seed, codex));
    expected.hooks.UserPromptSubmit[0].hooks.push(other);
    assert.deepEqual(JSON.parse(get(dir, codex)), expected);
    previous.hooks.SessionStart[0].hooks[0].commandWindows += ' -Verbose';
    put(dir, codex, JSON.stringify(previous));
    const before = snapshot(dir);
    assert.ok(denied('plan', dir).issues.some((i) => i.reason === 'custom_hook:compact-reminder'));
    assert.deepEqual(snapshot(dir), before);
  });
  test('同号差异按内容判断，兼容 CRLF，未知修改不得覆盖', () => {
    const dir = installed('同号');
    const f = '.agents/skills/catchup/agents/openai.yaml';
    put(dir, f, get(dir, f).replace(/\r?\n/g, '\r\n'));
    assert.equal(run('check', dir).state, 'current');
    // 已知历史内容。不能只改新文件的日期来模拟旧版，正文也会随版本迭代。
    put(
      dir,
      f,
      [
        '# 一致性机制 version: 2026-10-03',
        'interface:',
        '  display_name: "Catch Up"',
        '  short_description: "Understand the project and current working state"',
        '  default_prompt: "Use $catchup to restore this repository\'s current project state before continuing."',
        '',
      ].join('\r\n')
    );
    assert.equal(denied('check', dir).state, 'same_version_diff');
    const p = plan(dir);
    assert.deepEqual(p.changes, [{ path: f, action: 'replace_standard' }]);
    put(dir, f, get(dir, f) + '\n# 私有修订\n');
    const before = snapshot(dir);
    assert.equal(denied('apply', dir, '--plan', p.plan_id).issues[0].reason, 'unknown_content');
    assert.deepEqual(snapshot(dir), before);
  });
  test('跨目录不能套用计划，同秒等长修改和验收期间改动使旧凭据失效', () => {
    const x = installed('甲'),
      y = installed('乙');
    for (const dir of [x, y]) {
      put(dir, '.gitignore', 'a=1\n');
      put(dir, VERSION, '2.0.1\n');
    }
    const p = plan(x);
    assert.equal(denied('apply', y, '--plan', p.plan_id).error, 'plan_stale');
    const file = path.join(x, '.gitignore'),
      time = fs.statSync(file).mtime;
    put(x, '.gitignore', 'a=2\n');
    fs.utimesSync(file, time, time);
    const before = snapshot(x);
    assert.equal(denied('apply', x, '--plan', p.plan_id).error, 'plan_stale');
    assert.deepEqual(snapshot(x), before);
    const a = apply(x, plan(x));
    put(x, 'PROJECT.md', get(x, 'PROJECT.md') + '新进展\n');
    assert.equal(denied('finish', x, '--verified', a.receipt).state, 'review');
    assert.equal(get(x, VERSION), '2.0.1\n');
  });
  test('写入中断保留完整旧文件，重新计划只补剩余项，写完后也可恢复', () => {
    const dir = make('故障 注入'),
      p = plan(dir);
    // 在进程内仅给测试用 fs.writeFileSync 加故障，产品命令没有故障开关。
    const preload = path.join(tmp, 'fault.cjs');
    put(
      tmp,
      'fault.cjs',
      `
      const fs=require('node:fs'), write=fs.writeFileSync;
      let n=0;
      fs.writeFileSync=(f,data,...rest)=>{
        if(typeof f==='number' && ++n===3) {
          write(f,data.slice(0,40),...rest);
          throw Object.assign(new Error('interrupted'),{code:'ENOSPC'});
        }
        return write(f,data,...rest);
      };
    `
    );
    const fault = (d, token) =>
      JSON.parse(exec(process.execPath, ['--require', preload, cli, 'apply', d, '--plan', token], 1)).results[0];
    const partial = fault(dir, p.plan_id);
    assert.equal(partial.error, 'ENOSPC');
    assert.equal(partial.written.length, 2);
    assert.equal(Object.keys(snapshot(dir)).length, 2);
    assert.equal(denied('plan', dir).state, 'review');
    const resume = ['--resume', p.receipt];
    const rest = plan(dir, ...resume);
    assert.equal(rest.changes.length, p.changes.length - 2);
    apply(dir, rest, ...resume);
    const ready = plan(dir, ...resume);
    assert.deepEqual(
      ready.changes.map((c) => c.path),
      [VERSION]
    );
    assert.deepEqual(apply(dir, ready, ...resume).written, []);
    finish(dir, p);
    assert.equal(run('check', dir).state, 'current');
    const target = installed('旧文件中断');
    put(target, 'AGENTS.md', get(target, 'AGENTS.md').replace(kit.date, '2026-10-03'));
    put(target, links, get(target, links).replace(kit.date, '2026-10-03'));
    put(target, '.gitignore', '业务文件不可丢\n');
    put(target, VERSION, '2.0.1\n');
    assert.equal(fault(target, plan(target).plan_id).error, 'ENOSPC');
    assert.equal(get(target, '.gitignore'), '业务文件不可丢\n');
    assert.equal(get(target, VERSION), '2.0.1\n');
    assert.deepEqual(
      plan(target).changes.map((c) => c.path),
      ['.gitignore', VERSION]
    );
  });
  test('符号链接、硬链接、同源和目录嵌套均不写入', () => {
    if (process.platform !== 'win32') {
      const dir = make('链接'),
        outside = make('外部');
      fs.symlinkSync(outside, path.join(dir, '.agents'), 'dir');
      assert.match(denied('plan', dir).error, /symlink/);
      assert.deepEqual(snapshot(outside), {});
    }
    const dir = installed('硬链接');
    fs.linkSync(path.join(dir, 'AGENTS.md'), path.join(dir, 'other'));
    assert.match(denied('plan', dir).error, /unsafe_file/);
    for (const d of [kit.root, path.join(kit.root, 'templates')])
      assert.equal(denied('plan', d).error, 'source_target_overlap');
  });
  test('旧版、降级、未标记机制、定制入口及多种共享配置均停下复核', () => {
    const dir = installed('人工复核');
    const cases = [
      [VERSION, '1.3.0', 'legacy_version'],
      [VERSION, '2.0.0-preview.3', 'unsupported_version'],
      [VERSION, '99.0.0', 'downgrade'],
      [VERSION, null, 'unmarked_mechanism'],
      [links, null, 'restore_project_linkage'],
      ['AGENTS.md', null, 'restore_project_rules'],
      ['.gitignore', '.claude/worktrees/\n!.claude/worktrees/project\n', 'check_negated_worktree_rule'],
      ['CLAUDE.md', '我的规则', 'migrate_claude_manually'],
      ['AGENTS.md', get(dir, 'AGENTS.md').replace('本项目使用', '保留这些文字。本项目使用'), 'custom_access_block'],
      ['PROJECT.md', '# 既有业务资料', 'check_decision_sections'],
      [claude, '{"hooks":{},"hooks":{}}', 'lossy_json'],
      [claude, '{"n":9007199254740993}', 'lossy_json'],
      [claude, '{bad', 'invalid_json'],
      [claude, '{"hooks":null}', 'invalid_hook_config'],
      [claude, '{"disableAllHooks":true}', 'hooks_disabled'],
      [claude, get(dir, claude).replace('"command": "node"', '"command": "custom"'), 'custom_hook'],
      ['.codex/config.toml', '[[hooks.SessionStart]]\n', 'check_dual_hook_config'],
      ['.claude/settings.local.json', '{"disableAllHooks":true}', 'hooks_disabled'],
    ];
    for (const [f, data, code] of cases) {
      const fname = path.join(dir, f),
        saved = fs.existsSync(fname) ? get(dir, f) : null;
      if (data === null) fs.unlinkSync(fname);
      else put(dir, f, data);
      const before = snapshot(dir);
      const r = denied('plan', dir);
      assert.ok(
        r.issues.some((i) => i.reason.startsWith(code)),
        JSON.stringify([code, r.issues])
      );
      assert.equal(r.plan_id, undefined);
      assert.equal(denied('apply', dir, '--plan', '0'.repeat(64)).state, 'review');
      assert.deepEqual(snapshot(dir), before);
      if (saved === null) fs.unlinkSync(fname);
      else put(dir, f, saved);
    }
    fs.unlinkSync(path.join(dir, codex));
    put(dir, '.codex/config.toml', '[hooks]\n');
    assert.equal(denied('plan', dir).issues[0].reason, 'check_inline_toml');
    assert.equal(fs.existsSync(path.join(dir, codex)), false);
  });
  test('兼容 BOM、整数键和等值数值，重复键和失真数字仍停下', () => {
    const dir = installed('含 BOM 与 JSON 配置');
    put(dir, 'CLAUDE.md', '\uFEFF@AGENTS.md\r\n');
    put(dir, '.codex/config.toml', 'model = "demo" # hooks in hooks.json\nname = "\\u4e2d\\u6587"\n');
    put(dir, '.claude/settings.local.json', '{"scale":10.0}');
    put(
      dir,
      claude,
      '\uFEFF{"env":{"FOO":"保留","0":"zero"},"x":[10.0,1e1,0.0500,1.0e-8],"note":"{\\"quoted\\":1}"}'
    );
    const before = plan(dir);
    assert.deepEqual(
      before.changes.map((c) => c.path),
      [claude]
    );
    apply(dir, before);
    const result = get(dir, claude);
    assert.equal(result[0], '\uFEFF');
    const obj = JSON.parse(result.slice(1));
    assert.deepEqual(obj.env, { FOO: '保留', 0: 'zero' });
    assert.deepEqual(obj.x, [10, 10, 0.05, 1e-8]);
    assert.equal(run('check', dir).state, 'current');
    for (const invalid of ['{"v":0.1234567890123456789}', '{"a":{"k":1,"\\u006b":1}}', '{"n":1e309}']) {
      put(dir, claude, invalid);
      assert.equal(denied('plan', dir).issues[0].reason, 'lossy_json');
    }
  });
  test('批量只读隔离错误，命令严格限制写入参数', () => {
    const fresh = make('另一个项目');
    const out = cmd(1, 'check', seed, path.join(tmp, '不存在'), fresh);
    assert.deepEqual(out.counts, { current: 1, error: 1, new: 1 });
    assert.ok(out.results.every((row) => !row.plan_id && !row.receipt));
    assert.equal(out.results[0].changes_count, 0);
    assert.ok(out.results[2].changes_count > 0 && !out.results[2].changes);
    for (const args of [
      ['apply', seed],
      ['finish', seed],
      ['check'],
      ['plan', seed, '--force'],
      ['apply', seed, fresh, '--plan', '0'.repeat(64)],
      ['check', seed, '--plan', 'no'],
    ]) {
      exec(process.execPath, [cli, ...args], 2);
    }
    assert.deepEqual(snapshot(fresh), {});
  });
  test('已有正文首次接入、项目接线只追加、用户决定内容前不套空模板', () => {
    const dir = make('已在使用的目录');
    put(dir, 'README.md', '原文');
    assert.equal(denied('plan', dir).issues[0].reason, 'prepare_project_entry');
    const business = '# 资料\n\n## 待提交\n\n(暂无)\n\n## 最近决策\n\n(暂无)\n';
    put(dir, 'PROJECT.md', business);
    put(dir, 'AGENTS.md', '原有约定\n');
    put(dir, claude, '{"thirdParty":"保留"}');
    put(dir, '.codex/config.toml', '# This comment mentions hooks.\n');
    const p = plan(dir);
    assert.equal(p.state, 'initial');
    apply(dir, p);
    assert.equal(get(dir, 'README.md'), '原文');
    assert.equal(get(dir, 'PROJECT.md'), business);
    assert.ok(get(dir, 'AGENTS.md').startsWith('原有约定\n'));
    assert.equal(JSON.parse(get(dir, claude)).thirdParty, '保留');
    assert.equal(get(dir, '.codex/config.toml'), '# This comment mentions hooks.\n');
    assert.equal(get(dir, 'CLAUDE.md'), '@AGENTS.md\n');
    assert.equal(fs.existsSync(path.join(dir, VERSION)), false);
  });
  test('已批准计划不能跨来源变化复用，源文件不全也不能降级执行', () => {
    const alt = make('来源副本'),
      target = make('批准后来源变化');
    put(alt, 'distribution/manifest.txt', get(src, 'distribution/manifest.txt'));
    fs.mkdirSync(path.join(alt, '.git'));
    for (const [f, s] of Object.entries(kit.files)) put(alt, f, s);
    const here = path.join(alt, path.relative(kit.root, cli));
    const p = JSON.parse(exec(process.execPath, [here, 'plan', target])).results[0];
    put(alt, 'LICENSE', get(alt, 'LICENSE') + '\n');
    const stale = JSON.parse(exec(process.execPath, [here, 'apply', target, '--plan', p.plan_id], 1));
    assert.equal(stale.results[0].error, 'plan_stale');
    assert.deepEqual(snapshot(target), {});
    fs.unlinkSync(path.join(alt, copies[0]));
    assert.match(cmd(1, 'check', '--source', alt, target).error, /missing_source/);
  });
  console.log('installer: ' + count + ' groups passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
