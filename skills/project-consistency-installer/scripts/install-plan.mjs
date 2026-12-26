// 一致性机制 version: 2026-12-26
// 文件计划只读。以安装器自己的清单限定读写范围，不执行目标里的命令，不输出配置或项目正文。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const VERSION = '一致性机制/VERSION';
const RULES = '一致性机制/运行规则.md';
const LINKS = '一致性机制/文件联动目录.md';
const LICENSE = '一致性机制/LICENSE.project-consistency-kit';
const CLAUDE = '.claude/settings.json',
  CODEX = '.codex/hooks.json';
const TOML = '.codex/config.toml',
  LOCAL = '.claude/settings.local.json';
const SKILL = 'skills/project-consistency-installer/SKILL.md';
const MIGRATION = 'skills/project-consistency-installer/references/migration.md';
const INSTALLER = 'skills/project-consistency-installer/scripts/';
const hookFiles = [
  'compact-reminder.mjs',
  'parallel-notice.mjs',
  'context-hint.mjs',
  'run-hook.ps1',
  'selfcheck.mjs',
];
export const copies = [
  ...['catchup', 'wrapup'].flatMap((name) => [
    '.agents/skills/' + name + '/SKILL.md',
    '.agents/skills/' + name + '/agents/openai.yaml',
    '.claude/commands/' + name + '.md',
  ]),
  '.agents/skills/wrapup/references/document-maintenance.md',
  ...[
    'checkpoints',
    'decisions',
    'hook-trace',
    'linkage',
    'scope',
    'startup-check',
    'synced-guard',
    'synced-ref',
    'task',
  ].map((name) => '.agents/skills/wrapup/scripts/' + name + '.mjs'),
  ...hookFiles.map((name) => '.agents/hooks/' + name),
  RULES,
];
const inputs = [
  ...copies,
  VERSION,
  CLAUDE,
  CODEX,
  SKILL,
  'LICENSE',
  'templates/AGENTS.md',
  'templates/PROJECT.md',
  'templates/' + LINKS,
];
const targets = [
  ...copies,
  'AGENTS.md',
  'CLAUDE.md',
  'PROJECT.md',
  LINKS,
  LICENSE,
  CLAUDE,
  CODEX,
  TOML,
  LOCAL,
  '.gitignore',
  VERSION,
];
// 仅用来认出未改过的旧机制文件。哈希按路径分组，只有这里比较时统一行尾。
const old = JSON.parse(fs.readFileSync(new URL('./known-files.json', import.meta.url), 'utf8'));
export const hash = (data) => createHash('sha256').update(data).digest('hex');
const lf = (s) => s.replace(/\r\n/g, '\n');
const newline = (s) => (s?.includes('\r\n') ? '\r\n' : '\n');
const revision = (s) => s?.match(/^<!-- 一致性机制 version: (\d{4}-\d\d-\d\d) -->\r?$/m)?.[1] ?? null;
const record = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
const ensure = (ok, code) => {
  if (!ok) throw new Error(code);
};

export function directory(dir) {
  ensure(fs.lstatSync(dir).isDirectory(), 'not_a_plain_directory');
  // Windows 的普通 realpath 会保留 8.3 短名，Git 返回长名。计划、验收和目录重叠检查必须使用同一份路径。
  return fs.realpathSync.native(dir);
}

// 目标可能有链接、目录、FIFO、非 UTF-8 或多硬链接文件，均不代替用户迁移。
export function read(root, rel) {
  let here = root;
  const parts = rel.split('/');
  for (let i = 0; i < parts.length; i++) {
    here = path.join(here, parts[i]);
    const st = fs.lstatSync(here, { throwIfNoEntry: false });
    if (!st) return null;
    ensure(!st.isSymbolicLink(), 'symlink:' + rel);
    if (i !== parts.length - 1) ensure(st.isDirectory(), 'not_directory:' + rel);
    else {
      ensure(st.isFile() && st.nlink === 1, 'unsafe_file:' + rel);
      ensure(st.size <= 8 * 1024 * 1024, 'file_too_large:' + rel);
    }
  }
  const bytes = fs.readFileSync(here);
  const text = bytes.toString('utf8');
  ensure(!text.includes('\0') && Buffer.from(text).equals(bytes), 'not_utf8:' + rel);
  return text;
}

