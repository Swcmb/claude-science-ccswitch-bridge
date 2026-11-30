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
//   node ccswitch-bridge.mjs            # 前台运行
//   node ccswitch-bridge.mjs --check    # 只检查配置与连通性，不启动监听
//
// 环境变量：
//   CCS_BRIDGE_PORT     监听端口，默认 15722
//   CCS_CONFIG_DIR      CC Switch 配置目录，默认 %LOCALAPPDATA%\Claude-3p\configLibrary
//   CS_HOME             Claude Science 数据目录，默认 %USERPROFILE%\.claude-science

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createRequire } from "node:module";

const PORT = Number(process.env.CCS_BRIDGE_PORT || 15722);
const HOME = os.homedir();
const CS_HOME = process.env.CS_HOME || path.join(HOME, ".claude-science");
const CONFIG_DIR =
  process.env.CCS_CONFIG_DIR ||
  path.join(process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local"), "Claude-3p", "configLibrary");

// CC Switch 自己的 SQLite 库。当 configLibrary 里的 key 被写成 "__sealed__:v1:" 密文时，
// 这里存着明文的 claude_desktop_gateway_token，是同一把 key 的可读来源。
const CCS_DB =
  process.env.CCS_DB || path.join(HOME, ".cc-switch", "cc-switch.db");

const TOKEN_DIR = path.join(CS_HOME, ".oauth-tokens");
const KEY_FILE = path.join(CS_HOME, "encryption.key");
const ACCOUNT_ID = "ccswitch0000000000000000000000000000";

const loggingEnabled = !process.argv.includes("--quiet");
function log(msg) {
  if (loggingEnabled) console.log(`[${new Date().toISOString()}] ${msg}`);
}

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
    const fromDb = readGatewayTokenFromDb();
    if (!fromDb) {
      // 区分两种失败：运行时缺 sqlite / Node 太老 vs 库里真没有这条记录。
      const why = lastDbTokenError || "settings.claude_desktop_gateway_token not found in cc-switch.db";
      throw new Error(
        `inferenceGatewayApiKey is sealed (__sealed__:v1:) and cleartext key could not be recovered: ${why}`
      );
    }
    apiKey = fromDb;
    keySource = "db";
  }

  return { baseUrl: baseUrl.replace(/\/+$/, ""), apiKey, appliedId, keySource };
}

function isSealedKey(v) {
  return typeof v === "string" && v.startsWith("__sealed__:");
}

// 从 cc-switch.db 的 settings 表读明文 gateway token。
// 用 Node 内置的 node:sqlite（Node ≥ 22.5，无需外部依赖）以只读方式打开，
// 不复制、不写库、不锁库。结果缓存：getConfig() 每 5s 刷新一次，每次都开库没必要。
// 注意：node:sqlite 目前标记为实验特性，首次 require 会发 ExperimentalWarning；
// 这里临时压掉这一条（只压 SQLite 实验警告，其他警告照常），保持日志干净。
let cachedDbToken = null;
let cachedDbTokenAt = 0;
const DB_TOKEN_TTL_MS = 30_000;
let sqliteModule = null;
let sqliteLoadError = null;
// 记录最近一次读库失败的原因，供上层拼出准确的报错文案
let lastDbTokenError = null;

function loadSqlite() {
  if (sqliteModule) return sqliteModule;
  if (sqliteLoadError) return null;
  try {
    // 动态 require，仅在此路径上加载，避免主流程为它付启动成本
    const req = createRequire(import.meta.url);
    const orig = process.emitWarning;
    process.emitWarning = (w, ...rest) => {
      const msg = typeof w === "string" ? w : (w && w.message) || "";
      if (/SQLite is an experimental feature/i.test(msg)) return;
      return orig.call(process, w, ...rest);
    };
    try {
      sqliteModule = req("node:sqlite");
    } finally {
      process.emitWarning = orig;
    }
    return sqliteModule;
  } catch (e) {
    sqliteLoadError = e;
    return null;
  }
}

