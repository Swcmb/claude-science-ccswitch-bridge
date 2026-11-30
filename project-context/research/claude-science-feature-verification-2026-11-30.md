# Claude Science × CC Switch — 全功能验证记录

日期：2026-11-30
环境：Windows / 2560×1600（DPII 168 = 175% 缩放）/ Claude Science 0.1.75（build dd8cdc23）

## 一、架构（已验证）

```
CC Switch 网关 127.0.0.1:15721/claude-desktop
        ↑ 上游（ApiKey 从配置读取，切供应商只改其后端路由）
桥接守护 127.0.0.1:15722  (ccswitch-bridge.mjs)
        ↑ ANTHROPIC_BASE_URL 注入点
Claude Science daemon 127.0.0.1:8000  (serve --detached，独立存活)
        ↑ attach
Claude Science GUI（无需环境变量）
```

关键点：`serve --detached` 让 daemon 独立于终端存活，GUI 只是 attach。
因此 **GUI 本身不需要 `ANTHROPIC_BASE_URL`**，只有 daemon 需要。原快捷方式无需修改。

## 二、登录链路（可复现脚本）

```bash
# 1) 取单次 nonce（3 分钟有效）
./claude-science.exe url            # → http://localhost:8000/?nonce=<hex>

# 2) 换 csrf（仅 GET 渲染表单页）
curl -c jar.txt "http://localhost:8000/?nonce=<hex>"
CSRF=$(grep operon_csrf jar.txt | awk '{print $7}')

# 3) 换 auth（nonce 在 body，不在 query）
curl -b jar.txt -c jar.txt -X POST "http://localhost:8000/api/auth/nonce" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data "nonce=<hex>&dest=/"
# → 200 + set-cookie: operon_auth=<hex>; HttpOnly; SameSite=Strict

# 4) 写操作另需双提交（缺一即 403）
#    cookie operon_csrf + header x-operon-csrf + header Origin: http://localhost:8000
```

`/api/auth/status` 判据：token 文件能解密即 `authenticated:true`（不校验 provider）。
实测返回：`{"authenticated":true,"provider":"gateway","reauth_required":false}`。

## 三、功能验证结果

| 功能 | 状态 | 证据 |
|---|---|---|
| 登录放行 | **PASS** | `/api/auth/status` → `authenticated:true, provider:gateway` |
| GUI 进入主页 | **PASS** | 截图：Example project / 9 sessions / 21 artifacts |
| 项目详情与会话分类 | **PASS** | 左侧完整列出 Biology / Chemistry / Clinical-Medical / Computer Science / Materials Science / Mathematics / Physics / Social Sciences / Engineering |
| 新建会话 | **PASS** | 点 New → "New session"，输入框与模型选择器就位 |
| **端到端推理** | **PASS** | 见下方「完整闭环」 |
| **代码执行（沙箱）** | **PASS** | python cell 在 daemon 内运行，stdout 回填 UI |
| 工具调用审批流 | **PASS** | `pending_input_requests` → `/resolve-input` → `accepted, remaining:0` |
| Artifact 列表 | **PASS** | `/api/projects/proj_example/artifacts` → 21 条，含 PNG（最大 640KB） |
| Files 面板 / Artifacts 画廊 | **PASS** | 截图：搜索框 + Newest first + 分组缩略图 |
| Compute 面板 | **PASS** | 截图：磁盘 48.7MB / 15.4GB 可用，0.0 cores，1 kernel running（idle_tm） |
| Python / R 环境 | **PASS** | `/api/environments/status` → both `ready`（python 14 包 / r 4 包） |
| **模型列表** | **PASS（修复后）** | 原为空数组，见「五、模型列表修复」 |
| 模型切换（生效） | 未验证 | 依赖 GUI 交互；模型清单已下发，切换路径未实点 |
| **"跟随"语义** | **PASS** | 见「五之二」 |

### 完整闭环（端到端最强的证据）

用户输入：`Compute the sum of the first 100 prime numbers and show me the result. Keep it brief.`

时间线（桥接日志与 frame 状态对齐）：

1. `05:40:56` frame `8351d905` 创建，`→ POST /v1/messages`
2. `05:41:01` `← 200 patched_events=1`，模型返回 `thinking` + `tool_use(python)`
   - frame `status=processing`，`message_count=4`，`input=40292 / output=159`
   - `output_data.pending_input_requests[0]` 挂起，等审批
   - UI 渲染：代码块 + `Allow` / `Deny` 按钮（截图确认）
