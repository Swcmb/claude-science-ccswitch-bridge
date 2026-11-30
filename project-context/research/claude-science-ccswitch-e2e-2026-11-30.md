# Claude Science × CC Switch 网关 — 端到端验证记录

日期：2026-11-30
目标：让 Claude Science 跟随 CC Switch 的 Claude Desktop 配置

## 一、验证结论（已实测）

| 环节 | 状态 | 证据 |
|---|---|---|
| CC Switch 网关端点可用 | PASS | `POST http://127.0.0.1:15721/claude-desktop/v1/messages` → 200，返回标准 Anthropic SSE |
| token 注入让 UI 放行 | PASS | `/api/auth/status` → `{"authenticated":true,"provider":"gateway","reauth_required":false}` |
| 凭据解析链打通 | PASS | `~/.claude-science/.oauth-tokens/<id>.enc`（Fernet）被 `UA()` 识别为唯一 token 文件并成功解密 |
| base URL 注入生效 | PASS | 代理日志捕获到 `POST /v1/messages` + `GET /v1/models` |
| 真实推理跑通 | PASS | frame `1a950376` 产出 `in=33292 / out=755` tokens，模型输出 thinking + tool_call |
| **流解析兼容性** | **FAIL（原始网关）** | `Error: undefined is not an object (evaluating 'n.content.push')` → 重试 5 次全失败 |

## 二、根因（唯一阻塞点）

CC Switch 网关的 `message_start` 事件**缺少 3 个 Anthropic 规范必填字段**：

```json
// 网关实际返回
{"type":"message_start","message":{"id":"...","type":"message","role":"assistant",
 "model":"CodeArts/deepseek-v4.1-flash-1017","usage":{...}}}

// Anthropic 规范要求（Claude Science 依赖）
{"type":"message_start","message":{"id":"...","type":"message","role":"assistant",
 "model":"...","usage":{...},"content":[],"stop_reason":null,"stop_sequence":null}}
```

Claude Science 的流累积器：

```js
case "content_block_start": return n.content.push(t.content_block), n;
```

`n` = `message_start.message`。`n.content` 为 `undefined` → `TypeError`。

注意：网关**同时**忽略 `thinking:{type:"disabled"}`，仍强制下发 thinking 块——这不是阻塞点，Claude Science 能处理 thinking，只是让每次请求多花 token。

## 三、修复方案（已验证）

在 Claude Science 与网关之间插一层 SSE 补字段代理：只改 `message_start` 的 `message` 对象，补 `content:[]` / `stop_reason:null` / `stop_sequence:null`，其余字节透传。

验证脚本：`probe-sse-fix-proxy.mjs`（Node 22，零依赖，15722 → 15721/claude-desktop）

修复后同一请求：`n.content.push` 报错消失，agent 正常完成一轮 tool_use 循环。

## 四、接线方式（已实测有效）

```bash
# 1) token 文件（唯一 LLM 凭据入口，Fernet 格式）
~/.claude-science/.oauth-tokens/ccswitch0000000000000000000000000000.enc

# 2) 启动时注入 base URL（指向代理，不是直连网关）
export ANTHROPIC_BASE_URL="http://127.0.0.1:15722"
export ANTHROPIC_AUTH_TOKEN="<你的 CC Switch 网关 key>"
claude-science serve
```

关键约束（已由代码确认）：

- `.env` 文件白名单 `g3f` **不含** `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`，写文件无效
- `C7()` 的 `process.env.ANTHROPIC_AUTH_TOKEN` 兜底是死代码（首行 `if(!t)` 拦掉）
- `_b()` 读 `ANTHROPIC_BASE_URL` **是活的**，但只允许 http 指向 `127.0.0.1`/`[::1]`
- `config.toml` schema 只有 `[paths]` + `encryption_keys`，**无 base_url**
- shell 的 `main.js` 用 `{...process.env}` 透传到 daemon → 启动器环境注入有效

## 五、待办

1. **网关侧修复优先**：在 CC Switch 的 `message_start` 构造里补 3 个字段。这是最干净的方案，一次修好所有客户端。补字段位置在 `workbuddy2api` 适配层。
2. 若网关侧无法改：把 `probe-sse-fix-proxy.mjs` 产品化为常驻守护（开机自启 + 健康检查 + 上游切换时重连）。
3. Electron 窗口的 Sign In 页：API 层已 `authenticated:true`，窗口仍显示 Sign In，需单独排查 shell 层的 `operon_auth` cookie 获取时序（窗口启动早于 token 文件就位时会缓存未登录态）。
4. 关闭 `claudeAiFetch` 的 401 噪声：它走 claude.ai 而非网关，只影响用户资料/组织信息，不影响推理。

## 六、清理状态

- 测试帧已 `cancel`（`/api/frames/:id/cancel` → 200）
- `.oauth-tokens` 保留注入文件（这是方案的一部分，不是测试残留）
- 备份：`claude_desktop_config.json.bak-e2e`
- 诊断脚本：`probe-sse-fix-proxy.mjs`（保留，待产品化决策）