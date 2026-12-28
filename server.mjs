/**
 * gemini-local-mcp — 本地 MCP 服务端
 *
 * 作用：把若干目录（多根目录，2026-12-25 起支持）以「全目录可读可写」的方式暴露给 Gemini，
 *      对外通过 Tailscale Funnel 提供全公网 HTTPS 入口，登录由 OAuth 2.1 + 密码门禁保护。
 *
 * 安全边界（四道）：
 *   1) 路径沙盒：路径经 realpath 校验，必须落在某个可访问根目录内，禁止 .. 与软链接越权
 *   2) 写入范围：根目录内全部文件可读写（原白名单已放开；仍保留 512KB / 300 行防误操作上限）
 *   3) 禁止任意 shell：run_build_check 只调用固定的构建脚本，参数走布尔白名单
 *   4) OAuth + 密码：/mcp 必须带有效 bearer token；授权页需输入 LOGIN_PASSWORD
 *
 * 启动：
 *   node server.mjs                              # 用 DEFAULT_PROJECT_DIRS（默认 D:\Ruanjian\AI\Antigravity + E:\1AI\XiaomiCloudSyncFile）
 *   node server.mjs --project "D:\a" --project "E:\b"  # 可重复传多个根目录
 *   环境变量：PROJECT_DIR / PROJECT_DIRS（分号分隔） / PUBLIC_URL / PORT / LOGIN_PASSWORD
 */
import express from 'express';
import { randomUUID, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { z } from 'zod';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ─────────────────────────────────────────────────────────────
// 一、配置
// ─────────────────────────────────────────────────────────────

// 1.1 公网地址：Gemini 在云端，必须知道对外域名，否则 OAuth 发现文档会指向错误地址
const RAW_PUBLIC_URL = (process.env.PUBLIC_URL || 'https://laptop-l1a9sqr0.tailb31e39.ts.net').trim().replace(/\/+$/, '');

const PORT = Number(process.env.PORT || 8787);
const HOST = '127.0.0.1'; // 只监听本机回环，公网入口由 Tailscale Funnel 反代进来

/**
 * 校验公网地址是否可用于 HTTP 头与 OAuth 元数据。
 * 必须是 http(s) 且全 ASCII —— 中文占位符放进 WWW-Authenticate 头会让 Node 直接抛
 * ERR_INVALID_CHAR 并崩溃，所以这里必须提前拦住并回落到本地地址。
 */
function normalizePublicBase(raw) {
  try {
    const u = new URL(raw);
    if (!/^https?:$/.test(u.protocol)) return null;
    // 正则限定可打印 ASCII，杜绝中文/空格/控制字符进入响应头
    if (!/^https?:\/\/[\x21-\x7e]+$/i.test(raw)) return null;
    return raw.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

const VALID_PUBLIC_URL = normalizePublicBase(RAW_PUBLIC_URL);
const PUBLIC_IS_PLACEHOLDER = VALID_PUBLIC_URL === null;
// 占位符或非法时回落到本地地址，保证本地自测与 OAuth 发现文档都能正常工作
const PUBLIC_BASE_URL = PUBLIC_IS_PLACEHOLDER ? `http://${HOST}:${PORT}` : VALID_PUBLIC_URL;

// MCP 资源标识：签发 token 时若客户端没带 resource 参数，默认签给这个地址，
// 这样 requireBearerAuth 的 audience 校验才能通过（RFC 8707）。
const MCP_RESOURCE_URL = `${PUBLIC_BASE_URL}/mcp`;

// 1.2 可访问根目录（多根目录，2026-12-25 起支持）
// 优先级：--project（可重复，传多次 = 多个根目录） > PROJECT_DIRS（分号分隔） > PROJECT_DIR > DEFAULT_PROJECT_DIRS
const DEFAULT_PROJECT_DIRS = [
  'D:\\Ruanjian\\AI\\Antigravity',
  'E:\\1AI\\XiaomiCloudSyncFile',
];

function parseProjectArgs() {
  const out = [];
  for (let i = 1; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a === '--project' && process.argv[i + 1]) {
      out.push(process.argv[++i]);
    } else if (a.startsWith('--project=')) {
      out.push(a.slice('--project='.length));
    }
  }
  return out;
}

function resolveRoots() {
  const cli = parseProjectArgs();
  const envMulti = (process.env.PROJECT_DIRS || '').split(';').map((s) => s.trim()).filter(Boolean);
  const candidates = cli.length
    ? cli
    : envMulti.length
      ? envMulti
      : process.env.PROJECT_DIR
        ? [process.env.PROJECT_DIR]
        : DEFAULT_PROJECT_DIRS;
  const roots = [];
  const seen = new Set();
  for (const raw of candidates) {
    const abs = path.resolve(raw);
    if (!fs.existsSync(abs)) {
      console.error(`[致命] 项目目录不存在：${abs}`);
      process.exit(1);
    }
    // 用 realpath 归一化，避免后续沙盒校验被 8.3 短路径 / 软链接绕过
    const real = fs.realpathSync(abs);
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(real);
    }
  }
  return roots;
}

const ROOTS = resolveRoots();
const ROOT = ROOTS[0]; // 主根目录：相对路径的默认基准、GEMINI_TASK.md 所在处
const IS_WIN = process.platform === 'win32';

// 每个根目录分配唯一别名（取目录名，重名追加序号），用于 @别名/相对路径 寻址
const ROOT_ENTRIES = (() => {
  const used = new Set();
  return ROOTS.map((abs) => {
    const base = path.basename(abs) || abs;
    let alias = base;
    let n = 2;
    while (used.has(alias.toLowerCase())) alias = `${base}${n++}`;
    used.add(alias.toLowerCase());
    return { abs, alias };
  });
})();

/** 判断绝对路径是否落在某个根目录内（字符串前缀判断；realpath 校验由调用方做） */
function matchRoot(absPath) {
  const cand = IS_WIN ? absPath.toLowerCase() : absPath;
  for (const ent of ROOT_ENTRIES) {
    const base = IS_WIN ? ent.abs.toLowerCase() : ent.abs;
    if (cand === base) return ent;
    const withSep = base.endsWith(path.sep) ? base : base + path.sep;
    if (cand.startsWith(withSep)) return ent;
  }
  return null;
}

/** 绝对路径 → 展示用相对路径：主根目录返回普通相对路径，其余根目录返回 @别名/相对路径 */
function toRel(abs) {
  const ent = matchRoot(abs) || ROOT_ENTRIES[0];
  const rel = path.relative(ent.abs, abs).split(path.sep).join('/');
  return ent.abs === ROOT ? rel : `@${ent.alias}/${rel}`;
}

/** 给 Gemini 看的根目录清单 */
function rootsBanner() {
  return [
    `可访问根目录（${ROOT_ENTRIES.length} 个）：`,
    ...ROOT_ENTRIES.map(
      (e, i) => `  [${i === 0 ? '主' : '@' + e.alias}] ${e.abs}${i === 0 ? '（相对路径默认基准）' : `（用 @${e.alias}/... 或绝对路径访问）`}`
    ),
  ].join('\n');
}

// 1.3 遍历时跳过的目录
// 针对 WeinviewStudio 这类"多项目 + 大量资料"的根目录：
//   _release/app/Library/workspace 是打包产物与运行时数据，没有源码价值；
//   doc 是资料库（2,600+ 篇官方手册），留给 WeinviewEbpro 自带的文档检索，
//   不参与代码搜索，否则每次 search 会被拖慢好几秒。
// 2026-12-19 放开全部读写：仅跳过纯工具/缓存目录，其余（含 doc / manuals 等）全部可列、可搜、可读
const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', '__pycache__']);

// 1.4 写入白名单（已放开：2026-12-19 起不再参与校验，仅留作历史参考）
// 按 WeinviewStudio 的实际结构配置（2026-12-10 实测目录树）
const WRITABLE_SRC_PREFIXES = [
  'WeinviewEbpro/weinview_ebpro/',   // 主包：core / extensions / server / ui
  'WeinviewEbpro/tests/',
  'WeinviewEbpro/scripts/',
  'WeinviewEbpro/samples/',
  'HMI-design4/',                    // 设计规则层（skill 主体）
];
const WRITABLE_EXACT_FILES = [
  'GEMINI_TASK.md',
  'WeinviewEbpro/pyproject.toml',
  'WeinviewEbpro/README.md',
  'WeinviewEbpro/INDEX.md',
  'WeinviewEbpro/weinview_mcp_main.py',
  'WeinviewEbpro/weinview_ui_main.py',
];
const TEXT_EXTS = new Set([
  '.md', '.txt', '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.css', '.scss', '.html', '.htm', '.xml', '.yml', '.yaml', '.py', '.sh',
  '.ps1', '.bat', '.ini', '.cfg', '.toml', '.csv', '.svg', '.sql', '.vue',
]);

const MAX_READ_LINES = 1500;
const DEFAULT_READ_LINES = 500;
const MAX_WRITE_BYTES = 512 * 1024;
const MAX_OVERWRITE_LINES = 300;
const MAX_SEARCH_MATCHES = 50;
const MAX_EXCERPT = 200;

const ACCESS_TTL_MS = 30 * 24 * 3600 * 1000; // 30 天
const REFRESH_TTL_MS = 90 * 24 * 3600 * 1000; // 90 天

// 1.5 持久化文件（这三个文件含密钥，转发目录前必须删除）
const CRED_FILE = path.join(HERE, 'credentials.json');
const CLIENTS_FILE = path.join(HERE, 'registered-clients.json');
const TOKENS_FILE = path.join(HERE, 'tokens.json');

// ─────────────────────────────────────────────────────────────
// 二、持久化（原子写盘，避免半截文件）
// ─────────────────────────────────────────────────────────────

function readJsonSafe(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.warn(`[警告] 读取 ${path.basename(file)} 失败，使用默认值：${err.message}`);
    return fallback;
  }
}