function readGatewayTokenFromDb() {
  const now = Date.now();
  if (cachedDbToken && now - cachedDbTokenAt < DB_TOKEN_TTL_MS) return cachedDbToken;
  // 每次真正查询前清空上一次的失败原因。否则上一轮的报错会残留，
  // 让"库里没有这条 record"被误报成"sqlite 不可用"。
  lastDbTokenError = null;
  if (!fs.existsSync(CCS_DB)) {
    lastDbTokenError = `cc-switch.db not found at ${CCS_DB}`;
    return null;
  }

  const sqlite = loadSqlite();
  if (!sqlite) {
    lastDbTokenError =
      `node:sqlite unavailable (${sqliteLoadError ? sqliteLoadError.message : "unknown"}). ` +
      `Requires Node >= 22.5 (run \`node -v\` to check).`;
    log(`read token from db failed: ${lastDbTokenError}`);
    return null;
  }

  let db;
  try {
    db = new sqlite.DatabaseSync(CCS_DB, { readOnly: true });
    const row = db.prepare("select value from settings where key = ?").get("claude_desktop_gateway_token");
    const v = row && row.value ? String(row.value).trim() : "";
    if (v) {
      cachedDbToken = v;
      cachedDbTokenAt = now;
      lastDbTokenError = null;
    }
    return v || null;
  } catch (e) {
    lastDbTokenError = e.message;
    log(`read token from db error: ${e.message}`);
    return null;
  } finally {
    try {
      if (db) db.close();
    } catch {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------- Fernet

function base64UrlEncode(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
}

function base64UrlDecode(str) {
  const norm = str.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(norm, "base64");
}

function readOauthKey() {
  if (!fs.existsSync(KEY_FILE)) {
    throw new Error(`encryption.key missing at ${KEY_FILE} — start Claude Science once first`);
  }
  const text = fs.readFileSync(KEY_FILE, "utf8");
  const m = text.match(/^OAUTH_ENCRYPTION_KEY=(.+)$/m);
  if (!m) throw new Error("OAUTH_ENCRYPTION_KEY not found in encryption.key");
  return base64UrlDecode(m[1].trim());
}

// Fernet: 0x80 | ts(8) | IV(16) | AES-128-CBC(PKCS7) | HMAC-SHA256(32)
// key 32 字节：前 16 = HMAC 签名密钥，后 16 = AES 加密密钥
function fernetEncrypt(plaintext, key) {
  const signKey = key.subarray(0, 16);
  const encKey = key.subarray(16, 32);
  const iv = crypto.randomBytes(16);
  const ts = Math.floor(Date.now() / 1000);
  const tsBuf = Buffer.alloc(8);
  tsBuf.writeUInt32BE(Math.floor(ts / 0x100000000), 0);
  tsBuf.writeUInt32BE(ts >>> 0, 4);

  const cipher = crypto.createCipheriv("aes-128-cbc", encKey, iv);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()]);

  const body = Buffer.concat([Buffer.from([0x80]), tsBuf, iv, ciphertext]);
  const hmac = crypto.createHmac("sha256", signKey).update(body).digest();
  return base64UrlEncode(Buffer.concat([body, hmac]));
}

function fernetDecrypt(token, key) {
  const raw = base64UrlDecode(token);
  const body = raw.subarray(0, raw.length - 32);
  const sig = raw.subarray(raw.length - 32);
  const signKey = key.subarray(0, 16);
  const expected = crypto.createHmac("sha256", signKey).update(body).digest();
  if (!crypto.timingSafeEqual(sig, expected)) throw new Error("Fernet HMAC mismatch");
  if (body[0] !== 0x80) throw new Error("bad Fernet version byte");
  const iv = body.subarray(9, 25);
  const ciphertext = body.subarray(25);
  const decipher = crypto.createDecipheriv("aes-128-cbc", key.subarray(16, 32), iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

// ---------------------------------------------------------------- token 文件维护

function tokenFilePath() {
  return path.join(TOKEN_DIR, `${ACCOUNT_ID}.enc`);
}

function syncTokenFile(apiKey) {
  const key = readOauthKey();
  const payload = JSON.stringify({
    access_token: apiKey,
    refresh_token: null,
    token_expires_at: "2099-01-01T00:00:00.000Z",
    account_uuid: ACCOUNT_ID,
    email: "",
    provider: "gateway",
    scopes: ["user:inference"],
  });

  fs.mkdirSync(TOKEN_DIR, { recursive: true });

  // UA() 要求"恰好一个" .enc，所以别的 .enc 必须让位 —— 但绝不删除。
  // 它们可能是用户原生的 Anthropic 官方登录凭据；一律备份到 .oauth-tokens.bak，
  // 可用 `--restore-tokens` 原样恢复。备份失败时保留原文件（宁可 UA() 报错，
  // 也不能悄悄丢用户凭据）。
  for (const f of fs.readdirSync(TOKEN_DIR)) {
    if (f.endsWith(".enc") && f !== `${ACCOUNT_ID}.enc`) {
      // 两步分开 try：备份成功后若删除失败，原文件还留着，但绝不能因此
      // 报"备份失败"——那会让用户以为凭据没救回来。
      let bak;
      try {
        bak = backupTokenFile(f, "displaced-by-bridge");
      } catch (e) {
        log(`WARN: could not back up ${f} (${e.message}); leaving it in place — UA() may see multiple tokens`);
        continue;
      }
      try {
        fs.unlinkSync(path.join(TOKEN_DIR, f));
        log(`backed up & moved aside token file: ${f} → .oauth-tokens.bak/${bak}`);
      } catch (e) {
        // 备份已在，原文件还在（相当于两份），不影响凭据安全
        log(`WARN: backed up ${f} to .oauth-tokens.bak/${bak} but could not remove original (${e.message})`);
      }
    }
  }

  const target = tokenFilePath();

  // Fernet 每次随机 IV，密文必然不同；要比较就比解密后的明文
  if (fs.existsSync(target)) {
    try {
      const existing = fernetDecrypt(fs.readFileSync(target, "utf8"), key);
      if (existing === payload) {
        log("token file already current");
        return false;
      }
    } catch {
      // 解不开就重写
    }
  }

  const encrypted = fernetEncrypt(payload, key);
  fs.writeFileSync(target, encrypted, "utf8");
  // 自校验：解回来的必须与 payload 一致
  const roundTrip = fernetDecrypt(encrypted, key);
  if (roundTrip !== payload) throw new Error("Fernet round-trip verification failed");
  log(`token file updated: ${target}`);
  return true;
}

// ---------------------------------------------------------------- token 备份 / 恢复
//
// 为什么需要：桥接为了让 Claude Science 的 UA() 认为"恰好已登录"，过去会删掉
// .oauth-tokens 里除自己之外的所有 .enc。Claude Science 原生的 Anthropic 官方登录
// 也存成 .enc —— 那样会把用户的官方凭据直接删掉，不可逆。
// 现在的策略：只"让位"，不删除。把别的 .enc 复制到 .oauth-tokens.bak（文件名前缀
// ISO 时间戳，扁平存放），并写一份 manifest 记录来源与时间。
// 用户随时可用 --restore-tokens 原样搬回。

const TOKEN_BAK_DIR = path.join(CS_HOME, ".oauth-tokens.bak");
const TOKEN_BAK_MANIFEST = path.join(TOKEN_BAK_DIR, "manifest.json");

// 判断 child 是否落在 dir 之内（用于校验 manifest 里的文件名没越界）
function isInside(dir, child) {
  const rel = path.relative(path.resolve(dir), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function readManifest() {
  let raw;
  try {
    raw = fs.readFileSync(TOKEN_BAK_MANIFEST, "utf8");
  } catch {
    return []; // 文件不存在 = 还没备份过，正常情况
  }
  try {
    const m = JSON.parse(raw);
    if (!Array.isArray(m)) throw new Error("manifest root is not an array");
    // 过滤掉缺字段/字段类型不对的条目，避免后续 path.join 拿到 undefined 直接抛错
    return m.filter(
      (e) => e && typeof e.original_name === "string" && typeof e.backup_name === "string"
    );
  } catch (e) {
    // manifest 损坏：先改名留档，再当空处理。绝不能静默覆盖 ——
    // 一旦覆盖，备份文件还在但索引没了，用户无从知道该恢复什么。
    const bad = `${TOKEN_BAK_MANIFEST}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    try {
      fs.renameSync(TOKEN_BAK_MANIFEST, bad);
      log(`WARN: token manifest unreadable (${e.message}); kept as ${path.basename(bad)}`);
    } catch {
      log(`WARN: token manifest unreadable (${e.message}) and could not be moved aside`);
    }
    return [];
  }
}

function writeManifest(list) {
  fs.mkdirSync(TOKEN_BAK_DIR, { recursive: true });
  // 原子写：先写同目录临时文件再 rename。直接覆写时若中途崩溃/断电，
  // manifest 会变成截断的 JSON，下次被判为损坏，备份索引就丢了。
  const tmp = `${TOKEN_BAK_MANIFEST}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), "utf8");
    fs.renameSync(tmp, TOKEN_BAK_MANIFEST);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 临时文件可能根本没建出来，忽略 */
    }
    throw e;
  }
}

// 把一个"不属于桥接"的 .enc 备份到备份目录。返回备份后的文件名。
// 内容未变的重复备份会被复用（返回已有备份名），避免每次重启桥接都把同一份文件再存一遍。
// 失败抛错，由调用方决定是否忽略。
function backupTokenFile(fileName, reason) {
  fs.mkdirSync(TOKEN_BAK_DIR, { recursive: true });
  const src = path.join(TOKEN_DIR, fileName);
  const stat = fs.statSync(src);
  const content = fs.readFileSync(src);

  // 去重：已有同名 + 同内容的备份就直接复用
  const manifest = readManifest();
  for (const e of manifest) {
    if (e.original_name !== fileName || e.size !== stat.size) continue;
    const cand = path.join(TOKEN_BAK_DIR, e.backup_name);
    if (!isInside(TOKEN_BAK_DIR, cand) || !fs.existsSync(cand)) continue;
    try {
      if (fs.readFileSync(cand).equals(content)) return e.backup_name;
    } catch {
      /* 读不动就当没匹配上，照常新建备份 */
    }
  }

  // 目标名加时间戳前缀避免多次备份互相覆盖；附原文件名便于识别
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const destName = `${stamp}__${fileName}`;
  const dest = path.join(TOKEN_BAK_DIR, destName);
  fs.writeFileSync(dest, content);
  try {
    fs.chmodSync(dest, stat.mode);
  } catch {
    /* Windows 上 chmod 基本无意义，忽略 */
  }
  manifest.push({
    original_name: fileName,
    backup_name: destName,
    backed_up_at: new Date().toISOString(),
    reason,
    size: stat.size,
  });
  writeManifest(manifest);
  return destName;
}

function restoreTokens() {
  const manifest = readManifest();
  if (manifest.length === 0) {
    const exists = fs.existsSync(TOKEN_BAK_MANIFEST);
    console.log(
      exists
        ? `nothing to restore (${TOKEN_BAK_MANIFEST} exists but has no valid entries)`
        : `no backed-up tokens found (${TOKEN_BAK_MANIFEST} does not exist)`
    );
    // 备份目录里可能还有备份文件（比如 manifest 损坏被留档后），提示用户别删
    const stray = fs.existsSync(TOKEN_BAK_DIR)
      ? fs.readdirSync(TOKEN_BAK_DIR).filter((f) => f.endsWith(".enc") || f.endsWith(".bak"))
      : [];
    if (stray.length) console.log(`  note: ${stray.length} file(s) still in ${TOKEN_BAK_DIR} — see .corrupt-* manifests for their originals`);
    return 0;
  }
  fs.mkdirSync(TOKEN_DIR, { recursive: true });
  let restored = 0;
  let skipped = 0;
  for (const entry of manifest) {
    const src = path.join(TOKEN_BAK_DIR, entry.backup_name);
    const dest = path.join(TOKEN_DIR, entry.original_name);
    // 防御：manifest 是人可编辑的（也可能被别的程序改），路径必须落在预期目录内。
    // 否则 "../foo" 之类会把文件写到 .claude-science 之外。
    if (!isInside(TOKEN_DIR, dest) || !isInside(TOKEN_BAK_DIR, src)) {
      console.log(`  ! suspicious path in manifest, skip: ${entry.original_name} / ${entry.backup_name}`);
      continue;
    }
    if (!fs.existsSync(src)) {
      console.log(`  ! missing backup file, skip: ${entry.backup_name}`);
      continue;
    }
    // 目标位置已有同名文件：不覆盖，另起名以免破坏当前可用凭据。
    // 编号递增而非固定 .restored，否则多次恢复会叠成 xx.restored.restored。
    let target = dest;
    if (fs.existsSync(dest)) {
      let n = 1;
      do {
        target = `${dest}.restored${n > 1 ? `-${n}` : ""}`;
        n++;
      } while (fs.existsSync(target) && n < 100);
      if (fs.existsSync(target)) {
        console.log(`  ! too many restored copies for ${entry.original_name}, skip`);
        continue;
      }
      skipped++;
    }
    fs.copyFileSync(src, target);
    try {
      fs.chmodSync(target, fs.statSync(src).mode);
    } catch {
      /* ignore */
    }
    console.log(`  ✓ ${entry.original_name} → ${path.basename(target)}`);
    restored++;
  }
  console.log(`restore done: ${restored} restored` + (skipped ? `, ${skipped} written as *.restored (original occupied)` : ""));
  return restored;
}

// ---------------------------------------------------------------- SSE 修补

function patchEvent(obj) {
  if (!obj || obj.type !== "message_start" || !obj.message) return obj;
  const m = obj.message;
  if (!Array.isArray(m.content)) m.content = [];
  if (m.stop_reason === undefined) m.stop_reason = null;
  if (m.stop_sequence === undefined) m.stop_sequence = null;
  return obj;
}

function patchSSELine(line) {
  if (!line.startsWith("data:")) return line;
  const raw = line.slice(5).trim();
  if (!raw || raw === "[DONE]") return line;
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    return line;
  }
  if (!obj || obj.type !== "message_start") return line;
  return "data: " + JSON.stringify(patchEvent(obj));
}

// SSE 的事件/行分隔符。规范允许 LF、CRLF、CR 三种换行。
// 为什么不能写死 "\n\n"：CRLF 的分隔符是 "\r\n\r\n"，其中并不包含 "\n\n" 子串
// （两个 \n 之间夹着 \r），用 split("\n\n") 会整段识别不到、一路缓存到 end 才吐出，
// 长文本 / 长时间科研任务的实时流式显示就会失效。
const SSE_EVENT_BREAK = /\r\n\r\n|\n\n|\r\r/;
const SSE_LINE_BREAK = /\r\n|\n|\r/;

// 修补一个完整事件块，返回 { text, changed }。
// 输出统一用 LF 拼行（下游再补 "\n\n"），changed 只反映 data 行是否真的被改过，
// 避免「仅换行符归一化」被误计成一次修补。
function patchSSEBlock(block) {
  let changed = false;
  const lines = block.split(SSE_LINE_BREAK).map((line) => {
    const next = patchSSELine(line);
    if (next !== line) changed = true;
    return next;
  });
  return { text: lines.join("\n"), changed };
}

// ---------------------------------------------------------------- /v1/models 修补
//
// 为什么需要：Claude Science 的 Yan() 里有两道过滤
//   1) b.filter((L) => !lV(L))         —— lV = Eh(id) || hRo(name)
//   2) Van(b.filter(...))              —— 按 family 归并，要求 OB(id) 命中 claude-(opus|sonnet|haiku)-N
// hRo(name) 正则是 /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/ —— 专门用来剔除内部 slug 名。
// 真实 Anthropic API 会下发 display_name:"Claude Sonnet 4.5"（含大写与空格）所以不命中；
// CC Switch 网关只给 id 不给 display_name，代码回退 name=id="claude-sonnet-5"，正好命中该 slug 正则，
// 于是 4 个模型全被当成内部模型丢掉，UI 模型选择器显示 "No models"。
// 修法：给每条 model 补一个 Title Case 的 display_name，让 hRo 不命中。

function humanizeModelId(id) {
  // claude-haiku-5-5 → Claude Haiku 5.5 ； claude-sonnet-5 → Claude Sonnet 5
  const parts = String(id).split("-").filter(Boolean);
  const words = [];
  for (const p of parts) {
    if (/^\d+$/.test(p)) {
      // 连续的数字段合并成 x.y（5,5 → 5.5）
      if (words.length && /^[\d.]+$/.test(words[words.length - 1])) {
        words[words.length - 1] = `${words[words.length - 1]}.${p}`;
      } else {
        words.push(p);
      }
    } else {
      words.push(p.charAt(0).toUpperCase() + p.slice(1));
    }
  }
  return words.join(" ");
}

function patchModelsJson(rawText) {
  let obj;
  try {
    obj = JSON.parse(rawText);
  } catch {
    return null;
  }
  // 兼容两种返回形状：Anthropic 风格 {data:[...]} 与 OpenAI 风格 {models:[...]}
  let list = null;
  if (Array.isArray(obj?.data)) list = obj.data;
  else if (Array.isArray(obj?.models)) list = obj.models;
  if (!list) return null;
  let changed = 0;
  for (const m of list) {
    if (!m || typeof m !== "object" || !m.id) continue;
    // 已有合法的 display_name（含大写/空格）就保留
    if (typeof m.display_name === "string" && m.display_name && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/.test(m.display_name)) {
      continue;
    }
    m.display_name = humanizeModelId(m.id);
    changed++;
  }
  if (!changed) return null;
  return JSON.stringify(obj);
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
      syncTokenFile(cfg.apiKey);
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
    let tokenFiles = [];
    let tokenOk = false;
    try {
      tokenFiles = fs.readdirSync(TOKEN_DIR).filter((f) => f.endsWith(".enc"));
      tokenOk = tokenFiles.length === 1;
    } catch {}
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
            const headers = { ...upRes.headers };
            delete headers["content-length"];
            headers["content-length"] = Buffer.byteLength(body);
            res.writeHead(upRes.statusCode || 200, headers);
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
      // StringDecoder 会把不完整的多字节序列留到下一次 write 再拼。
      const decoder = new StringDecoder("utf8");
      let buf = "";
      let patched = 0;

      const drainEvents = (flush) => {
        // 反复在「最早的」分隔符处切一刀，三种换行混用也能正确推进。
        for (;;) {
          const m = SSE_EVENT_BREAK.exec(buf);
          if (!m) break;
          const block = buf.slice(0, m.index);
          buf = buf.slice(m.index + m[0].length);
          if (block === "") continue; // 连续分隔符：空事件，跳过
          const { text, changed } = patchSSEBlock(block);
          if (changed) patched++;
          res.write(text + "\n\n");
        }
        // 流结束时把没有以分隔符收尾的残留也吐出去
        if (flush && buf !== "") {
          const { text, changed } = patchSSEBlock(buf);
          if (changed) patched++;
          res.write(text + "\n\n");
          buf = "";
        }
      };

      upRes.on("data", (chunk) => {
        buf += decoder.write(chunk);
        drainEvents(false);
      });
      upRes.on("end", () => {
        buf += decoder.end();
        drainEvents(true);
        res.end();
        if (isChat) log(`← ${upRes.statusCode} patched_events=${patched}`);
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
        } catch { /* 首个 chunk 不完整时忽略 */ }
      });
    }
    req.pipe(upstream);
  } else {
    upstream.end();
  }
});

