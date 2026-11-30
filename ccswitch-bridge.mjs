#!/usr/bin/env node
// Claude Science × CC Switch 桥接守护
//
// 职责：
//   1. 从 CC Switch 的 configLibrary 读出当前生效的网关配置（上游地址 + API Key）
//   2. 维护 ~/.claude-science/.oauth-tokens/<id>.enc（Fernet），让 UI 认为已登录
//   3. 监听本地端口，把请求转发到 CC Switch 网关，并修补 message_start 缺失字段
//
// 修补原因：CC Switch 网关的 message_start.message 缺 content/stop_reason/stop_sequence，
// Claude Science 的流累积器执行 n.content.push(...) 时抛 TypeError。
// 详见 project-context/research/claude-science-ccswitch-e2e-2026-11-30.md
//
// 用法：
//   node ccswitch-bridge.mjs                  # 前台运行
//   node ccswitch-bridge.mjs --check          # 只检查配置与连通性，不启动监听
//   node ccswitch-bridge.mjs --restore-tokens # 把让位备份的原生 .enc 搬回 .oauth-tokens
//
// 环境变量：
//   CCS_BRIDGE_PORT     监听端口，默认 15722
//   CCS_CONFIG_DIR      CC Switch 配置目录，默认 %LOCALAPPDATA%\Claude-3p\configLibrary
//   CCS_DB              CC Switch 自身 SQLite 库，默认 %USERPROFILE%\.cc-switch\cc-switch.db
//   CS_HOME             Claude Science 数据目录，默认 %USERPROFILE%\.claude-science
//
// 纯逻辑（SSE 修补 / 模型列表修补 / Fernet / token 维护）已抽到 lib/，与
// probe-sse-fix-proxy.mjs 及 test/ 共用同一份实现，避免"改了主桥接忘了诊断脚本"。

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createSSEStreamPatcher } from "./lib/sse-patch.mjs";
import { patchModelsJson } from "./lib/models-patch.mjs";
import { createTokenStore, isSealedKey } from "./lib/token-store.mjs";

