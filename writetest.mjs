/** 写入路径自测：任务单、局部替换、新建文件、越权拒绝 */
import fs from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';

const B = 'http://127.0.0.1:8787';
const cred = JSON.parse(fs.readFileSync(new URL('./credentials.json', import.meta.url), 'utf8'));

const reg = await (await fetch(`${B}/register`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    client_name: 'wtest', redirect_uris: ['http://localhost/callback'],
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    token_endpoint_auth_method: 'client_secret_post',
  }),
})).json();
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const u = new URL(`${B}/authorize`);
for (const [k, v] of Object.entries({
  response_type: 'code', client_id: reg.client_id, redirect_uri: 'http://localhost/callback',
  code_challenge: challenge, code_challenge_method: 'S256', state: 's', scope: 'mcp',
})) u.searchParams.set(k, v);
const reqId = /name="req" value="([^"]+)"/.exec(await (await fetch(u, { redirect: 'manual' })).text())[1];
const consent = await fetch(`${B}/consent`, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ req: reqId, password: cred.login_password }), redirect: 'manual',
});
const code = new URL(consent.headers.get('location')).searchParams.get('code');
const tok = await (await fetch(`${B}/token`, {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'authorization_code', code, redirect_uri: 'http://localhost/callback',
    client_id: reg.client_id, client_secret: reg.client_secret, code_verifier: verifier,
  }),
})).json();

const H = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${tok.access_token}` };
const init = await fetch(`${B}/mcp`, {
  method: 'POST', headers: H,
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'w', version: '1' } } }),
});
const sid = init.headers.get('mcp-session-id');
await init.text();
const H2 = { ...H, 'mcp-session-id': sid };
await fetch(`${B}/mcp`, { method: 'POST', headers: H2, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });

let fails = 0;
const call = async (name, args) => {
  const r = await fetch(`${B}/mcp`, {
    method: 'POST', headers: H2,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const t = await r.text();
  const m = /"text":"((?:[^"\\]|\\.)*)"/.exec(t);
  return { text: m ? JSON.parse(`"${m[1]}"`) : t, isError: t.includes('"isError":true') };
};
const check = (ok, msg) => { console.log(`${ok ? '✅' : '❌'} ${msg}`); if (!ok) fails++; };

// 1) 写任务单
let r = await call('write_task_note', { content: '# 任务单\n\n测试内容\n' });
check(!r.isError && r.text.includes('GEMINI_TASK.md'), `write_task_note → ${r.text.slice(0, 60)}`);
check(fs.existsSync(new URL('./_testproj/GEMINI_TASK.md', import.meta.url)), '磁盘上确实生成了 GEMINI_TASK.md');

// 2) 局部替换
r = await call('patch_project_file', {
  path: 'src/a.js',
  patches: [{ oldText: 'export const a=1;', newText: 'export const a=2;' }],
});
check(!r.isError, `patch_project_file → ${r.text.slice(0, 80)}`);
check(fs.readFileSync(new URL('./_testproj/src/a.js', import.meta.url), 'utf8').includes('a=2'), '文件内容已改');

// 3) 多处匹配必须整体中止（先造一个真正出现两次的文本）
await call('write_project_file', { path: 'src/c.js', content: 'DUP\nother\nDUP\n' });
r = await call('patch_project_file', {
  path: 'src/c.js',
  patches: [{ oldText: 'DUP', newText: 'ONE' }],
});
check(r.isError && r.text.includes('多处'), `多处匹配被拒绝 → ${r.text.slice(0, 60)}`);
check(fs.readFileSync(new URL('./_testproj/src/c.js', import.meta.url), 'utf8') === 'DUP\nother\nDUP\n', '被拒绝时文件未被改动（未落盘）');

// 3b) 找不到匹配也必须中止
r = await call('patch_project_file', {
  path: 'src/c.js',
  patches: [{ oldText: 'NOT_EXIST_XYZ', newText: 'x' }],
});
check(r.isError && r.text.includes('找不到'), `无匹配被拒绝 → ${r.text.slice(0, 60)}`);

// 4) 新建文件
r = await call('write_project_file', { path: 'src/b.js', content: 'export const b=1;\n' });
check(!r.isError, `write_project_file 新建 → ${r.text.slice(0, 60)}`);

// 5) 白名单外写入必须拒绝
r = await call('write_project_file', { path: 'src/../../evil.txt', content: 'x' });
check(r.isError, `越界写入被拒 → ${r.text.slice(0, 50)}`);

// 6) 隐藏文件必须拒绝
r = await call('write_project_file', { path: 'src/.hidden.js', content: 'x' });
check(r.isError && r.text.includes('隐藏'), `隐藏文件被拒 → ${r.text.slice(0, 50)}`);

// 7) 非白名单目录必须拒绝（父目录不存在或不在白名单都算正确拒绝）
r = await call('write_project_file', { path: 'random/x.js', content: 'x' });
check(r.isError && (r.text.includes('白名单') || r.text.includes('父目录不存在')), `非白名单目录被拒 → ${r.text.slice(0, 60)}`);

// 8) 二进制后缀必须拒绝
r = await call('write_project_file', { path: 'src/x.exe', content: 'x' });
check(r.isError, `非文本后缀被拒 → ${r.text.slice(0, 50)}`);

console.log(fails === 0 ? '\n🎉 写入路径全部符合预期' : `\n⚠️ ${fails} 项不符合预期`);
process.exit(fails ? 1 : 0);