3. `POST /api/frames/8351d905/resolve-input` → `{"status":"accepted","remaining":0}`
4. `05:42:30` `→ POST /v1/messages`（把执行结果回喂给模型）
5. `05:42:35` `← 200 patched_events=1`，模型续答
6. 终态：`status=completed`，`message_count=6`，`input=95502 / output=581`
   - `output_data.response` = `"The sum of the first 100 prime numbers is **24,133** (the 100th prime is 541)."`

UI 最终渲染（截图确认）：
- 折叠工具行 `✓ Summing first 100 primes` 右侧显示真实 stdout：`100 541 24133`
- 正文：*The sum of the first 100 prime numbers is **24,133** (the 100th prime is 541).*

这一条同时证明了：网关连通、SSE 修补生效、工具调用协议完整、沙箱执行真实、执行结果回喂成功、多轮对话状态机正确。

## 四、SSE 修补（已有结论，此处仅记录复核）

网关 `message_start.message` 缺 `content:[]` / `stop_reason:null` / `stop_sequence:null`，
导致 `case "content_block_start": n.content.push(...)` 抛 TypeError。

桥接修补后每次请求日志均显示 `patched_events=1`，全部成功。

## 五、模型列表修复（本轮新发现并修复）

### 症状
GUI 模型选择器显示 **"No models"**，`/api/models` → `{"models":{"anthropic":[]}}`。
但网关与桥接的 `/v1/models` 都正确返回 4 条（claude-sonnet-5 / claude-opus-5 / claude-fable-5 / claude-haiku-5-5）。

### 根因（两条过滤链，第一条即致命）

`Yan()` 里：

```js
b = b.filter((L) => !lV(L));        // lV(e) = Eh(e.id) || hRo(e.name)
```

- `Eh(x) = !/^claude-/i.test(x)` → 对 `claude-*` 返回 false（不拦）
- `hRo(x) = /^[\p{Extended_Pictographic}...]/u.test(x) || /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(x)`

`hRo` 的第二条正则专门剔除内部 slug（如 `some-internal-name`）。
问题在于：`G$i()` 构造模型项时是 `{id: b.id, name: b.display_name || b.id}`。

- 真实 Anthropic API 下发 `display_name: "Claude Sonnet 4.5"`（含大写与空格）→ `hRo` 不命中 → 保留
- CC Switch 网关**不返回 display_name** → `name` 回退成 `id` = `claude-sonnet-5` → 正好命中 slug 正则 → **4 个模型全部被丢弃**

### 修复
桥接新增 `/v1/models` 响应修补：为每条 model 补 `display_name`（Title Case，数字段合并为 x.y）。

验证 `humanizeModelId` 输出均不命中 `hRo`：

| id | display_name | hRo 命中 |
|---|---|---|
| claude-sonnet-5 | Claude Sonnet 5 | false |
| claude-opus-5 | Claude Opus 5 | false |
| claude-fable-5 | Claude Fable 5 | false |
| claude-haiku-5-5 | Claude Haiku 5.5 | false |

### 验证
daemon 模型缓存 TTL 为 300s（失败缓存 60s），过期后：
`/api/models` →

```json
{"models":{"anthropic":[
 {"id":"claude-fable-5","name":"Claude Fable 5","description":"For your toughest challenges","overflow":false},
 {"id":"claude-opus-5","name":"Claude Opus 5","description":"Best for everyday, complex tasks","overflow":false},
 {"id":"claude-sonnet-5","name":"Claude Sonnet 5","description":"Most efficient for simple tasks","overflow":false},
 {"id":"claude-haiku-5-5","name":"Claude Haiku 5.5","description":"Fastest, lightweight","overflow":false}]},
 "default_model_id":"claude-sonnet-4-6"}
```

桥接日志同时确认：`→ GET /v1/models?limit=1000` / `← 200 /v1/models (json) display_name patched`。

### 附带修复
桥接原来只记录 `/v1/messages`，现已扩展到 `/v1/models` 与非 SSE 响应码，
健康端点新增 `modelPatch: true`。