/** 原子写：先写 .tmp 再 rename，Windows 下 rename 覆盖是原子操作 */
function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

// 2.1 首次启动自动生成凭据并在终端打印
function loadOrCreateCredentials() {
  const existing = readJsonSafe(CRED_FILE, null);
  if (existing && existing.client_id && existing.client_secret && existing.login_password) {
    return existing;
  }
  const cred = {
    client_id: process.env.CLIENT_ID || `mcp_${randomBytes(8).toString('hex')}`,
    client_secret: process.env.CLIENT_SECRET || randomBytes(24).toString('base64url'),
    login_password: process.env.LOGIN_PASSWORD || randomBytes(6).toString('base64url'),
    created_at: new Date().toISOString(),
  };
  writeJsonAtomic(CRED_FILE, cred);
  return cred;
}
const CRED = loadOrCreateCredentials();

// 2.2 动态注册的客户端
let clientStore = readJsonSafe(CLIENTS_FILE, {});
function saveClients() {
  writeJsonAtomic(CLIENTS_FILE, clientStore);
}

// 2.3 令牌（access 30 天 / refresh 90 天），支持多账号共用同一份
let tokenStore = readJsonSafe(TOKENS_FILE, { access: {}, refresh: {}, codes: {} });
function saveTokens() {
  writeJsonAtomic(TOKENS_FILE, tokenStore);
}

// ─────────────────────────────────────────────────────────────
// 三、路径沙盒与写入白名单
// ─────────────────────────────────────────────────────────────

class ToolError extends Error {}

const normCase = (s) => (IS_WIN ? s.toLowerCase() : s);
const inRoot = (p, root) => {
  const cp = normCase(p);
  const cr = normCase(root);
  const withSep = cr.endsWith(path.sep) ? cr : cr + path.sep;
  return cp === cr || cp.startsWith(withSep);
};

