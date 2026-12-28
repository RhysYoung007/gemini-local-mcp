# gemini-local-mcp · 安装进度与使用说明

> 目标：让 Gemini 网页端 / 手机 App 通过 Tailscale 加密公网通道，直连本机的一个项目文件夹。
> 按 `https://www.bilibili.com/opus/1275808756756643846` 这份教程实现。
> 首次配置完成：**2026-12-09**

---

## 一、当前状态（已完成 / 待办）

| 项 | 状态 | 说明 |
|---|---|---|
| Node.js | ✅ 已有 | v22.23.4 |
| Git for Windows | ✅ 已有 | 2.55.0 |
| Antigravity | ✅ 已有 | — |
| `C:\gemini-local-mcp` 服务代码 | ✅ **已完成** | `server.mjs` / `package.json` / `start.ps1` 全部由本地生成 |
| npm 依赖 | ✅ 已装 | `@modelcontextprotocol/sdk 1.32.2`、`express`、`zod` |
| 本地服务自测 | ✅ **20 项全通过** | OAuth 注册→授权→换 token→MCP 8 工具→沙箱拦截 |
| 写入安全自测 | ✅ **12 项全通过** | 白名单、越界、隐藏文件、多处匹配回滚 |
| `~/.gemini/GEMINI.md` | ✅ 已写入 | AGY 协作规则 |
| Gemini 自定义指令 | ✅ 已备好 | 见 `Gemini自定义指令.txt`，需你手动粘贴 |
| **Tailscale** | ✅ **已装并连上** | v1.106.4，节点 `laptop-l1a9sqr0` / `100.67.154.91` |
| **Tailscale Funnel** | ✅ **已开启** | `https://laptop-l1a9sqr0.tailb31e39.ts.net` → `127.0.0.1:8787` |
| **公网域名填入 server.mjs** | ✅ **已填** | 第 39 行 `https://laptop-l1a9sqr0.tailb31e39.ts.net` |
| **公网端到端自测** | ✅ **20 项全通过** | 直接打公网 HTTPS 域名跑完整 OAuth + 8 工具 |
| **桌面启动图标** | ⏳ 等你的项目路径 | 跑 `生成桌面启动图标.ps1` 生成 |
| **Gemini 侧绑定** | ⏳ 待你在 Gemini 填凭据 | 见第五章 |

---

## 二、目录与文件

```
C:\gemini-local-mcp\
├─ server.mjs                主服务（8 个工具 + OAuth 2.1 + 路径沙盒）
├─ start.ps1                 启动脚本（支持 -ProjectDir）
├─ 生成桌面启动图标.ps1        生成桌面 .bat 图标
├─ Gemini自定义指令.txt        粘贴到 Gemini 的指令
├─ package.json              依赖声明
├─ credentials.json          ⚠️ 含 CLIENT_ID / CLIENT_SECRET / LOGIN_PASSWORD
├─ registered-clients.json   ⚠️ 已授权的客户端
├─ tokens.json               ⚠️ 已签发的令牌
├─ selftest.mjs              只读链路自测（20 项）
├─ writetest.mjs             写入链路自测（12 项）
└─ _testproj\                测试用沙盒项目（可删）
```

> ⚠️ **三个凭据文件绝不能外发**。要把这个文件夹发给别人，先删掉 `credentials.json`、`registered-clients.json`、`tokens.json` 和 `node_modules`，对方首次启动会自动生成全新的一套。

---

## 三、已完成（2026-12-09 实测）

### Tailscale 部分

```powershell
$ tailscale funnel status
# Funnel on:
#     - https://laptop-l1a9sqr0.tailb31e39.ts.net
https://laptop-l1a9sqr0.tailb31e39.ts.net (Funnel on)
|-- / proxy http://127.0.0.1:8787
```

- 节点：`laptop-l1a9sqr0` / `100.67.154.91` / v1.106.4 / Windows 11
- tailnet：`tailb31e39.ts.net`
- Funnel 授权：已通过（`login.tailscale.com/f/funnel`）

### 公网端到端验证 —— 20 项全通过

直接对 `https://laptop-l1a9sqr0.tailb31e39.ts.net` 跑完整流程：

```
✅ 动态客户端注册 201        ✅ 错误密码被拒 401
✅ 授权页 200 + 密码框        ✅ 正确密码 → 302 + 授权码 + state 带回
✅ 换到 access_token / refresh_token
✅ MCP initialize 200         ✅ 拿到 session id
✅ tools/list 返回 8 个工具
✅ list_project_files 读到沙盒文件
✅ 越界路径被拦截             ✅ get_git_diff 正常
```

公网 `/mcp` 未带 token 返回 **401**，且响应头指向正确的公网元数据地址：