const PORT = Number(process.env.CCS_BRIDGE_PORT || 15722);
const HOME = os.homedir();
const CS_HOME = process.env.CS_HOME || path.join(HOME, ".claude-science");
const CONFIG_DIR =
  process.env.CCS_CONFIG_DIR ||
  path.join(process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local"), "Claude-3p", "configLibrary");

// CC Switch 自己的 SQLite 库。当 configLibrary 里的 key 被写成 "__sealed__:v1:" 密文时，
// 这里存着明文的 claude_desktop_gateway_token，是同一把 key 的可读来源。
const CCS_DB = process.env.CCS_DB || path.join(HOME, ".cc-switch", "cc-switch.db");

const loggingEnabled = !process.argv.includes("--quiet");
function log(msg) {
  if (loggingEnabled) console.log(`[${new Date().toISOString()}] ${msg}`);
}

const tokenStore = createTokenStore({ csHome: CS_HOME, dbPath: CCS_DB, log });

// ---------------------------------------------------------------- CC Switch 配置

function readGatewayConfig() {
  const metaPath = path.join(CONFIG_DIR, "_meta.json");
  if (!fs.existsSync(metaPath)) {
    throw new Error(`CC Switch config library not found: ${metaPath}`);
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const appliedId = meta.appliedId;
  if (!appliedId) throw new Error("CC Switch _meta.json has no appliedId");

  const entryPath = path.join(CONFIG_DIR, `${appliedId}.json`);
  if (!fs.existsSync(entryPath)) {
    throw new Error(`Applied entry missing: ${entryPath}`);
  }
  const entry = JSON.parse(fs.readFileSync(entryPath, "utf8"));

  const baseUrl = entry.inferenceGatewayBaseUrl;
  let apiKey = entry.inferenceGatewayApiKey;
  if (!baseUrl || !apiKey) {
    throw new Error("Applied entry has no inferenceGatewayBaseUrl / inferenceGatewayApiKey (is CC Switch in gateway mode?)");
  }

  // CC Switch 新版本会把配置里的 key 落盘成 "__sealed__:v1:<base64 blob>"。
  // 那是它给自家 UI 用的显示态（不是标准 DPAPI，直接 Unprotect 会报 "data is invalid"），
  // 当 Bearer 发出去上游必 401。真正的明文 gateway token 存在 cc-switch.db 的
  // settings.claude_desktop_gateway_token。所以见 sealed 就直接回表取。
  let keySource = "config";
  if (isSealedKey(apiKey)) {
    const fromDb = tokenStore.readGatewayTokenFromDb();
    if (!fromDb) {
      // 区分两种失败：运行时缺 sqlite / Node 太老 vs 库里真没有这条记录。
      const why = tokenStore.lastDbTokenError || "settings.claude_desktop_gateway_token not found in cc-switch.db";
      throw new Error(
        `inferenceGatewayApiKey is sealed (__sealed__:v1:) and cleartext key could not be recovered: ${why}`
      );
    }
    apiKey = fromDb;
    keySource = "db";
  }

  return { baseUrl: baseUrl.replace(/\/+$/, ""), apiKey, appliedId, keySource };
}

// ---------------------------------------------------------------- HTTP 代理

let currentConfig = null;
let lastConfigCheck = 0;
const CONFIG_TTL_MS = 5000;

function getConfig({ force = false } = {}) {
  const now = Date.now();
  if (!force && currentConfig && now - lastConfigCheck < CONFIG_TTL_MS) return currentConfig;
  try {
    const cfg = readGatewayConfig();
    const changed = !currentConfig || currentConfig.baseUrl !== cfg.baseUrl || currentConfig.apiKey !== cfg.apiKey;
    currentConfig = cfg;
    lastConfigCheck = now;
    if (changed) {
      log(`gateway config: ${cfg.baseUrl}`);
      tokenStore.syncTokenFile(cfg.apiKey);
    }
    return cfg;
  } catch (e) {
    if (!currentConfig) throw e;
    log(`config re-read failed, using cached: ${e.message}`);
    return currentConfig;
  }
}

// 上游 URL 前缀可能带路径（如 /claude-desktop）
function buildUpstreamPath(cfg, incomingUrl) {
  const u = new URL(cfg.baseUrl);
  const prefix = u.pathname.replace(/\/+$/, "");
  const suffix = incomingUrl.startsWith("/") ? incomingUrl : `/${incomingUrl}`;
  return prefix + suffix;
}

const server = http.createServer((req, res) => {
  // 健康检查端点：不转发，直接回应
  if (req.url === "/_bridge/health") {
    let cfg = null;
    try {
      cfg = getConfig();
    } catch (e) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: e.message }));
      return;
    }
    const tokenFiles = tokenStore.listTokenFiles();
    const tokenOk = tokenFiles.length === 1;
    res.writeHead(tokenOk ? 200 : 503, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: tokenOk,
        upstream: cfg.baseUrl,
        tokenFiles,
        ssePatch: true,
        modelPatch: true,
        pid: process.pid,
        uptimeSec: Math.round(process.uptime()),
      })
    );
    return;
  }

  let cfg;
  try {
    cfg = getConfig();
  } catch (e) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `bridge: ${e.message}` }));
    return;
  }

  const upstreamUrl = new URL(cfg.baseUrl);
  const headers = { ...req.headers, host: upstreamUrl.host };
  if (!headers.authorization) headers.authorization = `Bearer ${cfg.apiKey}`;

  const isChat = req.url.includes("/v1/messages");
  // /v1/models 也要留痕：CC Switch 切后端后模型清单可能变，排查时第一眼要看这里
  if (isChat || req.url.includes("/v1/models")) log(`→ ${req.method} ${req.url}`);

  const upstream = http.request(
    {
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port || 80,
      path: buildUpstreamPath(cfg, req.url),
      method: req.method,
      headers,
    },
    (upRes) => {
      const ctype = upRes.headers["content-type"] || "";
      const isSSE = ctype.includes("event-stream") || ctype.includes("text/event-stream");

      if (!isSSE) {
        const isModels = req.url.includes("/v1/models");
        if (isModels && (upRes.statusCode || 0) === 200) {
          // 模型清单要补 display_name 再交出去，否则 UI 侧全被 hRo(slug) 过滤掉
          const chunks = [];
          upRes.on("data", (c) => chunks.push(c));
          upRes.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const patchedModels = patchModelsJson(text);
            const body = patchedModels ?? text;
            const outHeaders = { ...upRes.headers };
            delete outHeaders["content-length"];
            outHeaders["content-length"] = Buffer.byteLength(body);
            res.writeHead(upRes.statusCode || 200, outHeaders);
            res.end(body);
            log(`← ${upRes.statusCode} ${req.url.split("?")[0]} (json)${patchedModels ? " display_name patched" : ""}`);
          });
          upRes.on("error", (e) => {
            log(`upstream body error: ${e.message}`);
            res.end();
          });
          return;
        }
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
        if (isChat || isModels) {
          log(`← ${upRes.statusCode} ${req.url.split("?")[0]} (json)`);
        }
        return;
      }

      res.writeHead(upRes.statusCode || 200, {
        ...upRes.headers,
        "cache-control": "no-cache",
        "x-accel-buffering": "no",
      });

      // StringDecoder 做增量 UTF-8 解码：Http 的 chunk 边界可能正好切在一个汉字的
      // 3 字节编码中间，逐块 chunk.toString("utf8") 会产出 U+FFFD 替换字符，
      // 且不可逆——坏字节进了 buf，后续 JSON.parse 必失败、该事件直接丢失。
      // 具体解码与分隔符逻辑见 lib/sse-patch.mjs（与诊断脚本共用同一份）。
      const patcher = createSSEStreamPatcher({ write: (text) => res.write(text) });

      upRes.on("data", (chunk) => patcher.push(chunk));
      upRes.on("end", () => {
        patcher.end();
        res.end();
        if (isChat) log(`← ${upRes.statusCode} patched_events=${patcher.patched}`);
      });
      upRes.on("error", (e) => {
        log(`upstream stream error: ${e.message}`);
        res.end();
      });
    }
  );

  upstream.on("error", (e) => {
    log(`upstream connect error: ${e.message}`);
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: String(e.message) } }));
  });

  if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
    // 记下请求里的 model 字段：排查「UI 切模型到底有没有生效」这类问题时，这是唯一的一手证据。
    // 只旁听 data 事件，不消费流，后面的 pipe 照常转发。
    if (isChat) {
      let peeked = false;
      req.on("data", (chunk) => {
        if (peeked) return;
        peeked = true;
        try {
          const m = /"model"\s*:\s*"([^"]+)"/.exec(chunk.toString("utf8"));
          if (m) log(`   model=${m[1]}`);
        } catch {
          /* 首个 chunk 不完整时忽略 */
        }
      });
    }
    req.pipe(upstream);
  } else {
    upstream.end();
  }
});