/**
 * 解析路径并强制落在某个可访问根目录内（2026-12-25 多根目录）。
 * 支持三种写法：
 *   - 相对路径         → 相对主根目录（ROOT）
 *   - @别名/相对路径   → 相对指定根目录（如 @XiaomiCloudSyncFile/docs/a.md）
 *   - 绝对路径         → 必须落在某个根目录内
 */
function safeResolve(relPath, { mustExist = true } = {}) {
  if (typeof relPath !== 'string' || relPath.trim() === '') {
    throw new ToolError('路径不能为空');
  }
  const rawInput = relPath.trim();
  let entry = ROOT_ENTRIES[0];
  let inner = rawInput;

  if (path.isAbsolute(rawInput) || /^[a-zA-Z]:[\\/]/.test(rawInput)) {
    const absCandidate = path.resolve(rawInput);
    const hit = matchRoot(absCandidate);
    if (!hit) throw new ToolError(`路径不在可访问目录内：${relPath}`);
    entry = hit;
    inner = path.relative(hit.abs, absCandidate) || '.';
  } else if (rawInput.startsWith('@')) {
    const m = /^@([^\\/]+)(?:[\\/](.*))?$/.exec(rawInput);
    if (!m) throw new ToolError(`路径格式错误：${relPath}`);
    const hit = ROOT_ENTRIES.find((e) => e.alias.toLowerCase() === m[1].toLowerCase());
    if (!hit) {
      throw new ToolError(`未知根目录别名 @${m[1]}，可用：${ROOT_ENTRIES.map((e) => '@' + e.alias).join(', ')}`);
    }
    entry = hit;
    inner = m[2] || '.';
  }

  const rootAbs = entry.abs;
  const joined = path.resolve(rootAbs, inner);
  // 先做字符串级检查（能挡住 ../ 越权）
  if (!inRoot(joined, rootAbs)) {
    throw new ToolError(`路径越界：${relPath}`);
  }
  const mkResult = (abs) => {
    const rel = path.relative(rootAbs, abs).split(path.sep).join('/');
    return {
      abs,
      rel,
      absRoot: rootAbs,
      alias: entry.alias,
      display: entry.abs === ROOT ? rel : `@${entry.alias}/${rel}`,
    };
  };

  if (mustExist) {
    if (!fs.existsSync(joined)) throw new ToolError(`文件不存在：${relPath}`);
    const real = fs.realpathSync(joined);
    // 再用 realpath 检查一次，挡住软链接指向外部
    if (!inRoot(real, rootAbs)) {
      throw new ToolError(`路径经软链接越界：${relPath}`);
    }
    return mkResult(real);
  }

  // 新建文件：父目录必须已存在且在沙盒内
  const parent = path.dirname(joined);
  if (!fs.existsSync(parent)) throw new ToolError(`父目录不存在：${path.relative(rootAbs, parent)}`);
  const realParent = fs.realpathSync(parent);
  if (!inRoot(realParent, rootAbs)) {
    throw new ToolError(`父目录越界：${relPath}`);
  }
  return mkResult(joined);
}

/** 判断是否纯文本文件（按后缀） */
function isTextFile(abs) {
  return TEXT_EXTS.has(path.extname(abs).toLowerCase());
}

/** 写入校验（2026-12-19 已放开）：项目根目录内全部文件可写，不再限制目录 / 后缀 / 隐藏文件 */
function assertWritable(rel) {
  const norm = rel.split(path.sep).join('/');
  // safeResolve 已保证路径落在 ROOT 内；这里只做最基本的非法路径兜底
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../')) {
    throw new ToolError(`写入被拒绝：非法路径 ${rel}`);
  }
  // 唯一保留的禁止项：不允许写 .git 内部（避免把 git 仓库写坏）
  if (norm === '.git' || norm.startsWith('.git/')) {
    throw new ToolError(`写入被拒绝：不允许修改 .git 目录（${norm}）`);
  }
}

/** 原子写文本（兼容 Windows CRLF，统一 UTF-8 无 BOM） */
function writeTextAtomic(abs, text) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length > MAX_WRITE_BYTES) {
    throw new ToolError(`内容过大：${buf.length} 字节，上限 ${MAX_WRITE_BYTES}`);
  }
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, abs);
}

/** 递归列出项目文件（跳过 SKIP_DIRS 与二进制） */
function walkFiles(dirAbs, out = [], depth = 0) {
  if (depth > 12) return out;
  let entries;
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const abs = path.join(dirAbs, ent.name);
    if (ent.isSymbolicLink()) continue; // 不跟随软链接
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      walkFiles(abs, out, depth + 1);
    } else if (ent.isFile()) {
      out.push(abs);
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// 四、八个工具的实现
// ─────────────────────────────────────────────────────────────

function toolListProjectFiles({ dir = '.', maxEntries = 2000 }) {
  const target = safeResolve(dir || '.');
  if (!fs.statSync(target.abs).isDirectory()) throw new ToolError(`${dir} 不是目录`);
  const files = walkFiles(target.abs).slice(0, maxEntries).map(toRel).sort();
  return [
    rootsBanner(),
    `目录 ${target.display || '.'} 共 ${files.length} 个文件（最多返回 ${maxEntries}）：`,
    ...files,
  ].join('\n');
}

function toolSearchProjectFiles({ query, isRegex = false, maxResults = MAX_SEARCH_MATCHES, dir = '.' }) {
  if (!query) throw new ToolError('query 不能为空');
  const target = safeResolve(dir || '.');
  let re;
  try {
    re = isRegex ? new RegExp(query, 'i') : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  } catch (err) {
    throw new ToolError(`正则无效：${err.message}`);
  }

  const limit = Math.min(Number(maxResults) || MAX_SEARCH_MATCHES, MAX_SEARCH_MATCHES);
  const hits = [];
  for (const abs of walkFiles(target.abs)) {
    if (hits.length >= limit) break;
    if (!isTextFile(abs)) continue;
    let text;
    try {
      const stat = fs.statSync(abs);
      if (stat.size > 2 * 1024 * 1024) continue; // 单文件 > 2MB 跳过
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        const excerpt = lines[i].trim().slice(0, MAX_EXCERPT);
        hits.push(`${toRel(abs)}:${i + 1}: ${excerpt}`);
        if (hits.length >= limit) break;
      }
    }
  }
  if (hits.length === 0) return `未找到匹配：${query}`;
  return [`匹配 ${hits.length} 条（上限 ${limit}）：`, ...hits].join('\n');
}