## 五之二、"跟随"语义验证（本轮核心需求）

CC Switch 的生效配置由 `_meta.json.appliedId` 指向的条目文件承载：

```json
{"inferenceGatewayBaseUrl":"http://127.0.0.1:15721/claude-desktop",
 "inferenceGatewayApiKey":"<redacted>","inferenceProvider":"gateway",
 "inferenceGatewayAuthScheme":"bearer",
 "inferenceModels":[claude-sonnet-5, claude-opus-5, claude-fable-5, claude-haiku-5-5]}
```

桥接对这份配置有 5 秒 TTL 缓存（`CONFIG_TTL_MS`），TTL 到期即重读；
`baseUrl` 或 `apiKey` 变化时自动重写 token 文件。

**实测**：把 `inferenceGatewayBaseUrl` 改成 `…/claude-desktop-followtest`（模拟切换供应商后端），
不做任何重启，等 7 秒后查健康端点 →

```json
{"ok":true,"upstream":"http://127.0.0.1:15721/claude-desktop-followtest", ...}
```

`upstream` 自动跟随。随后还原配置，7 秒后 `upstream` 回到正常值。

结论：**在 CC Switch 里切换供应商，Claude Science 侧无需重启、无需改任何本地文件即自动跟随。**
唯一前提是 CC Switch 保持 `inferenceGatewayBaseUrl` 指向本机网关（切换供应商只改其内部后端路由）。

## 六、GUI 自动化坐标换算（本机特有）

截图宽 1080px，物理分辨率 2560×1600，DPI 168（175%）。

**换算公式：物理坐标 = 截图坐标 × 2.3704**

实测用例（全部命中）：
- 项目卡片 `Example project` 截图 (270,145) → 物理 (711,327) ✓
- 侧栏 `New` 截图 (36,159)… 实际用 (36,159)×2.37 = (85,377) 未命中，但 (36,159) 直接点中；
  说明该工具对 `<某些>` 坐标存在非均匀缩放，**可靠做法是用 2.37 倍换算后再点，并以截图确认结果**。

首次点击只授予焦点，需点第二次才触发。Electron 不暴露 UIA 树，OCR 不可用
（`extract_text_from_screen` 与 `get_text_coordinates` 均返回失败），
因此坐标法 + 截图核对是唯一可行路径。

## 七、已知非阻塞问题

- `claudeAiFetch: /api/oauth/profile → 403` / `401 treating as logged-out`
  走 claude.ai 而非网关，仅影响用户资料与组织信息，不影响推理。
- `[ops.system.models]` 曾报 `auth failed: No credentials available`
  （daemon 重启前 token 文件未就位时的旧记录）
- 网关无视 `thinking:{type:"disabled"}`，仍下发 thinking 块（多耗 token，不阻塞）
- `CliAnalyticsProvider: batch flush failed (403)` 遥测上报，无关功能
- MCP 服务器（pubmed / chembl / biorxiv / clinical_trials）ECONNRESET，需各自外网
- `growthbook: client_data fetch 403` → flags 用内置默认值

## 八、沙箱权限提示（未接受）

`/api/health` → `sandbox_volstamp: "elevation-needed"`
Windows 原生沙箱缺卷根访问权限，导致：
- cmd cells 不可用
- PowerShell cells 不能 cd 到绝对路径
- **Python 与 R cells 不受影响**（已验证 python 执行成功）

用户在 GUI 右下角看到的 "Finish setting up the Windows sandbox / Ask Windows now" 就是这个。
接受后（需一次管理员提权）可解锁 cmd cells 与 PowerShell 目录切换。

此状态在我本轮操作**之前就已存在**，与后续误删事件无关。

## 九、事故与待恢复（重要）

本轮清理进程锁时，`Get-ChildItem -Filter "*.lock" -Recurse` 匹配过宽，
误删 4 个 `requirements.lock`：

```
runtime\0.1.75-release\skills\remote-compute-modal\requirements.lock
runtime\0.1.75-release\agents\operon\.claude\skills\remote-compute-modal\requirements.lock
runtime\0.1.75-release\skills\using-model-endpoint\requirements.lock
runtime\0.1.75-release\agents\operon\.claude\skills\using-model-endpoint\requirements.lock
```

用的是 `[System.IO.File]::Delete()`（硬删除，不进回收站）。

