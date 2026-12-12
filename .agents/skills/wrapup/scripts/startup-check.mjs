// 一致性机制 version: 2026-12-12
// 启动静态检查:只读文件,不执行 hook、不修复、不写自检通过标记。
import fs from 'node:fs';
import path from 'node:path';

const REQUIRED = [
  'PROJECT.md', '一致性机制/运行规则.md', '.agents/skills/catchup/SKILL.md',
  ...['scope', 'synced-guard', 'synced-ref', 'checkpoints', 'linkage', 'hook-trace'].map(n => `.agents/skills/wrapup/scripts/${n}.mjs`),
];
// 机制的 hook 及其事件;optional 的只在接了线时检查目标,没接不报缺失。
const HOOKS = { 'parallel-notice': { event: 'UserPromptSubmit' }, 'compact-reminder': { event: 'SessionStart' }, 'context-hint': { event: 'UserPromptSubmit', optional: true } };
const EVENTS = new Set(Object.values(HOOKS).map(h => h.event));

export function inspectStartup(root, host, platform = process.platform) {
  const issues = [], unchecked = [];
  const issue = (code, source, extra = {}) => issues.push({ code, source, ...extra });
  function read(rel, optional = false) {
    try {
      const full = path.join(root, rel);
      if (!fs.statSync(full).isFile()) { issue('not_a_file', rel); return null; }
      return fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '');
    } catch (e) {
      if (!(optional && e.code === 'ENOENT')) issue(e.code === 'ENOENT' ? 'file_missing' : 'file_unreadable', rel, { reason: e.code || 'read_failed' });
      return null;
    }
  }
  for (const rel of REQUIRED) read(rel);
  if (!['codex', 'claude'].includes(host)) {
    unchecked.push({ code: 'host_unknown' });
    return { host: 'unknown', issues, unchecked };
  }
  // 项目级 JSON 可静态解析;其他宿主、用户级配置与信任状态不推断。
  const sources = host === 'claude' ? ['.claude/settings.json', '.claude/settings.local.json'] : ['.codex/hooks.json'];
  const handlers = [];
  let hasConfig = false, uncertain = false;
  for (const source of sources) {
    const text = read(source, true);
    if (text === null) continue;
    hasConfig = true;
    let data;
    try { data = JSON.parse(text); } catch { issue('invalid_json', source); uncertain = true; continue; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) { issue('invalid_hook_config', source); uncertain = true; continue; }
    if (data.disableAllHooks === true) issue('hooks_disabled', source);
    if (data.hooks === undefined) continue;
    if (!data.hooks || typeof data.hooks !== 'object' || Array.isArray(data.hooks)) { issue('invalid_hooks_shape', source); uncertain = true; continue; }
    for (const [event, groups] of Object.entries(data.hooks)) {
      if (!EVENTS.has(event)) continue;
      if (!Array.isArray(groups)) { issue('invalid_event_shape', source, { event }); uncertain = true; continue; }
      for (const group of groups) {
        if (!Array.isArray(group?.hooks)) { issue('invalid_handler_group', source, { event }); uncertain = true; continue; }
        for (const h of group.hooks) {
          if (!h || (h.type && h.type !== 'command')) continue;
          const command = host === 'codex' && platform === 'win32' ? h.commandWindows : h.command;
          const args = h.args === undefined ? [] : h.args;
          const all = [h.command, h.commandWindows, ...(Array.isArray(args) ? args : [])].filter(x => typeof x === 'string').join(' ');
          if (!/\.agents[\\/]hooks[\\/]|一致性机制[\\/]hooks[\\/]/.test(all)) continue;
          if (typeof command !== 'string' || !command.trim() || !Array.isArray(args) || args.some(a => typeof a !== 'string')) {
            issue('invalid_handler_command', source, { event }); continue;
          }
          const active = [command, ...args].join(' ').replace(/\\/g, '/');
          const refs = [...active.matchAll(/(?:\.agents\/hooks\/[A-Za-z0-9_.-]+\.(?:mjs|ps1))/g)].map(m => m[0]);
          if (!refs.length) { unchecked.push({ code: 'custom_hook_command', source, event }); uncertain = true; continue; }
          // 只解释项目相对路径及安装器使用的根目录写法,不猜自定义绝对路径。
          const localRefs = refs.every(rel => {
            const prefix = active.slice(0, active.indexOf(rel));
            return /(?:^|[\s"'])$/.test(prefix) || prefix.endsWith('${CLAUDE_PROJECT_DIR}/') || prefix.endsWith('$(git rev-parse --show-toplevel)/');
          });
          if (!localRefs) { unchecked.push({ code: 'custom_hook_path', source, event }); uncertain = true; continue; }
          for (const rel of new Set(refs)) read(rel);
          const name = Object.keys(HOOKS).find(n => HOOKS[n].event === event && (refs.includes(`.agents/hooks/${n}.mjs`) ||
            (refs.includes('.agents/hooks/run-hook.ps1') && new RegExp(`(?:^|[\\s"'])${n}(?:$|[\\s"'])`).test(active))));
          if (name) { read(`.agents/hooks/${name}.mjs`); handlers.push(name); }
          else issue('unexpected_hook_target', source, { event });
        }
      }
    }
  }
  if (host === 'codex') {
    const toml = read('.codex/config.toml', true);
    if (toml !== null && /^\s*(?:\[{1,2}\s*)?(?:hooks|["']hooks["']|"(?:[^"\\]|\\.)*\\[uU][0-9a-fA-F]{4}[^"]*")\s*[.\]=]/m.test(toml)) {
      // 只把键名、表头或含转义的可疑键当作待核对项，值与注释提到 hooks 不影响 JSON 检查。
      unchecked.push({ code: 'toml_hooks_not_checked', source: '.codex/config.toml' });
      uncertain = true;
    }
  }
  if (!uncertain) {
    if (!hasConfig) issue('hook_config_missing', sources[0]);
    else for (const [name, h] of Object.entries(HOOKS)) if (!h.optional && !handlers.includes(name)) issue('mechanism_hook_missing', sources[0], { event: h.event });
  }
  // 不重复报告同一路径在多个接线项中出现的问题。
  return { host, issues: [...new Map(issues.map(x => [JSON.stringify(x), x])).values()], unchecked };
}