function toolReadProjectFile({ path: relPath, startLine = 1, endLine, maxLines = DEFAULT_READ_LINES, charOffset = 0, maxChars }) {
  const { abs, display } = safeResolve(relPath);
  // 2026-12-19 放开：任意后缀文件都可读（按 UTF-8 读取，二进制会显示乱码）
  const text = fs.readFileSync(abs, 'utf8');

  // 字符切片续读模式：用于单行超大的 JSON
  if (charOffset > 0 || maxChars) {
    const start = Math.max(0, Number(charOffset) || 0);
    const cap = Math.min(Number(maxChars) || 40000, 200000);
    const slice = text.slice(start, start + cap);
    const more = start + cap < text.length;
    return [
      `${display} 字符切片 [${start}, ${start + slice.length}) / 共 ${text.length}`,
      more ? `未读完，续读请传 charOffset=${start + cap}` : '已读到文件末尾',
      '---',
      slice,
    ].join('\n');
  }

  const lines = text.split(/\r?\n/);
  const s = Math.max(1, Number(startLine) || 1);
  const cap = Math.min(Number(maxLines) || DEFAULT_READ_LINES, MAX_READ_LINES);
  const e = Math.min(Number(endLine) || s + cap - 1, s + cap - 1, lines.length);
  const body = lines.slice(s - 1, e).map((l, i) => `${String(s + i).padStart(6)}| ${l}`).join('\n');
  const tail = e < lines.length ? `\n...（共 ${lines.length} 行，续读请传 startLine=${e + 1}）` : '';
  return `${display} 第 ${s}-${e} 行 / 共 ${lines.length} 行\n---\n${body}${tail}`;
}