function partsOf(v) {
  ensure(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(v), 'unsupported_version');
  return v.split('.').map((n) => BigInt(n));
}
function compare(a, b) {
  const right = partsOf(b);
  for (const [i, n] of partsOf(a).entries()) if (n !== right[i]) return n > right[i] ? 1 : -1;
  return 0;
}

// 已由 Skill 步骤 0 验证的来源。在每次命令中再核对将用到的文件和版本，缓存被替换时旧计划失效。
export function loadKit(dir) {
  const root = directory(dir);
  const files = {};
  for (const rel of inputs) {
    files[rel] = read(root, rel);
    ensure(files[rel] !== null && files[rel].length, 'missing_source:' + rel);
  }
  const version = files[VERSION].trim(),
    date = revision(files[RULES]);
  ensure(
    compare(version, '2.1.0') >= 0 && date && files[SKILL].match(/^  version: "([^"]+)"\r?$/m)?.[1] === version,
    'source_version_mismatch'
  );
  // check 还可以拿已验证的旧正式包作对照，它没有随新版安装器新增的脚本。
  if (compare(version, '2.2.0') >= 0) {
    files[MIGRATION] = read(root, MIGRATION);
    ensure(revision(files[MIGRATION]) === date, 'source_revision_mismatch:' + MIGRATION);
    for (const f of ['install.mjs', 'install-plan.mjs', 'known-files.json']) {
      files[INSTALLER + f] = read(root, INSTALLER + f);
      ensure(files[INSTALLER + f], 'missing_source:' + INSTALLER + f);
    }
  }
  const metadata = read(root, 'DISTRIBUTION-METADATA.txt');
  let identity;
  if (metadata !== null) {
    const manifest = read(root, 'DISTRIBUTION-MANIFEST.sha256');
    ensure(manifest, 'missing_source_checksums');
    const entries = lf(metadata)
      .trim()
      .split('\n')
      .map((line) => line.split('='));
    const info = Object.fromEntries(entries);
    ensure(
      Object.keys(info).length === entries.length &&
        ['1', '2'].includes(info.schema) &&
        info.dirty === 'false' &&
        info.kit_version === version &&
        info.mechanism_revision === date &&
        (!/^v\d+\./.test(info.source_ref) || info.source_ref === 'v' + version) &&
        info.source_repository === 'https://github.com/sparkler233/recensio.git' &&
        /^[0-9a-f]{40}$/.test(info.source_commit),
      'invalid_source_metadata'
    );
    const sums = new Set(lf(manifest).split('\n'));
    for (const [f, content] of Object.entries({ ...files, 'DISTRIBUTION-METADATA.txt': metadata })) {
      ensure(sums.has(hash(content) + '  ' + f), 'source_checksum_mismatch:' + f);
    }
    identity = hash(manifest);
  } else {
    const list = read(root, 'distribution/manifest.txt');
    ensure(fs.existsSync(path.join(root, '.git')) && list !== null, 'not_kit_checkout');
    const allowed = new Set(lf(list).split('\n'));
    for (const file of Object.keys(files)) ensure(allowed.has(file), 'source_not_listed:' + file);
    identity = hash(list);
  }
  for (const f of [...copies, SKILL, 'templates/' + LINKS]) {
    const stamp = files[f].match(/^(?:<!-- |# |\/\/ )一致性机制 version: (\d{4}-\d\d-\d\d)/m);
    ensure(stamp?.[1] === date, 'source_revision_mismatch:' + f);
  }
  ensure(files['templates/AGENTS.md'].includes('接入 begin (version: ' + date + ')'), 'source_block_mismatch');
  const executable = copies.filter((f) => files[f].startsWith('#!') && fs.statSync(path.join(root, f)).mode & 0o111);
  return {
    root,
    files,
    version,
    date,
    executable,
    id: hash(JSON.stringify([root, identity, files, old, executable])),
  };
}

// 将等值的十进制写法化为同一个有效数字和幂，避免 10.0、1e1 或整数键排序引起误报。
function decimal(raw) {
  const [base, power = '0'] = raw.toLowerCase().split('e');
  const [whole, fraction = ''] = base.replace('-', '').split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  const significant = digits.replace(/0+$/, '');
  const sign = base.startsWith('-') ? '-' : '';
  if (!significant) return sign + '0';
  return sign + significant + 'e' + (Number(power) - fraction.length + digits.length - significant.length);
}

function parseConfig(text) {
  text = text.replace(/^\uFEFF/, '');
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new Error('invalid_json');
  }
  ensure(record(obj) && (!Object.hasOwn(obj, 'hooks') || record(obj.hooks)), 'invalid_hook_config');
  // 已由 JSON.parse 验证语法。按对象层级查重、按每个数值检查无损回写，不依赖对象的键顺序。
  const keys = [];
  for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"(?:\s*:)?|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (token === '{') keys.push(new Set());
    else if (token === '}') keys.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1)),
        seen = keys[keys.length - 1];
      ensure(!seen.has(key), 'lossy_json');
      seen.add(key);
    } else if (token[0] !== '"') {
      const n = Number(token);
      ensure(Number.isFinite(n) && decimal(token) === decimal(String(n)), 'lossy_json');
    }
  }
  ensure(obj.disableAllHooks !== true, 'hooks_disabled');
  return obj;
}