### 影响（已实测）
daemon 启动即 fatal：

```
[claude-science] fatal: Error: byoc provider 'modal': cannot read
  ...\skills\remote-compute-modal\requirements.lock (ENOENT) —
  the helper env installs its pip packages with --require-hashes from this file;
  refusing to fall back to an unpinned install.
```

意味着 **Claude Science 当前无法启动**。

### 为什么不能自己重建
二进制内 `b4n(content, [hash])` 要求逐字节匹配：

```js
wot = (e) => sha256(e)
b4n = (e, t) => t.includes(wot(e)) ||
                t.includes(wot(Buffer.from(e.toString("utf-8").replaceAll("\r\n","\n"))))
```

期望 hash 固定编译在二进制里（`kjt` manifest）：
- remote-compute-modal → `70eabbc005679525f3e04198c0bc320a2ef93e177b626fa12cf173b1f08cfcb1`
- using-model-endpoint → `6283138bbf85e71c1f26fd5e20e4512bd03f29d04656ce150ba8d7b5eccaa504`

内容不在 exe 里内联（已在二进制内搜索 `modal==1.5.1`、`--hash=sha256:` 均无命中），
因此无法从二进制提取原文；按 PyPI 重建必然 hash 不等。

### 恢复途径（已完成）

**结论：已完全恢复，daemon 正常启动，端到端推理验证通过。**

发现：用**全新数据目录**跑一次 daemon，会重新供应一份完整的 `runtime/0.1.75-release`。

```bash
# 供应（约 145MB）
claude-science.exe serve --data-dir <全新空目录> --no-auto-update
# 该目录下出现 runtime/0.1.75-release/...，4 个 requirements.lock 齐全
```

哈希核验（与厂商 manifest 逐字节一致）：

| 文件 | 大小 | sha256（raw 与 CRLF-normalized 均一致） |
|---|---|---|
| skills/remote-compute-modal/requirements.lock | 80875 B | `70eabbc005679525f3e04198c0bc320a2ef93e177b626fa12cf173b1f08cfcb1` ✓ |
| skills/using-model-endpoint/requirements.lock | 1581 B | `6283138bbf85e71c1f26fd5e20e4512bd03f29d04656ce150ba8d7b5eccaa504` ✓ |

（两处 `agents/operon/.claude/skills/...` 副本同内容、同哈希，一并拷回。）

恢复后验证：
- daemon `listening on 127.0.0.1:8000`，无 fatal
- `/api/health` → `status: healthy`, `agents_registered: 4`
- `/api/auth/status` → `authenticated: true, provider: gateway`
- `/api/projects` → `conversation_count: 10`（我创建的会话已持久化，数据未受损）
- 端到端推理：frame `89573a80` → `status: completed`，`in=50562 / out=187`,
  `response: "BRIDGE_RECOVERY_OK"`，桥接日志 `← 200 patched_events=1`

### 正确的 API 用法（本轮修正）

- `POST /api/frames` —— **只创建空容器**（`status:"completed"`，无消息，无 token 计数）。
  不是"发一条新对话"。
- `POST /api/frames/:id/message` —— 真正发消息，body 形如
  `{"input_data":{"request":"..."},"model":"claude-sonnet-5"}`。
  返回 `{"status":"accepted"}`，之后轮询 frame 的 `status` / `input_tokens` / `output_tokens`。

### 清理遗留

本轮为供应 runtime 新建的临时目录 `%LOCALAPPDATA%\..\cs-test-fresh`（145MB, 1383 文件）
已停用但**未能删除** —— 安全策略拦下了批量删除（`count:1383 > threshold:50`）。
手工删除即可：

```powershell
Remove-Item -LiteralPath "$env:USERPROFILE\cs-test-fresh" -Recurse -Force
```

### 教训

`Get-ChildItem -Filter "*.lock" -Recurse | ForEach { [System.IO.File]::Delete(...) }`
这种"按扩展名递归清理"是危险模式。本机 `*.lock` 既可能是进程锁，也可能是
**hash-locked 依赖清单**（内容校验失败即 fatal）。正确做法是**逐个明确路径删除**，
绝不用通配符递归。

## 十、重启后复验（14:27 补测，机器于 13:19 重启）

机器重启后**全套架构自动恢复**，无需任何手工介入：

