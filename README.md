# claude-science-ccswitch-bridge

让 **Claude Science** 通过 **CC Switch** 网关工作 —— 一个本地补丁层，修掉两处协议不兼容。

> **English TL;DR** — Claude Science (Anthropic's research IDE) refuses to talk to third-party
> gateway implementations. This project is a small local proxy that (1) patches malformed
> `message_start` SSE events that crash Claude Science's stream accumulator, and (2) injects
> `display_name` into `/v1/models` so the model picker isn't empty. It follows CC Switch's
> active provider config automatically — switch providers in CC Switch, no restart needed.

---

## 它解决什么问题

Claude Science 0.1.75 走自家 Anthropic API。把它指向兼容网关（CC Switch、one-api 之类）时，会遇到两个硬故障：

**故障一：对话直接崩**

```
TypeError: undefined is not an object (evaluating 'n.content.push')
```

网关返回的 `message_start` 事件里，`message` 对象缺三个字段。Anthropic 官方 API 一定会给：

```json
{
  "type": "message_start",
  "message": {
    "content": [],          // ← 缺这个
    "stop_reason": null,    // ← 缺这个
    "stop_sequence": null   // ← 缺这个
  }
}
```

Claude Science 的流累积器在 `case "content_block_start"` 分支直接执行 `n.content.push(...)`，`content` 是 `undefined` 就抛错。重试 5 次全失败，会话彻底不可用。

**故障二：模型选择器空着**

网关通常不返回 `display_name`。Claude Science 构造模型项时：

```js
{ id: b.id, name: b.display_name || b.id }   // 没有 display_name → name 变成 slug
```

然后被自己的过滤函数丢掉：

```js
const Eh  = (e) => !/^claude-/i.test(e);                                  // 检查 id
const hRo = (e) => /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(e) || ...;      // 检查 name
const lV  = (e) => Eh(e.id) || hRo(e.name);                               // 命中任一 → 丢弃
```

`claude-sonnet-5` 这个 slug 恰好匹配「纯小写字母+连字符」正则 `hRo`，于是所有模型都被判定为非法。UI 显示 "No models"，尽管 `/v1/models` 明明返回了 4 条。

---

## 架构

```
CC Switch 网关        127.0.0.1:15721/claude-desktop
      ↑  上游（切供应商只改这里，桥接自动跟随）
桥接守护              127.0.0.1:15722   ← 本项目
      ↑  ANTHROPIC_BASE_URL 注入点 + 协议修补
Claude Science daemon 127.0.0.1:8000    (serve --detached，独立存活)
      ↑  attach
Claude Science GUI                       （自己 attach，无需环境变量）
```

**关键设计**：`serve --detached` 让 daemon 独立于终端存活，GUI 只是 attach 上去。
所以 **GUI 不需要任何环境变量**，只有 daemon 需要 `ANTHROPIC_BASE_URL`。
原快捷方式不用改，桥接挂掉重连界面也不受影响。

桥接做三件事：

1. 从 CC Switch 的 `configLibrary` 读出当前生效的网关地址与 Key（不硬编码任何凭据；
   key 被写成 `__sealed__:v1:` 密文时自动回退到 `cc-switch.db` 取明文）
2. 维护 `~/.claude-science/.oauth-tokens/<id>.enc`，让 UI 认为已登录
3. 转发请求，顺手修 `message_start` 与 `/v1/models`；SSE 解析按字节流增量解码
   （`StringDecoder`，不怕 UTF-8 被切成两半），事件分隔符同时认 LF / CRLF / CR
   （不怕上游用 `\r\n\r\n` 导致实时流式卡到响应结束）

---

## 快速开始

### 前置

- Windows（PowerShell 脚本按 Windows 写；桥接本身是纯 Node，跨平台可自行改）
- [Claude Science](https://claude.ai) 0.1.75 已安装（默认在 `%LOCALAPPDATA%\Programs\ClaudeScience`）
- [CC Switch](https://github.com/farion1231/cc-switch) 已配置好一个可用的 Claude 供应商
- **Node.js ≥ 22.5**（要 `node:sqlite` 内置模块；见下）

> **为什么是 22.5 而不是 18**：CC Switch 新版本会把网关 Key 落盘成 `__sealed__:v1:` 密文，
> 桥接需要读 `cc-switch.db` 才能取回明文，用的是 Node 22.5 才有的内置 `node:sqlite`。
> **不需要 Python**、不需要任何 npm 依赖、不需要编译原生模块。
>
> 查版本：`node -v`。低于 22.5 时 `--check` 会明确报
> `node:sqlite unavailable (...) Requires Node >= 22.5`——注意这**只**在你恰好遇上
> sealed key 时才会触发；如果 CC Switch 配置里 Key 是明文，老版本 Node 也能跑。

### 启动

```powershell
# 1) 先体检：确认能读到配置、上游通、Key 有效（不监听端口）
node ccswitch-bridge.mjs --check

# 2) 拉起全链路（桥接 + daemon + GUI）
powershell -ExecutionPolicy Bypass -File .\launch-claude-science.ps1
```

三个 CLI 入口，都不监听端口：

| 命令 | 作用 |
|---|---|
| `--check` | 体检：打印配置、Key 来源、token 文件状态，并解密自校验 |
| `--restore-tokens` | 把桥接"让位"备份的原生 `.enc` 搬回 `.oauth-tokens` |
| `--quiet` | 静音日志（可与上面两个组合） |

`--check` **不会输出任何 Key 字符**，包括前后缀。它只报告校验所需的元信息：
Key 来源（`source: config|db`）、长度、格式标记，以及 token 的 `access_token set`、
长度、provider 和解密校验状态。上面"除此之外不会有任何 Key 出现在日志"的承诺覆盖
`--check` 的终端输出——这是被自动化测试逐字符断言的（见下方「开发与测试」）。

首次运行若提示未登录，取一次性链接并打开：

```powershell
& "$env:LOCALAPPDATA\Programs\ClaudeScience\claude-science.exe" url
```

### 后台常驻（可选）

用计划任务让桥接开机自启，登录后自动就绪：

```powershell
$action  = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PWD\start-bridge.ps1`""
$trigger = New-ScheduledTaskTrigger -AtLogOn
Register-ScheduledTask -TaskName "CCSwitchBridge" -Action $action -Trigger $trigger -Force
```

杀进程后要重启，直接 `Start-ScheduledTask -TaskName CCSwitchBridge` 最省事。

---

## 跟随行为（本项目核心）

桥接每 5 秒重读 CC Switch 的生效配置。改 `configLibrary` 里的 `inferenceGatewayBaseUrl`，
**不重启任何东西**，几秒内自动切换上游：

```
t+3s  upstream: http://127.0.0.1:15721/claude-desktop-recheck
```

实测切换耗时 3 秒内。上游地址错了会干净地返回 404 而不是崩溃。
所以你在 CC Switch 界面里换供应商，Claude Science 侧零操作。

---

## 配置

桥接读四个环境变量，都有默认值：

| 变量 | 默认 | 说明 |
|---|---|---|
| `CCS_BRIDGE_PORT` | `15722` | 监听端口 |
| `CCS_CONFIG_DIR` | `%LOCALAPPDATA%\Claude-3p\configLibrary` | CC Switch 配置目录 |
| `CCS_DB` | `%USERPROFILE%\.cc-switch\cc-switch.db` | CC Switch 自身的 SQLite 库（sealed key 回表用） |
| `CS_HOME` | `%USERPROFILE%\.claude-science` | Claude Science 数据目录 |

### 关于凭据

**Key 会持久化，但不是明文、也不只在内存里。** 说清楚免得误解：

| 位置 | 存什么 | 形态 |
|---|---|---|
| CC Switch `configLibrary/*.json` | 网关 Key（本项目不写，只读） | 明文，或 CC Switch 自己写的 `__sealed__:v1:` 密文 |
| `~/.cc-switch/cc-switch.db` | 同一把 Key（本项目只读） | 明文（CC Switch 自己的表） |
| `~/.claude-science/.oauth-tokens/<id>.enc` | **同一把 Key**，作为 `access_token` | **Fernet 加密**（AES-128-CBC + HMAC-SHA256，密钥在 `~/.claude-science/encryption.key`） |

也就是说：桥接为了让 Claude Science 的 UI 认为"已登录"，**必须**把 Key 写进那个 `.enc`
文件——这是 Claude Science 自己的登录凭据格式，不写就登不进去。它落盘，只是不明文；
能读 `encryption.key` 的人就能解开，所以别把 `.claude-science` 目录当安全区。

除此之外不会有任何 Key 出现在：日志、命令行参数、环境变量文件、git 仓库、临时文件。

**sealed key 回表**：CC Switch 新版本会把 `inferenceGatewayApiKey` 落盘成
`__sealed__:v1:<base64>` 密文（给自家 UI 用的显示态，不是标准 DPAPI，直接
`CryptUnprotectData` 会报 `data is invalid`）。这种值当 Bearer 发出去上游必 401。
桥接检测到该前缀时，会自动从 `cc-switch.db` 的 `settings.claude_desktop_gateway_token`
读取同一把明文 token 顶替（结果缓存 30s，避免在 5s 配置刷新路径上反复开库）。
`--check` 会打印 `(source: config|db)` 标明当前 Key 的来源。

### Token 文件的备份与恢复

Claude Science 的 `UA()` 要求 `.oauth-tokens` 里**恰好一个** `.enc`。所以桥接同步时，
其他 `.enc` 必须"让位"——但**绝不直接删**，因为它们可能是你原生 Anthropic 官方登录的
凭据。桥接会：

1. 把非桥接的 `.enc` 复制到 `~/.claude-science/.oauth-tokens.bak/<ISO时间戳>__<原名>`
2. 往同目录 `manifest.json` 追加一条记录（原名、备份名、时间、原因、字节数）
3. 备份成功后才删原文件；**备份失败则保留原文件**并打 WARN（宁可 `UA()` 报错，
   也不能悄悄丢凭据）

内容没变的重复备份会被复用，不会每次重启桥接都堆一份；`manifest.json` 走
临时文件 + rename 的原子写，中途崩溃也不会把它写成截断的 JSON。万一真的损坏，
会被改名成 `manifest.json.corrupt-<时间>` 留档，**不会静默覆盖**。

想还原：

```powershell
node ccswitch-bridge.mjs --restore-tokens
```

会把每一个备份记录搬回 `.oauth-tokens`。若目标位置已有同名文件（不覆盖），
另存为 `<原名>.restored`，第二次是 `.restored-2`，依次递增，两份都留着让你自己决定。
注意：搬回来之后 `.oauth-tokens` 里会有多个 `.enc`，`UA()` 可能不再选中桥接那个——
这是预期行为。manifest 里若有越界路径（`../` 之类），该条会被跳过并提示，
不会把文件写到 `.claude-science` 之外。

`probe-sse-fix-proxy.mjs` 是个更小的诊断脚本（只做 SSE 修补，不读配置），
它需要手工给 Key，走环境变量：

```powershell
$env:CCS_API_KEY = "your-gateway-key"
node probe-sse-fix-proxy.mjs
```

---

## 目录

```
ccswitch-bridge.mjs       主桥接守护（编排 + 转发；自身不再重复实现修补逻辑）
launch-claude-science.ps1 全链路启动器（桥接 → daemon → GUI）
start-bridge.ps1          桥接后台启动（供计划任务调用）
probe-sse-fix-proxy.mjs   最小诊断代理（只验证 SSE 修补是否够用）
lib/                      共享纯逻辑：SSE / 模型列表 / Fernet / token 与 sealed key
  sse-patch.mjs           SSE 事件修补 + 增量 UTF-8 解码 + CRLF/CR 分隔符
  models-patch.mjs        /v1/models 的 display_name 补齐
  fernet.mjs              Fernet 加解密（含 HMAC 校验）
  token-store.mjs         .enc 同步/备份/恢复、sealed key 回表、status()
test/                     零依赖单元测试（Node 内置 node:test）
project-context/research/ 逆向分析记录（见下）
```

共享 `lib/` 是刻意的：主桥接、`probe-sse-fix-proxy.mjs` 和测试 import **同一份**实现，
不会出现"主桥接修好 CRLF / UTF-8，诊断脚本却还用旧 `split` 和逐块 `toString`"的漂移。

`project-context/research/` 里是两份踩坑记录，包含我逆向 `claude-science.exe` 得到的
具体证据：SSE 事件结构、模型过滤函数的实际代码、Fernet token 文件格式、
登录链路的四步调用顺序。想自己改或排查，从这两份看起比读代码快。

---

## 开发与测试

零 npm 依赖，直接用 Node 内置 test runner。仓库自带 GitHub Actions（`.github/workflows/test.yml`），
push 到 `main` 或提 PR 时在 Node 22 上跑同一套测试；本地运行：

```bash
node --test test/*.test.mjs
```

当前 45 个用例，覆盖四类回归：

| 测试文件 | 固化的回归点 |
|---|---|
| `test/sse-patch.test.mjs` | LF / CRLF / CR 三种分隔符即时推进、逐字节喂入的 UTF-8 多字节字符不产生 `U+FFFD`、末尾无终止符的 flush |
| `test/token-store.test.mjs` | 原生 `.enc` 让位走备份而非删除、去重、manifest 原子写与损坏留档、越界路径跳过、恢复冲突另存 `.restored` |
| `test/check-only.test.mjs` | 真实子进程跑 `--check`，逐字符断言不泄露 API Key / `access_token` 的任何前缀 |
| `test/models-patch.test.mjs` | `/v1/models` 补齐 `display_name` 后不再命中 Claude Science 的 slug 过滤正则 |
| `test/fernet.test.mjs` | 加解密往返、随机 IV、HMAC 篡改检测、错 key 拒绝 |

---

## 已知限制

- **`thinking` 无法关闭**：网关无视 `thinking: {type: "disabled"}`，仍下发 thinking 块。
  不阻塞使用，但白烧 token。
- **仅测过 0.1.75**：内部符号（`Eh`/`hRo`/`lV`、`message_start` 处理）都是版本特定的。
  升级 Claude Science 后这两个修补可能失效，需要重新核对。
- **`claude.ai` 相关接口 401/403**：资料页与组织信息走 claude.ai 而非网关，
  取不到是正常的。推理不受影响。
- **遥测 403**：`CliAnalyticsProvider` / `growthbook` 刷不出去，无害噪声。
- **沙箱卷权限**：Windows 上若 `sandbox_volstamp` 为 `elevation-needed`，
  Python/R 正常，但 `git`、`cmd` 脚本、PowerShell 切绝对路径受限。点一下界面提示即可授权。
- **`node:sqlite` 仍是实验特性**：Node 22.5–22.x 需要它读 `cc-switch.db`，未来版本
  可能改 API。升级 Node 后若 `--check` 报 `node:sqlite unavailable` 或
  `source: config` 变成报错，先跑 `node ccswitch-bridge.mjs --check` 复现，再看
  `node -v` 是否跨了大版本。只有 CC Switch 把 Key 写成 sealed 时才会走到这条路。

---

## 风险与免责

本项目通过**桥接本地网关**让 Claude Science 使用第三方推理后端，属于非官方用法：

- 违反 Anthropic 服务条款可能导致账号受限，请自行评估
- 修改本地软件行为（token 文件、启动流程）存在不可预期风险
- 不提供任何担保，出问题请自行排查

分析过程中我误删过 Claude Science 的 `requirements.lock`（hash 锁定的依赖清单），
导致 daemon 无法启动。恢复过程写在 `project-context/research/` 里 ——
**不要用 `*.lock` 这类通配符递归删文件**，同一扩展名下可能既有进程锁也有依赖清单。

## License

MIT