function hookName(h) {
  const cmd = [h.command, h.commandWindows, ...(Array.isArray(h.args) ? h.args : [])].join(' ').replaceAll('\\', '/');
  return (
    cmd.match(/(?:^|\/)(parallel-notice|compact-reminder|context-hint)\.mjs\b/)?.[1] ??
    cmd.match(/run-hook\.ps1[^ ]*\s+(parallel-notice|compact-reminder)\b/)?.[1] ??
    null
  );
}
function legacyCodex(h, expected) {
  if (h.type !== 'command' || Object.keys(h).some((k) => !Object.hasOwn(expected, k))) return false;
  // 2.0.x 和 2.1.x 使用同一条 Windows 命令。按事件逐字识别，不吞掉额外参数。
  const name = hookName(expected);
  const previous =
    "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path (git rev-parse --show-toplevel) '.agents/hooks/run-hook.ps1') " +
    name + (name === 'compact-reminder' ? ' -Codex' : '');
  return (
    [expected.command, expected.command.replace(/ --host=codex$/, '')].includes(h.command) &&
    (h.commandWindows === undefined ||
      [expected.commandWindows, previous].some(
        (cmd) => h.commandWindows === cmd || h.commandWindows === cmd.replace(/ -Codex$/, '')
      )) &&
    (h.timeout === expected.timeout || h.timeout === undefined)
  );
}

