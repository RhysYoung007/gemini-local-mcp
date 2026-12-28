/**
 * 端到端自测：完整走一遍 Gemini 绑定会走的流程
 * 1) 动态客户端注册  2) PKCE  3) 授权页  4) 密码提交  5) 换 token  6) MCP initialize  7) 调工具
 */
import fs from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';

const B = process.env.MCP_BASE || 'http://127.0.0.1:8787';
const cred = JSON.parse(fs.readFileSync(new URL('./credentials.json', import.meta.url), 'utf8'));

const log = (ok, msg) => console.log(`${ok ? '✅' : '❌'} ${msg}`);
let failed = 0;
const must = (cond, msg) => { if (cond) log(true, msg); else { log(false, msg); failed++; } };

// 1) 动态客户端注册
const regRes = await fetch(`${B}/register`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    client_name: 'selftest',
    redirect_uris: ['http://localhost/callback'],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'client_secret_post',
  }),
});
const client = await regRes.json();
must(regRes.status === 201 || regRes.status === 200, `注册客户端 status=${regRes.status}`);
must(!!client.client_id, `拿到 client_id=${client.client_id}`);

// 2) PKCE
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');

// 3) 授权页
const authUrl = new URL(`${B}/authorize`);
authUrl.searchParams.set('response_type', 'code');
authUrl.searchParams.set('client_id', client.client_id);
authUrl.searchParams.set('redirect_uri', 'http://localhost/callback');
authUrl.searchParams.set('code_challenge', challenge);
authUrl.searchParams.set('code_challenge_method', 'S256');
authUrl.searchParams.set('state', 'xyz');
authUrl.searchParams.set('scope', 'mcp');

const authRes = await fetch(authUrl, { redirect: 'manual' });
const html = await authRes.text();
must(authRes.status === 200, `授权页 status=${authRes.status}`);
must(html.includes('LOGIN_PASSWORD'), '授权页渲染了密码输入框');
const reqId = /name="req" value="([^"]+)"/.exec(html)?.[1];
must(!!reqId, `取出待授权请求 id=${reqId?.slice(0, 8)}…`);

// 4) 提交密码（错误密码应被拒）
const bad = await fetch(`${B}/consent`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ req: reqId, password: 'wrong-password' }),
  redirect: 'manual',
});
must(bad.status === 401, `错误密码被拒 status=${bad.status}`);

// 重新取一次 reqId（上一轮的已作废）
const authRes2 = await fetch(authUrl, { redirect: 'manual' });
const reqId2 = /name="req" value="([^"]+)"/.exec(await authRes2.text())?.[1];

const good = await fetch(`${B}/consent`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ req: reqId2, password: cred.login_password }),
  redirect: 'manual',
});
const loc = good.headers.get('location') || '';
const code = new URL(loc).searchParams.get('code');
must(good.status === 302, `正确密码返回 302 → ${loc.slice(0, 60)}…`);
must(!!code, `拿到授权码`);
must(new URL(loc).searchParams.get('state') === 'xyz', 'state 原样带回');

// 5) 换 token
const tokRes = await fetch(`${B}/token`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: 'http://localhost/callback',
    client_id: client.client_id,
    client_secret: client.client_secret,
    code_verifier: verifier,
  }),
});
const tokens = await tokRes.json();
must(tokRes.ok && !!tokens.access_token, `换到 access_token (${tokRes.status})`);
must(!!tokens.refresh_token, '拿到 refresh_token');

// 6) MCP initialize
const H = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
  Authorization: `Bearer ${tokens.access_token}`,
};
const initRes = await fetch(`${B}/mcp`, {
  method: 'POST',
  headers: H,
  body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'selftest', version: '1' } },
  }),
});
const sid = initRes.headers.get('mcp-session-id');
const initBody = await initRes.text();
must(initRes.ok, `initialize status=${initRes.status}`);
must(!!sid, `拿到 session id=${sid?.slice(0, 8)}…`);
must(initBody.includes('gemini-local-mcp'), 'initialize 返回服务信息');

// 带上会话 id 继续
const H2 = { ...H, 'mcp-session-id': sid };

// 通知 initialized
await fetch(`${B}/mcp`, {
  method: 'POST', headers: H2,
  body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
});

// 7) 列工具
const ltRes = await fetch(`${B}/mcp`, {
  method: 'POST', headers: H2,
  body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
});
const ltText = await ltRes.text();
const toolNames = [...ltText.matchAll(/"name":"([a-z_]+)"/g)].map((m) => m[1]);
must(toolNames.length >= 8, `tools/list 返回 ${toolNames.length} 个工具`);
console.log(`   工具：${[...new Set(toolNames)].join(', ')}`);

// 8) 真调 list_project_files
const callRes = await fetch(`${B}/mcp`, {
  method: 'POST', headers: H2,
  body: JSON.stringify({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'list_project_files', arguments: {} },
  }),
});
const callText = await callRes.text();
must(callText.includes('README.md'), 'list_project_files 读到了 README.md');
must(/\.(js|mjs|ts|py|json|md)/.test(callText) && callText.includes('src/'), 'list_project_files 读到了 src/ 下的源码文件');

// 9) 测一次写入白名单拒绝（越界应报错而不是崩溃）
const denyRes = await fetch(`${B}/mcp`, {
  method: 'POST', headers: H2,
  body: JSON.stringify({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'read_project_file', arguments: { path: '../../../etc/passwd' } },
  }),
});
const denyText = await denyRes.text();
must(denyText.includes('越界') || denyText.includes('拒绝'), '越界路径被拦截');

// 10) 测一次 git diff（测试项目已 git init）
const gitRes = await fetch(`${B}/mcp`, {
  method: 'POST', headers: H2,
  body: JSON.stringify({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'get_git_diff', arguments: {} },
  }),
});
const gitText = await gitRes.text();
// 未初始化 git 时返回明确提示也算正常；有仓库时必须能取到 status/diff
must(gitText.includes('git status') || gitText.includes('不是 Git 仓库'), 'get_git_diff 可正常执行');

console.log(failed === 0 ? '\n🎉 全部通过' : `\n⚠️ 有 ${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