```
Www-Authenticate: Bearer error="invalid_token",
  resource_metadata="https://laptop-l1a9sqr0.tailb31e39.ts.net/.well-known/oauth-protected-resource/mcp"
```

---

## 四、Gemini 侧绑定（现在就能做）

1. Gemini → 左下 **设置 → 关联应用** → 右上 **+ 自定义**
2. **MCP 服务器网址**：`https://<设备名>.<域名>.ts.net/mcp`（末尾**不要**多打斜杠）
3. 展开 **高级选项**，填 `CLIENT_ID` 与 `CLIENT_SECRET`
4. 下一步 → 会跳到你本地服务的深色授权页 → 输入 `LOGIN_PASSWORD` → 确认
5. 勾选确认，命名（如 `Gemini Local Mcp`），看到识别出 **8 个可用操作** 后连接
6. 新开对话测一句：`@Gemini Local Mcp 列出项目根目录文件`

**验收标志**：浏览器直接打开 `/mcp` 显示 **401** 是**成功**，说明公网通了、门禁在工作。

---

## 五、8 个工具能干什么

| 工具 | 读/写 | 作用 |
|---|---|---|
| `list_project_files` | 读 | 列项目文件树（跳过 node_modules/.git） |
| `search_project_files` | 读 | 关键词/正则搜索，返回 文件:行号:摘录，最多 50 条 |
| `read_project_file` | 读 | 按行号读取，默认 500 行 / 上限 1500 行；超长单行用 `charOffset` 续读 |
| `get_git_diff` | 读 | git status + git diff（含已暂存） |
| `write_task_note` | 写 | 只允许覆写根目录 `GEMINI_TASK.md` |
| `patch_project_file` | 写 | 1–20 段精确替换，`oldText` 必须唯一匹配，任一段失败整体不落盘 |
| `write_project_file` | 写 | 白名单内新建文本文件；覆写仅限 300 行以内小文件 |
| `run_build_check` | 执行 | 只跑项目内固定脚本，参数仅放行 `--flag` / `key=value`，绝不开任意 shell |

**可写范围**（在 `server.mjs` 的 `WRITABLE_SRC_PREFIXES` / `WRITABLE_EXACT_FILES` 里改）：

```
目录：src/  app/  scripts/  pages/  components/  server/  lib/  docs/
文件：GEMINI_TASK.md  package.json  README.md
```

---

## 六、写入链路实测（2026-12-09 本机）

`writetest.mjs` —— 12 项全通过（当时对 `_testproj` 跑的）：

```
✅ write_task_note 落盘
✅ patch_project_file 局部替换 + 保留原换行风格
✅ 多处匹配 → 整体中止且文件未改动
✅ 无匹配 → 整体中止
✅ 新建文件
✅ 越界写入被拒      ✅ 隐藏文件被拒
✅ 非白名单目录被拒   ✅ 非文本后缀被拒
```

> 回归命令：`node selftest.mjs`（只读链路） / `node writetest.mjs`（写入链路）。
> 想打公网地址测：`MCP_BASE="https://laptop-l1a9sqr0.tailb31e39.ts.net" node selftest.mjs`

---

## 七、常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 浏览器开 `/mcp` 显示 401 | **正常**，门禁在工作，去 Gemini 绑定即可 |
| `/mcp` 一直转圈 | 代理软件（Clash / Mihomo / v2ray）开了 TUN 模式，与 Tailscale 虚拟网卡冲突。把 `*.ts.net` 和 `tailscaled.exe` 加直连规则，或临时关 TUN |
| `/mcp` 显示 502 | 公网通道在，但本地服务没起。双击桌面启动图标 |
| 提示 Write denied | 目标不在白名单，或整文件覆写超过 300 行。改用 `patch_project_file` |
| 关掉黑框后 Gemini 掉线 | 正常，黑框就是服务本体。重开即可，token 不会失效 |
| 双击 .bat 一闪而退 | 项目路径填错，或 8787 被旧进程占用。`Get-Process node \| Stop-Process -Force` 后重启 |
| 拿不到 git diff | 项目没 `git init`，或装完 Git 后没重启黑框 |

---

## 八、安全边界（务必知道）

1. **只暴露一个文件夹**：路径全部经 `realpath` 校验，`..` 与软链接越权都会被拦。
2. **不能跑任意命令**：`run_build_check` 只执行项目内脚本，参数走白名单。
3. **写入受白名单 + 后缀 + 大小三重限制**。
4. **公网入口可随时切断**：关黑框 = 本地断；`tailscale funnel reset` = 公网彻底关。
5. **凭据文件不进版本库、不外发**。
6. 本服务的 OAuth 密码门禁是**唯一**的登录凭证，泄露等于项目文件夹对外裸奔——不要截图发群。