function toolGetGitDiff({ staged = true, pathFilter, root }) {
  // 指定根目录：支持别名（可带 @）或绝对路径；默认主根目录
  let entry = ROOT_ENTRIES[0];
  if (root) {
    const key = String(root).trim().replace(/^@/, '');
    const hit =
      ROOT_ENTRIES.find((e) => e.alias.toLowerCase() === key.toLowerCase()) ||
      matchRoot(path.resolve(String(root).trim()));
    if (!hit) {
      throw new ToolError(`未知根目录：${root}（可用：${ROOT_ENTRIES.map((e) => '@' + e.alias).join(', ')}）`);
    }
    entry = hit;
  }
  const run = (args) => {
    try {
      return execFileSync('git', args, {
        cwd: entry.abs,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      if (String(err.stderr || '').includes('not a git repository')) {
        throw new ToolError('该项目不是 Git 仓库，请先执行 git init');
      }
      return `[git 返回非零] ${err.message}`;
    }
  };

  const status = run(['status', '--porcelain=v1', '--branch']);
  const diffArgs = ['diff', '--no-color', '--stat'];
  const fullArgs = ['diff', '--no-color'];
  if (staged) {
    diffArgs.unshift('--cached');
    fullArgs.unshift('--cached');
  }
  if (pathFilter) {
    diffArgs.push('--', pathFilter);
    fullArgs.push('--', pathFilter);
  }
  const stat = run(diffArgs);
  let full = run(fullArgs);
  if (full.length > 60000) full = full.slice(0, 60000) + '\n...（diff 过长已截断）';

  return [
    '== git status ==',
    status.trim() || '(无改动)',
    staged ? '\n== git diff --cached（已暂存）==' : '\n== git diff（未暂存）==',
    stat.trim() || '(无改动)',
    '\n== 详细 diff ==',
    full.trim() || '(无改动)',
  ].join('\n');
}

function toolWriteTaskNote({ content }) {
  if (typeof content !== 'string' || content.trim() === '') throw new ToolError('content 不能为空');
  const abs = path.join(ROOT, 'GEMINI_TASK.md');
  // 任务单固定写在根目录，不经过白名单目录判断，但仍是纯文本且限制大小
  writeTextAtomic(abs, content);
  return `已写入 GEMINI_TASK.md（${Buffer.byteLength(content, 'utf8')} 字节）`;
}

function toolPatchProjectFile({ path: relPath, patches }) {
  const { abs, rel, display } = safeResolve(relPath);
  assertWritable(rel);
  if (!Array.isArray(patches) || patches.length === 0 || patches.length > 20) {
    throw new ToolError('patches 必须是 1-20 段');
  }
  const stat = fs.statSync(abs);
  if (stat.size > MAX_WRITE_BYTES) throw new ToolError(`文件超过 ${MAX_WRITE_BYTES} 字节，不允许多段替换`);

  // 统一转 LF 处理，写入时保留原文件的换行风格
  const original = fs.readFileSync(abs, 'utf8');
  const usesCRLF = original.includes('\r\n');
  let work = original.replace(/\r\n/g, '\n');

  const applied = [];
  for (let i = 0; i < patches.length; i++) {
    const p = patches[i];
    if (!p || typeof p.oldText !== 'string' || typeof p.newText !== 'string' || p.oldText === '') {
      throw new ToolError(`第 ${i + 1} 段缺少 oldText/newText`);
    }
    const needle = p.oldText.replace(/\r\n/g, '\n');
    const first = work.indexOf(needle);
    if (first === -1) {
      throw new ToolError(`第 ${i + 1} 段在文件中找不到唯一匹配，整体中止（未落盘）`);
    }
    const second = work.indexOf(needle, first + 1);
    if (second !== -1) {
      throw new ToolError(`第 ${i + 1} 段匹配到多处，整体中止（未落盘）`);
    }
    work = work.slice(0, first) + p.newText.replace(/\r\n/g, '\n') + work.slice(first + needle.length);
    applied.push(i + 1);
  }

  const out = usesCRLF ? work.replace(/\n/g, '\r\n') : work;
  writeTextAtomic(abs, out);
  return `${display}：已应用 ${applied.length} 段替换（原换行风格 ${usesCRLF ? 'CRLF' : 'LF'} 已保留）`;
}

function toolWriteProjectFile({ path: relPath, content, allowOverwrite = false }) {
  const { abs, rel, display } = safeResolve(relPath, { mustExist: false });
  assertWritable(rel);
  if (typeof content !== 'string') throw new ToolError('content 必须是字符串');

  const exists = fs.existsSync(abs);
  if (exists && !allowOverwrite) {
    throw new ToolError(`${display} 已存在。整文件覆写请显式传 allowOverwrite=true，或改用 patch_project_file 局部替换`);
  }
  if (exists) {
    const lineCount = fs.readFileSync(abs, 'utf8').split(/\r?\n/).length;
    if (lineCount > MAX_OVERWRITE_LINES) {
      throw new ToolError(`${display} 有 ${lineCount} 行，超过 ${MAX_OVERWRITE_LINES} 行，禁止整文件覆写，请用 patch_project_file`);
    }
  }
  writeTextAtomic(abs, content);
  return `${display}：已${exists ? '覆写' : '新建'}（${Buffer.byteLength(content, 'utf8')} 字节）`;
}

function toolRunBuildCheck({ script = 'scripts/build.mjs', scriptArgs = [] }) {
  // 只允许跑沙盒根目录内的脚本文件，且参数只能是布尔开关，绝不开放任意 shell
  const { abs, display, absRoot } = safeResolve(script);
  if (!/\.(mjs|cjs|js|py|ps1|bat)$/i.test(abs)) throw new ToolError('只允许执行脚本文件');
  for (const a of scriptArgs) {
    if (typeof a !== 'string' || !/^(--)?[A-Za-z0-9=_.-]+$/.test(a)) {
      throw new ToolError(`参数 ${JSON.stringify(a)} 不在白名单格式内`);
    }
  }

  const isNode = /\.(mjs|cjs|js)$/i.test(abs);
  const isPy = /\.py$/i.test(abs);
  const cmd = isNode ? process.execPath : isPy ? 'python' : 'powershell';
  const args = isNode
    ? [abs, ...scriptArgs]
    : isPy
      ? [abs, ...scriptArgs]
      : ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', abs, ...scriptArgs];

  try {
    const out = execFileSync(cmd, args, {
      cwd: absRoot,
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return `执行 ${display} 成功\n--- stdout ---\n${out || '(空)'}`;
  } catch (err) {
    const stdout = err.stdout ? String(err.stdout) : '';
    const stderr = err.stderr ? String(err.stderr) : '';
    throw new ToolError(
      `执行 ${display} 失败（退出码 ${err.status ?? '未知'}）\n--- stdout ---\n${stdout || '(空)'}\n--- stderr ---\n${stderr || '(空)'}`
    );
  }
}

// ─────────────────────────────────────────────────────────────
// 五、MCP 服务（8 个工具）
// ─────────────────────────────────────────────────────────────

function buildMcpServer() {
  const server = new McpServer({ name: 'gemini-local-mcp', version: '1.0.0' });

  server.registerTool(
    'list_project_files',
    {
      title: '列出项目文件树',
      description: '列出沙盒根目录下的文件（跳过 node_modules/.git 等），并返回可访问根目录清单。dir 支持：相对主根目录、@别名/子目录、绝对路径。',
      inputSchema: {
        dir: z.string().optional().describe('子目录：相对主根目录、@别名/子目录（如 @XiaomiCloudSyncFile/文档）或绝对路径，默认主根'),
        maxEntries: z.number().optional().describe('最多返回条数，默认 2000'),
      },
    },
    async (args) => textResult(() => toolListProjectFiles(args))
  );

  server.registerTool(
    'search_project_files',
    {
      title: '在项目中搜索',
      description: '按关键词或正则只读搜索纯文本文件，返回 文件:行号: 摘录（最多 50 条）。dir 支持相对主根目录、@别名/子目录或绝对路径。',
      inputSchema: {
        query: z.string().describe('关键词或正则'),
        isRegex: z.boolean().optional().describe('true 表示 query 按正则解释'),
        maxResults: z.number().optional().describe('返回上限，最大 50'),
        dir: z.string().optional().describe('子目录：相对主根目录、@别名/子目录（如 @XiaomiCloudSyncFile/文档）或绝对路径，默认主根'),
      },
    },
    async (args) => textResult(() => toolSearchProjectFiles(args))
  );

  server.registerTool(
    'read_project_file',
    {
      title: '读取项目文件',
      description: '按相对路径与行号范围读取最新内容（默认 500 行，单次最多 1500 行）；超长单行可用 charOffset/maxChars 续读。',
      inputSchema: {
        path: z.string().describe('路径：相对主根目录、@别名/路径（如 @XiaomiCloudSyncFile/a.md）或绝对路径'),
        startLine: z.number().optional().describe('起始行号，默认 1'),
        endLine: z.number().optional().describe('结束行号'),
        maxLines: z.number().optional().describe('最多返回行数，默认 500，上限 1500'),
        charOffset: z.number().optional().describe('字符切片起点（用于超长单行）'),
        maxChars: z.number().optional().describe('字符切片长度'),
      },
    },
    async (args) => textResult(() => toolReadProjectFile(args))
  );

  server.registerTool(
    'get_git_diff',
    {
      title: '查看 git 改动',
      description: '只读执行 git status 与 git diff（默认含已暂存改动），用于审查增量。',
      inputSchema: {
        staged: z.boolean().optional().describe('true 查看已暂存改动，默认 true'),
        pathFilter: z.string().optional().describe('只看某个路径的改动'),
        root: z.string().optional().describe('要查看哪个根目录：别名（如 @XiaomiCloudSyncFile）或绝对路径，默认主根目录'),
      },
    },
    async (args) => textResult(() => toolGetGitDiff(args))
  );

  server.registerTool(
    'write_task_note',
    {
      title: '写任务单 GEMINI_TASK.md',
      description: '仅允许覆写项目根目录下的 GEMINI_TASK.md，用于把修改方案落盘交给本地编辑器执行。',
      inputSchema: {
        content: z.string().describe('任务单全文（Markdown）'),
      },
    },
    async (args) => textResult(() => toolWriteTaskNote(args))
  );

  server.registerTool(
    'patch_project_file',
    {
      title: '局部精确替换',
      description: '对项目根目录内任意文本文件执行 1-20 段按序精确替换。每段 oldText 必须唯一匹配，任一段失败整体中止且不落盘。',
      inputSchema: {
        path: z.string().describe('路径：相对主根目录、@别名/路径（如 @XiaomiCloudSyncFile/a.md）或绝对路径'),
        patches: z
          .array(
            z.object({
              oldText: z.string().describe('必须唯一匹配的原文'),
              newText: z.string().describe('替换后的内容'),
            })
          )
          .describe('1-20 段替换，按顺序应用'),
      },
    },
    async (args) => textResult(() => toolPatchProjectFile(args))
  );

  server.registerTool(
    'write_project_file',
    {
      title: '新建或覆写小文件',
      description: '在项目根目录内新建文件（上限 512KB），或覆写不超过 300 行的小文件（默认禁止覆写）。',
      inputSchema: {
        path: z.string().describe('路径：相对主根目录、@别名/路径（如 @XiaomiCloudSyncFile/a.md）或绝对路径'),
        content: z.string().describe('文件全文'),
        allowOverwrite: z.boolean().optional().describe('允许覆写已存在文件，默认 false'),
      },
    },
    async (args) => textResult(() => toolWriteProjectFile(args))
  );

  server.registerTool(
    'run_build_check',
    {
      title: '运行构建/质检脚本',
      description: '用固定的项目脚本执行构建或静态质检，只放行布尔开关参数，返回退出状态与完整 stdout/stderr。绝不开任意 shell。',
      inputSchema: {
        script: z.string().optional().describe('脚本路径：相对主根目录、@别名/路径 或绝对路径，默认 scripts/build.mjs'),
        scriptArgs: z.array(z.string()).optional().describe('脚本参数，仅允许 --flag / key=value 形式'),
      },
    },
    async (args) => textResult(() => toolRunBuildCheck(args))
  );

  return server;
}

/** 统一把工具结果包成 MCP 文本响应；ToolError 转成 isError 而不是崩溃 */
function textResult(fn) {
  try {
    return { content: [{ type: 'text', text: fn() }] };
  } catch (err) {
    return { content: [{ type: 'text', text: `[错误] ${err.message}` }], isError: true };
  }
}

// ─────────────────────────────────────────────────────────────
// 六、OAuth 2.1 提供者（SDK 内置路由 + 自实现密码登录页）
// ─────────────────────────────────────────────────────────────

// 6.1 客户端存储（支持 Dynamic Client Registration，持久化到 registered-clients.json）
const oauthClientsStore = {
  getClient(clientId) {
    return clientStore[clientId];
  },
  registerClient(client) {
    const now = Math.floor(Date.now() / 1000);
    const full = {
      ...client,
      client_id: `dcr_${randomBytes(12).toString('hex')}`,
      client_id_issued_at: now,
      client_secret: randomBytes(24).toString('base64url'),
      client_secret_expires_at: 0, // 0 = 永不过期
    };
    clientStore[full.client_id] = full;
    saveClients();
    console.log(`[OAuth] 新客户端注册：${full.client_id} (${client.client_name || '未命名'})`);
    return full;
  },
};

// 6.2 待授权请求（GET /authorize 生成，POST /consent 消费）
const pendingAuth = new Map();

// 6.3 密码校验（定长比较，防时序侧信道）
function checkPassword(input) {
  const a = Buffer.from(String(input || ''), 'utf8');
  const b = Buffer.from(CRED.login_password, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// 6.4 授权码 → 记录（短时有效，5 分钟）
function issueCode(clientId, params) {
  const code = randomBytes(24).toString('base64url');
  tokenStore.codes[code] = {
    client_id: clientId,
    challenge: params.codeChallenge,
    redirect_uri: params.redirectUri,
    scopes: params.scopes || [],
    // 客户端没显式传 resource 时，默认签给本服务，避免 audience 校验失败
    resource: params.resource ? String(params.resource) : MCP_RESOURCE_URL,
    expires_at: Date.now() + 5 * 60 * 1000,
  };
  saveTokens();
  return code;
}

const oauthProvider = {
  get clientsStore() {
    return oauthClientsStore;
  },

  /** 渲染密码登录页；真正校验在 /consent */
  async authorize(client, params, res) {
    const reqId = randomUUID();
    pendingAuth.set(reqId, { clientId: client.client_id, params, at: Date.now() });
    // 5 分钟未提交则清理
    setTimeout(() => pendingAuth.delete(reqId), 5 * 60 * 1000);

    const clientName = escapeHtml(client.client_name || client.client_id);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>授权登录 · gemini-local-mcp</title>
<style>
  :root{color-scheme:dark}
  body{margin:0;min-height:100vh;display:grid;place-items:center;
       background:#0b1020;color:#e6edf7;font:15px/1.6 "Segoe UI","Microsoft YaHei",sans-serif}
  .card{width:min(420px,92vw);background:#141b2d;border:1px solid #263149;border-radius:16px;
        padding:28px;box-shadow:0 20px 60px rgba(0,0,0,.5)}
  h1{margin:0 0 6px;font-size:19px}
  p.sub{margin:0 0 20px;color:#8fa2c0;font-size:13px}
  code{background:#0b1020;padding:2px 6px;border-radius:6px;color:#7dd3fc;font-size:12px}
  input{width:100%;box-sizing:border-box;padding:12px 14px;border-radius:10px;
        border:1px solid #2b3a55;background:#0b1020;color:#e6edf7;font-size:15px}
  input:focus{outline:none;border-color:#3b82f6;box-shadow:0 0 0 3px rgba(59,130,246,.25)}
  button{margin-top:16px;width:100%;padding:12px;border:0;border-radius:10px;
         background:#2563eb;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
  button:hover{background:#1d4ed8}
  .err{color:#f87171;font-size:13px;margin:10px 0 0}
  .hint{margin-top:18px;font-size:12px;color:#6b7d99;line-height:1.7}
</style></head><body>
<div class="card">
  <h1>授权登录</h1>
  <p class="sub">应用 <code>${clientName}</code> 请求访问本地项目</p>
  <form method="POST" action="/consent">
    <input type="hidden" name="req" value="${reqId}">
    <input type="password" name="password" placeholder="请输入 LOGIN_PASSWORD" autofocus required>
    <button type="submit">确认授权</button>
  </form>
  <div class="hint">密码在服务启动时的黑框里打印，对应 credentials.json 的 login_password。<br>本项目根目录：<code>${escapeHtml(ROOT)}</code></div>
</div></body></html>`);
  },

  async challengeForAuthorizationCode(client, code) {
    const rec = tokenStore.codes[code];
    if (!rec || rec.client_id !== client.client_id) throw new Error('授权码无效');
    return rec.challenge;
  },

  async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
    const rec = tokenStore.codes[code];
    if (!rec || rec.client_id !== client.client_id) throw new Error('授权码无效');
    if (rec.expires_at < Date.now()) throw new Error('授权码已过期');
    if (redirectUri && rec.redirect_uri !== redirectUri) throw new Error('redirect_uri 不匹配');
    delete tokenStore.codes[code];

    const access = randomBytes(32).toString('base64url');
    const refresh = randomBytes(32).toString('base64url');
    const now = Date.now();
    tokenStore.access[access] = {
      client_id: client.client_id,
      scopes: rec.scopes,
      expires_at: now + ACCESS_TTL_MS,
      resource: rec.resource,
    };
    tokenStore.refresh[refresh] = {
      client_id: client.client_id,
      scopes: rec.scopes,
      expires_at: now + REFRESH_TTL_MS,
      resource: rec.resource,
    };
    saveTokens();
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TTL_MS / 1000),
      refresh_token: refresh,
      scope: rec.scopes.join(' '),
    };
  },

  async exchangeRefreshToken(client, refreshToken) {
    const rec = tokenStore.refresh[refreshToken];
    if (!rec || rec.client_id !== client.client_id) throw new Error('refresh token 无效');
    if (rec.expires_at < Date.now()) throw new Error('refresh token 已过期');
    const access = randomBytes(32).toString('base64url');
    tokenStore.access[access] = {
      client_id: rec.client_id,
      scopes: rec.scopes,
      expires_at: Date.now() + ACCESS_TTL_MS,
      resource: rec.resource,
    };
    saveTokens();
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TTL_MS / 1000),
      refresh_token: refreshToken,
      scope: rec.scopes.join(' '),
    };
  },

  async verifyAccessToken(token) {
    const rec = tokenStore.access[token];
    // 必须抛 InvalidTokenError，否则会被中间件兜底成 500，客户端无法正确触发重新授权
    if (!rec) throw new InvalidTokenError('token 无效');
    if (rec.expires_at < Date.now()) throw new InvalidTokenError('token 已过期');
    return {
      token,
      clientId: rec.client_id,
      scopes: rec.scopes,
      expiresAt: Math.floor(rec.expires_at / 1000),
      resource: rec.resource ? new URL(rec.resource) : undefined,
    };
  },

  async revokeToken(client, request) {
    const t = request.token;
    let hit = false;
    if (tokenStore.access[t]) {
      delete tokenStore.access[t];
      hit = true;
    }
    if (tokenStore.refresh[t]) {
      delete tokenStore.refresh[t];
      hit = true;
    }
    if (hit) saveTokens();
  },
};

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// ─────────────────────────────────────────────────────────────
// 七、Express 应用
// ─────────────────────────────────────────────────────────────

const app = express();
app.disable('x-powered-by');
// Tailscale Funnel 是一层反向代理，所以信任 1 跳；
// 不能写 true —— express-rate-limit 会因「无条件信任代理」直接抛 ERR_ERL_PERMISSIVE_TRUST_PROXY
app.set('trust proxy', 1);

app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

// 7.1 首页：给人看的说明（不含任何敏感信息）
app.get('/', (_req, res) => {
  res.type('text/html; charset=utf-8').send(`<!doctype html><meta charset="utf-8">
<title>gemini-local-mcp</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1020;
color:#e6edf7;font:15px/1.8 "Segoe UI","Microsoft YaHei",sans-serif}
.c{width:min(560px,92vw);background:#141b2d;border:1px solid #263149;border-radius:16px;padding:28px}
code{background:#0b1020;padding:2px 6px;border-radius:6px;color:#7dd3fc}
h1{margin:0 0 10px;font-size:20px}p{color:#8fa2c0;margin:8px 0}
a{color:#60a5fa}</style>
<div class="c"><h1>gemini-local-mcp 运行中</h1>
<p>可访问根目录：</p>
<p>${ROOT_ENTRIES.map((e) => `<code>${escapeHtml(e.abs)}</code>${e.abs === ROOT ? '（主）' : `（@${escapeHtml(e.alias)}）`}`).join('<br>')}</p>
<p>MCP 端点：<code>${escapeHtml(PUBLIC_BASE_URL)}/mcp</code>（需 OAuth 登录，浏览器直开会 401，属正常）</p>
<p>工具：8 个（列目录 / 搜索 / 读文件 / git diff / 写任务单 / 局部替换 / 新建文件 / 跑质检）</p>
<p>管理命令：<code>tailscale funnel status</code>　关闭公网：<code>tailscale funnel reset</code></p>
</div>`);
});

// 7.2 密码授权页提交：校验通过则发授权码并重定向回 Gemini
app.post('/consent', (req, res) => {
  const { req: reqId, password } = req.body || {};
  const pending = pendingAuth.get(reqId);
  if (!pending) {
    return res.status(400).type('text/plain; charset=utf-8').send('授权请求已过期，请回到 Gemini 重新发起。');
  }
  if (!checkPassword(password)) {
    return res.status(401).type('text/plain; charset=utf-8').send('密码错误，请重试。');
  }
  pendingAuth.delete(reqId);

  const code = issueCode(pending.clientId, pending.params);
  const u = new URL(pending.params.redirectUri);
  u.searchParams.set('code', code);
  if (pending.params.state) u.searchParams.set('state', pending.params.state);
  console.log(`[OAuth] 授权通过：client=${pending.clientId}`);
  res.redirect(u.toString());
});

// 7.3 MCP 授权服务器路由（自动提供 .well-known/*、/register、/authorize、/token、/revoke）
const issuerUrl = new URL(PUBLIC_BASE_URL);
app.use(
  mcpAuthRouter({
    provider: oauthProvider,
    issuerUrl,
    baseUrl: issuerUrl,
    resourceServerUrl: new URL(`${PUBLIC_BASE_URL}/mcp`),
    resourceName: 'gemini-local-mcp',
    scopesSupported: ['mcp'],
    serviceDocumentationUrl: issuerUrl,
  })
);

// 7.4 会话管理
// 受保护资源元数据的实际路径由 RFC 9728 从 resource 的 path 派生：
// resource 是 .../mcp，所以元数据在 /.well-known/oauth-protected-resource/mcp
// 这个地址必须同时出现在 WWW-Authenticate 头里，Gemini 才能顺着它发现授权端点。
const RESOURCE_METADATA_URL = `${PUBLIC_BASE_URL}/.well-known/oauth-protected-resource/mcp`;

// 会话表：mcp-session-id → StreamableHTTPServerTransport
const transports = new Map();

/** 每个会话一个 McpServer 实例 */
async function getTransport(req, res) {
  const sid = req.headers['mcp-session-id'];
  if (typeof sid === 'string' && transports.has(sid)) return transports.get(sid);

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (id) => {
      transports.set(id, transport);
    },
  });
  transport.onclose = () => {
    if (transport.sessionId) transports.delete(transport.sessionId);
  };
  const server = buildMcpServer();
  await server.connect(transport);
  return transport;
}

const bearerGuard = requireBearerAuth({
  verifier: oauthProvider,
  requiredScopes: [],
  resourceMetadataUrl: RESOURCE_METADATA_URL,
  expectedResource: new URL(`${PUBLIC_BASE_URL}/mcp`),
});

// 7.5 POST /mcp：唯一的 MCP 入口
app.post('/mcp', bearerGuard, async (req, res) => {
  try {
    const transport = await getTransport(req, res);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[MCP] 处理失败:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'internal_error', message: err.message });
  }
});

// 7.6 GET /mcp：按协议返回 405（不支持 SSE 长连接通道）
app.get('/mcp', (_req, res) => {
  res.status(405).set('Allow', 'POST').json({ error: 'method_not_allowed', message: '请使用 POST /mcp' });
});

// 7.7 DELETE /mcp：关闭会话
app.delete('/mcp', bearerGuard, async (req, res) => {
  const sid = req.headers['mcp-session-id'];
  const t = typeof sid === 'string' ? transports.get(sid) : null;
  if (!t) return res.status(404).json({ error: 'session_not_found' });
  await t.close();
  transports.delete(sid);
  res.status(204).end();
});

// ─────────────────────────────────────────────────────────────
// 八、启动
// ─────────────────────────────────────────────────────────────

app.listen(PORT, HOST, () => {
  const line = '─'.repeat(64);
  console.log(line);
  console.log(' gemini-local-mcp 已启动');
  console.log(line);
  console.log(` 项目沙盒      : ${ROOT_ENTRIES[0].abs}`);
  for (let i = 1; i < ROOT_ENTRIES.length; i++) {
    console.log(`                 ${ROOT_ENTRIES[i].abs}  [别名 @${ROOT_ENTRIES[i].alias}]`);
  }
  if (ROOT_ENTRIES.length > 1) {
    console.log(' 路径写法      : 相对路径默认主根目录；其它根目录用 @别名/... 或绝对路径');
  }
  console.log(` 本地监听      : http://${HOST}:${PORT}`);
  console.log(` 公网 MCP 地址 : ${PUBLIC_BASE_URL}/mcp`);
  console.log('');
  console.log(' 【凭据】请抄到记事本，下方内容也会写入 credentials.json');
  console.log(`  CLIENT_ID     : ${CRED.client_id}`);
  console.log(`  CLIENT_SECRET : ${CRED.client_secret}`);
  console.log(`  LOGIN_PASSWORD: ${CRED.login_password}`);
  console.log('');
  if (PUBLIC_IS_PLACEHOLDER) {
    console.log(' ⚠️  未检测到合法的公网地址，当前已回落到本地回环地址。');
    console.log('     本地可以测，但 Gemini 绑定前必须改成你的 .ts.net 域名：');
    console.log('     1) 先跑  tailscale funnel --bg 8787');
    console.log('     2) 用记事本打开 server.mjs，把第 38 行的默认值改成');
    console.log('        https://<你的设备名>.<你的域名>.ts.net');
    console.log('     3) 重启本窗口');
  }
  console.log(' 可写范围      : 以上全部根目录内全部文件（.git 内部禁写；2026-12-25）');
  console.log(line);
  console.log(' 关闭本窗口即断开本地服务；公网入口还需 tailscale funnel reset 才会彻底关闭');
});

process.on('SIGINT', () => {
  console.log('\n[退出] 正在关闭…');
  for (const t of transports.values()) t.close().catch(() => {});
  process.exit(0);
});