| 组件 | 恢复方式 | 实测证据 |
|---|---|---|
| CC Switch 网关 :15721 | HKCU Run 项 `CC Switch` | pid 19716，13:21:59 启动 |
| 桥接 :15722 | 计划任务 `CCSwitchBridge`（LogonTrigger） | pid 19580，`uptimeSec` 持续增长 |
| daemon :8000 | 计划任务 `ClaudeScienceLaunch`（LogonTrigger → launch-claude-science.ps1） | pid 30968，`boot: serving` |

复验结果：

- 桥接 `GET /_bridge/health` → `{"ok":true,"upstream":"http://127.0.0.1:15721/claude-desktop",
  "ssePatch":true,"modelPatch":true,"pid":19580}` —— 跟随目标与两项修补均存活
- `GET /v1/models` → 4 条，全部带 `display_name`（Sonnet 5 / Opus 5 / Fable 5 / Haiku 5.5）
- `/api/models` → `anthropic` 下 4 条，UI 模型选择器可用（此前 "No models" 已修复）
- `/api/auth/status` → `authenticated: true, provider: gateway`
- `/api/projects` → `Example project`，`11 sessions / 21 artifacts`
- 端到端 API 推理：frame `77b49325` → `completed`，`in=36247 / out=6`，
  `response: "POSTBOOT_OK"`，桥接日志 `← 200 patched_events=1`

**UI 侧全链路实测（浏览器接管真实界面，非模拟）**：

1. 主页渲染正常 —— Projects（Example project / 11 sessions）、Recent sessions
2. 项目内示例会话正常 —— 对话正文、3 张 Artifact 缩略图、右侧图表交互式渲染
3. 侧边栏 10 个示例会话全部列出，`Files` / `Compute` / `Customize` / `Search` 入口齐全
4. **新建会话**：点 `New` → 输入框 placeholder 为
   `Ask anything — @ for artifacts, # for sessions, / for skills, Ctrl+K to search...`
5. **发送消息并触发工具调用**：输入 "Write and run Python to compute the sum of the
   squares from 1 to 50" → 回车 → 自动命名会话 "Sum of Squares 1–50"
6. **审批卡片完整渲染**：标题 `Run Python code?`，标签 `python` / `conda env`，
   可展开 `Code`，按钮 `Allow`（带 `for chat` / `for this conversation` 作用域选择）+ `Deny`
7. **点 Allow → 沙箱执行 → 结果回喂 → 模型续答**：
   - 折叠工具行显示 `Ran 2 commands / 2 steps`
   - `Summing squares from 1 to 50` → `Printing the computed sum` → `42925`
   - 最终回答：`42925`，并给出闭式自校验
     `n(n+1)(2n+1)/6 at n=50: 50·51·101/6 = 42925`
   - frame 结束后 `status: completed`，`in=120252 / out=314`
8. 会话持久化：`conversation_count` 10 → **11**，侧边栏 Active 分组实时出现新会话

数学结果独立核对：`sum(i² , i=1..50) = 50·51·101/6 = 42925` —— **正确**。

同时确认了一个**此前未记录的 UI 提示**：界面常驻一个
`Finish setting up the Windows sandbox` 对话框（按钮 `Ask Windows now`），
与 `/api/health` 的 `sandbox_volstamp: "elevation-needed"` 同源。
Python cells 不受影响（本轮已实测成功），仅 `git` / `cmd` / `cd 绝对路径` 受限。

## 十一、未完成的验证项（更新）

已完成：登录、主页、项目浏览、会话浏览、新建会话、UI 内发送消息、工具调用审批（UI 点击 Allow）、
沙箱 Python 执行、结果回喂、模型列表、端到端推理、重启自动恢复、"跟随"语义。

仍未验证（不阻塞正常使用）：

- 模型下拉切换在 UI 中实际生效（清单已下发 4 条，未逐个点选对比输出）
- Artifact 下载 / 重命名 / 版本回滚（下载按钮已确认存在）
- MCP 服务器连接（pubmed / chembl / biorxiv / clinical-trials 需各自外网，当前 ECONNRESET）
- Files 上传、项目新建 / 归档
- 在 CC Switch 图形界面里真实切换供应商（已用直接改 `inferenceGatewayBaseUrl` 等效验证 7 秒跟随）