function mergeHooks(file, current, standard) {
  const expected = new Map();
  for (const [event, groups] of Object.entries(parseConfig(standard).hooks)) {
    for (const group of groups) for (const h of group.hooks) expected.set(hookName(h), { event, h });
  }
  ensure(expected.size === (file === CLAUDE ? 3 : 2) && !expected.has(null), 'invalid_source_hooks');
  const obj = parseConfig(current ?? standard),
    seen = new Set(),
    edits = [];
  obj.hooks ??= {};
  for (const [event, groups] of Object.entries(obj.hooks)) {
    ensure(Array.isArray(groups), 'invalid_event');
    for (const group of groups) {
      ensure(Array.isArray(group?.hooks), 'invalid_group');
      for (const [i, h] of group.hooks.entries()) {
        ensure(record(h), 'invalid_handler');
        const name = hookName(h);
        if (!name) {
          const command = [h.command, h.commandWindows, h.args].join(' ');
          ensure(
            !/run-hook\.ps1|(?:parallel-notice|compact-reminder|context-hint)\.mjs/.test(command),
            'check_custom_hook'
          );
          continue;
        }
        const spec = expected.get(name);
        ensure(spec && spec.event === event && !seen.has(name) && !group.matcher, 'ambiguous_hook:' + name);
        seen.add(name);
        if (isDeepStrictEqual(h, spec.h)) continue;
        ensure(file === CODEX && legacyCodex(h, spec.h), 'custom_hook:' + name);
        group.hooks[i] = spec.h;
        edits.push('update:' + name);
      }
    }
  }
  for (const [name, spec] of expected) {
    if (seen.has(name)) continue;
    (obj.hooks[spec.event] ??= []).push({ hooks: [spec.h] });
    edits.push('add:' + name);
  }
  if (current === null) return { text: standard, edits: [...expected.keys()].map((n) => 'add:' + n) };
  if (!edits.length) return { text: current, edits };
  const indent = current.match(/\n([ \t]+)"/)?.[1] || 2;
  const text = (JSON.stringify(obj, null, indent) + '\n').replaceAll('\n', newline(current));
  return { text: current.startsWith('\uFEFF') ? '\uFEFF' + text : text, edits };
}

function bootstrap(files, name) {
  ensure(!/[\r\n]/.test(name), 'invalid_project_name');
  const project = lf(files['templates/PROJECT.md'])
    .split('\n')
    .filter((l) => !l.startsWith('> 接入时') && !l.startsWith('〔说明位置') && !l.startsWith('| 〔'))
    .map((l) =>
      l.startsWith('〔交付物')
        ? '项目目标和范围待明确。'
        : l.startsWith('〔当前阶段')
          ? '项目刚建立，具体工作待确定。'
          : l
    )
    .join('\n')
    .replace('〔项目名〕', () => name)
    .replace(/\n{3,}/g, '\n\n');
  const agents =
    lf(files['templates/AGENTS.md'])
      .split('## 工作约定')[0]
      .replace(/^> 接入时.*\n\n/m, '')
      .replace('〔项目名〕', () => name)
      .trimEnd() + '\n';
  const links = lf(files['templates/' + LINKS])
    .replace(/^\| 〔.*\n/m, '')
    .replace(/^〔只记录实际[\s\S]*?(?=^## 套件升级边界)/m, '暂无项目特有的联动规则。\n\n');
  return { 'PROJECT.md': project, 'AGENTS.md': agents, [LINKS]: links, 'CLAUDE.md': '@AGENTS.md\n' };
}
function mergeBlock(current, template) {
  const block = /<!-- 一致性机制:接入 begin \(version: \d{4}-\d\d-\d\d\) -->[\s\S]*?<!-- 一致性机制:接入 end -->/;
  const standard = template.match(block)?.[0];
  ensure(standard, 'missing_block_template');
  const nl = newline(current);
  if (!current.includes('一致性机制:接入'))
    return current + (current.endsWith('\n') ? nl : nl + nl) + standard.replaceAll('\n', nl) + nl;
  const found = current.match(block)?.[0];
  const plain = (t) => lf(t).replace(/version: \d{4}-\d\d-\d\d/, 'version: DATE');
  ensure(
    found && current.split('一致性机制:接入').length === 3 && plain(found) === plain(standard),
    'custom_access_block'
  );
  return current.replace(block, () => standard.replaceAll('\n', nl));
}

export function planFor(kit, dir, resume = null) {
  const root = directory(dir);
  const nested = (a, b) => {
    const d = path.relative(a, b);
    return !d || (!d.startsWith('..' + path.sep) && d !== '..' && !path.isAbsolute(d));
  };
  ensure(
    !nested(root, kit.root) && !nested(kit.root, root) && root !== path.parse(root).root,
    'source_target_overlap'
  );
  const before = Object.fromEntries(targets.map((f) => [f, read(root, f)]));
  const after = { ...before },
    issues = [],
    notes = [],
    hooks = {};
  const issue = (path, reason) => issues.push({ path, reason });
  const attempt = (file, fn) => {
    try {
      after[file] = fn();
    } catch (e) {
      issue(file, e.message);
    }
  };
  const target = before[VERSION]?.trim() ?? null,
    date = revision(before[RULES]);
  const fresh = target === null;
  const empty = fresh && !fs.readdirSync(root).some((f) => f !== '.git' && f !== '.DS_Store');
  const docs = bootstrap(kit.files, path.basename(root));
  if (!fresh) {
    try {
      if (compare(target, '2.0.0') < 0) issue(VERSION, 'legacy_version');
      else if (compare(target, kit.version) > 0) issue(VERSION, 'downgrade');
    } catch {
      issue(VERSION, 'unsupported_version');
    }
    if (date && date > kit.date) issue(RULES, 'newer_revision');
  }
  for (const f of copies) {
    const text = before[f],
      src = kit.files[f];
    if (text !== null && lf(text) === lf(src)) continue;
    if (text !== null && !old[f]?.includes(hash(lf(text)))) {
      issue(f, 'unknown_content');
      continue;
    }
    after[f] = src;
  }
  if (before[LICENSE] === null) after[LICENSE] = kit.files.LICENSE;
  else if (lf(before[LICENSE]) !== lf(kit.files.LICENSE)) notes.push('existing_license_preserved');
  if (before['PROJECT.md'] === null) {
    if (empty || (fresh && resume)) after['PROJECT.md'] = docs['PROJECT.md'];
    else issue('PROJECT.md', 'prepare_project_entry');
  } else if (!['待提交', '最近决策'].every((s) => new RegExp('^#{2,6}\\s+.*' + s, 'm').test(before['PROJECT.md'])))
    issue('PROJECT.md', 'check_decision_sections');
  attempt('AGENTS.md', () => {
    if (before['AGENTS.md'] !== null) return mergeBlock(before['AGENTS.md'], docs['AGENTS.md']);
    ensure(fresh, 'restore_project_rules');
    return docs['AGENTS.md'];
  });
  if (before['CLAUDE.md'] === null) after['CLAUDE.md'] = docs['CLAUDE.md'];
  else if (!/^@AGENTS\.md(?:\r?\n)?$/.test(before['CLAUDE.md'].replace(/^\uFEFF/, '')))
    issue('CLAUDE.md', 'migrate_claude_manually');
  attempt(LINKS, () => {
    const link = before[LINKS];
    if (link === null) {
      ensure(fresh, 'restore_project_linkage');
      return docs[LINKS];
    }
    ensure(link.match(/^<!-- 一致性机制 version: \d{4}-\d\d-\d\d -->\r?$/gm)?.length === 1, 'check_linkage_marker');
    return link.replace(
      /^<!-- 一致性机制 version: \d{4}-\d\d-\d\d -->/m,
      '<!-- 一致性机制 version: ' + kit.date + ' -->'
    );
  });
  const ignore = before['.gitignore'] ?? '',
    nl = newline(ignore);
  if (/^!\/?\.claude\/(?:worktrees|\*)/m.test(ignore)) issue('.gitignore', 'check_negated_worktree_rule');
  else if (!/^\/?\.claude\/worktrees\/?\r?$/m.test(ignore))
    after['.gitignore'] = ignore + (ignore && !ignore.endsWith('\n') ? nl : '') + '.claude/worktrees/' + nl;
  if (before[LOCAL] !== null) {
    try {
      const local = parseConfig(before[LOCAL]);
      if (/\.agents[\\/]hooks|一致性机制[\\/]hooks/.test(JSON.stringify(local.hooks)))
        issue(LOCAL, 'check_local_hooks');
    } catch (e) {
      issue(LOCAL, e.message);
    }
  }
  for (const file of [CLAUDE, CODEX]) {
    attempt(file, () => {
      if (
        file === CODEX &&
        /^\s*(?:\[{1,2}\s*)?(?:hooks|["']hooks["']|"(?:[^"\\]|\\.)*\\[uU][0-9a-fA-F]{4}[^"]*")\s*[.\]=]/m.test(
          before[TOML] ?? ''
        )
      )
        throw new Error(before[CODEX] === null ? 'check_inline_toml' : 'check_dual_hook_config');
      const merged = mergeHooks(file, before[file], kit.files[file]);
      if (merged.edits.length) hooks[file] = merged.edits;
      return merged.text;
    });
  }
  if (target !== kit.version) after[VERSION] = kit.files[VERSION];
  // 恢复凭据只对应本次准备写出的内容。遗留的无版本项目不能只凭存在几个文件就当作中断的新装。
  const receipt = hash(JSON.stringify([kit.id, root, before[VERSION], after]));
  const traces =
    copies.some((f) => before[f] !== null) ||
    before[LINKS] !== null ||
    before[LICENSE] !== null ||
    before['AGENTS.md']?.includes('一致性机制:接入') ||
    fs.existsSync(path.join(root, '一致性机制'));
  if (fresh && traces && !resume) issue(VERSION, 'unmarked_mechanism');
  if (resume && receipt !== resume) issue(VERSION, 'receipt_mismatch');
  const changed = targets.filter((f) => before[f] !== after[f]);
  const changes = changed.map((f) => ({
    path: f,
    action:
      f === VERSION
        ? 'stamp_last'
        : before[f] === null
          ? 'create'
          : copies.includes(f)
            ? 'replace_standard'
            : 'merge',
  }));
  const state = issues.length
    ? 'review'
    : !changed.length
      ? 'current'
      : empty
        ? 'new'
        : fresh
          ? 'initial'
          : target === kit.version
            ? 'same_version_diff'
            : 'upgrade';
  const id = hash(JSON.stringify([kit.id, root, before, after, issues, empty]));
  const report = { root, state, target_version: target, revision: date, issues, changes, hooks, notes };
  if (!issues.length) Object.assign(report, { plan_id: id, receipt });
  return { report, before, after };
}