// ---------------------------------------------------------------- 启动

function checkOnly() {
  const cfg = readGatewayConfig();
  console.log(`config dir : ${CONFIG_DIR}`);
  console.log(`applied id : ${cfg.appliedId}`);
  console.log(`upstream   : ${cfg.baseUrl}`);
  console.log(`api key    : ${cfg.apiKey.slice(0, 12)}… (source: ${cfg.keySource})`);
  console.log(`token dir  : ${TOKEN_DIR}`);
  const files = fs.existsSync(TOKEN_DIR) ? fs.readdirSync(TOKEN_DIR).filter((f) => f.endsWith(".enc")) : [];
  console.log(`token files: ${files.length ? files.join(", ") : "(none)"}`);
  if (!fs.existsSync(KEY_FILE)) {
    console.log(`encryption : MISSING (${KEY_FILE})`);
    process.exit(1);
  }
  const key = readOauthKey();
  console.log(`encryption : ok (${key.length} bytes)`);
  if (files.includes(`${ACCOUNT_ID}.enc`)) {
    try {
      const data = JSON.parse(fernetDecrypt(fs.readFileSync(tokenFilePath(), "utf8"), key));
      console.log(`token check: ok, access_token=${String(data.access_token).slice(0, 12)}…, provider=${data.provider}`);
    } catch (e) {
      console.log(`token check: FAILED — ${e.message}`);
      process.exit(1);
    }
  }
}

if (process.argv.includes("--check")) {
  checkOnly();
} else if (process.argv.includes("--restore-tokens")) {
  // 把桥接曾经"让位"备份的原生 .enc 搬回 .oauth-tokens。
  // 注意：搬回后 .oauth-tokens 里会有多个 .enc，UA() 可能不再自动选中桥接的那一个，
  // 之后运行桥接时它又会把非自己的文件重新备份走 —— 这是预期行为，不会丢数据。
  restoreTokens();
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
      syncTokenFile(readGatewayConfig().apiKey);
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