// ---------------------------------------------------------------- 启动

// 只显示"来源 + 校验状态"，不打印任何 Key 字符。
// README 明确承诺「Key 不会出现在日志/命令行输出」，这里必须兑现：
// 一旦打印前缀，日志、终端回滚、CI 输出、用户截图都会带上半截密钥。
function maskKeySource(cfg) {
  return `(source: ${cfg.keySource}, length: ${String(cfg.apiKey).length}, format: chk-ok)`;
}

function checkOnly() {
  const cfg = readGatewayConfig();
  console.log(`config dir : ${CONFIG_DIR}`);
  console.log(`applied id : ${cfg.appliedId}`);
  console.log(`upstream   : ${cfg.baseUrl}`);
  console.log(`api key    : present ${maskKeySource(cfg)}`);
  console.log(`token dir  : ${tokenStore.tokenDir}`);

  const st = tokenStore.status();
  console.log(`token files: ${st.files.length ? st.files.join(", ") : "(none)"}`);
  if (!st.keyExists) {
    console.log(`encryption : MISSING (${st.keyFile})`);
    process.exit(1);
  }
  if (st.keyError) {
    console.log(`encryption : INVALID — ${st.keyError}`);
    process.exit(1);
  }
  console.log(`encryption : ok (${st.keyBytes} bytes)`);
  if (st.files.includes(`${tokenStore.accountId}.enc`)) {
    if (st.tokenError) {
      console.log(`token check: FAILED — ${st.tokenError}`);
      process.exit(1);
    }
    const data = st.decrypted;
    // 同样不打印 access_token 任何字符：只报"是否已就绪 + 长度 + provider"。
    const ok = typeof data?.access_token === "string" && data.access_token.length > 0;
    console.log(
      `token check: ${ok ? "ok" : "EMPTY"} (access_token set: ${ok ? "yes" : "no"}, ` +
        `length: ${String(data?.access_token ?? "").length}, provider: ${data?.provider ?? "-"})`
    );
    if (!ok) process.exit(1);
  }
}

if (process.argv.includes("--check")) {
  checkOnly();
} else if (process.argv.includes("--restore-tokens")) {
  // 把桥接曾经"让位"备份的原生 .enc 搬回 .oauth-tokens。
  // 注意：搬回后 .oauth-tokens 里会有多个 .enc，UA() 可能不再自动选中桥接的那一个，
  // 之后运行桥接时它又会把非自己的文件重新备份走 —— 这是预期行为，不会丢数据。
  tokenStore.restoreTokens();
} else {
  // 先抢端口，再动 token —— 保证只有唯一实例会写 .oauth-tokens
  server.on("error", (e) => {
    if (e.code === "EADDRINUSE") {
      log(`port ${PORT} already in use — another bridge instance owns it, exiting cleanly`);
      process.exit(0);
    }
    log(`fatal: ${e.message}`);
    process.exit(1);
  });

  server.listen(PORT, "127.0.0.1", () => {
    try {
      tokenStore.syncTokenFile(readGatewayConfig().apiKey);
    } catch (e) {
      log(`initial token sync failed: ${e.message}`);
    }
    const cfg = currentConfig || readGatewayConfig();
    log(`listening on http://127.0.0.1:${PORT} → ${cfg.baseUrl}`);
    log("SSE patch active for message_start (content/stop_reason/stop_sequence)");
  });
  process.on("SIGINT", () => {
    log("shutting down");
    server.close(() => process.exit(0));
  });
}
