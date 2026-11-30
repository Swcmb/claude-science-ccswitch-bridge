// Token 维护：读 sealed key、写/校验 Claude Science 的 .enc 登录凭据、
// 让位备份与恢复。全部逻辑收进一个工厂，方便测试注入临时目录与假 sqlite。
//
// 设计要点（都是踩过的坑，改动前先读注释）：
//   - cc-switch.db 用 Node 内置 node:sqlite 只读打开，不复制不写库；首次 require 会发
//     同步 ExperimentalWarning，这里精确压掉这一条，保持日志干净。
//   - 打开 66MB 的库是同步阻塞操作，getConfig() 每 5s 刷新一次不能每次都开库，结果缓存 30s。
//   - 别的 .enc 一律"让位"不删除（可能是用户原生 Anthropic 官方登录凭据），备份到
//     .oauth-tokens.bak + manifest.json，可用 restoreTokens() 原样搬回。
//   - manifest 原子写 + 越界路径校验 + 损坏留档，任何一步都不允许静默覆盖/丢凭据。

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fernetDecrypt, fernetEncrypt } from "./fernet.mjs";

export const ACCOUNT_ID = "ccswitch0000000000000000000000000000";

export function isSealedKey(v) {
  return typeof v === "string" && v.startsWith("__sealed__:");
}

// 判断 child 是否落在 dir 之内（用于校验 manifest 里的文件名没越界）
export function isInside(dir, child) {
  const rel = path.relative(path.resolve(dir), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

// 读 encryption.key 里的 OAUTH_ENCRYPTION_KEY（base64url 编码的 32 字节）
export function readOauthKey(keyFile) {
  if (!fs.existsSync(keyFile)) {
    throw new Error(`encryption.key missing at ${keyFile} — start Claude Science once first`);
  }
  const text = fs.readFileSync(keyFile, "utf8");
  const m = text.match(/^OAUTH_ENCRYPTION_KEY=(.+)$/m);
  if (!m) throw new Error("OAUTH_ENCRYPTION_KEY not found in encryption.key");
  const b64 = m[1].trim().replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(b64, "base64");
}

export function createTokenStore(options = {}) {
  const {
    csHome,
    dbPath,
    accountId = ACCOUNT_ID,
    log = () => {},
    dbTokenTtlMs = 30_000,
    // 注入点：测试可传 () => fakeSqliteModule 避免真的 require node:sqlite / 碰真实库。
    // 不传时默认 lazily createRequire("node:sqlite")。
    loadSqliteModule = null,
    // 注入点：测试可固定 IV / 时间戳等（此处不暴露，保留扩展位）
  } = options;

  if (!csHome) throw new TypeError("createTokenStore requires csHome");

  const tokenDir = path.join(csHome, ".oauth-tokens");
  const keyFile = path.join(csHome, "encryption.key");
  const bakDir = path.join(csHome, ".oauth-tokens.bak");
  const bakManifest = path.join(bakDir, "manifest.json");
  const env = accountId;

  let cachedDbToken = null;
  let cachedDbTokenAt = 0;
  let sqliteModule = null;
  let sqliteLoadError = null;
  // 记录最近一次读库失败的原因，供上层拼出准确的报错文案
  let lastDbTokenError = null;

  const tokenFilePath = () => path.join(tokenDir, `${env}.enc`);

  function loadSqlite() {
    if (loadSqliteModule) {
      if (sqliteModule) return sqliteModule;
      try {
        sqliteModule = loadSqliteModule();
        return sqliteModule;
      } catch (e) {
        sqliteLoadError = e;
        return null;
      }
    }
    if (sqliteModule) return sqliteModule;
    if (sqliteLoadError) return null;
    try {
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
    if (cachedDbToken && now - cachedDbTokenAt < dbTokenTtlMs) return cachedDbToken;
    // 每次真正查询前清空上一次的失败原因。否则上一轮的报错会残留，
    // 让"库里没有这条 record"被误报成"sqlite 不可用"。
    lastDbTokenError = null;
    if (!dbPath) {
      lastDbTokenError = "no dbPath configured";
      return null;
    }
    if (!fs.existsSync(dbPath)) {
      lastDbTokenError = `cc-switch.db not found at ${dbPath}`;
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
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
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

  // ------------------------------------------------------------ manifest

  function readManifest() {
    let raw;
    try {
      raw = fs.readFileSync(bakManifest, "utf8");
    } catch (readErr) {
      // 区分「文件不存在（还没备份过，正常）」与「文件存在但读不了（权限/EIO）」：
      // 后者若也按空处理，后续 writeManifest 会用空索引覆盖真实索引，
      // 备份文件还在却无从恢复 —— 必须抛错阻断写入。
      if (!fs.existsSync(bakManifest)) return [];
      throw new Error(`token manifest exists but could not be read: ${readErr.message}`);
    }
    let m;
    try {
      m = JSON.parse(raw);
      if (!Array.isArray(m)) throw new Error("manifest root is not an array");
    } catch (e) {
      // manifest 损坏：改名留档后当空处理。若连隔离都失败，必须抛错 ——
      // 否则 writeManifest 会用空索引覆盖，备份文件还在但用户无从恢复。
      const bad = `${bakManifest}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      try {
        fs.renameSync(bakManifest, bad);
      } catch (renameErr) {
        throw new Error(
          `token manifest unreadable (${e.message}) and could not be moved aside ` +
            `(${renameErr.message}); refusing to overwrite`
        );
      }
      log(`WARN: token manifest unreadable (${e.message}); kept as ${path.basename(bad)}`);
      return [];
    }
    // 过滤掉缺字段/字段类型不对的条目，避免后续 path.join 拿到 undefined 直接抛错。
    // 但不能静默丢弃：非法条目被过滤后，writeManifest 会用干净列表覆盖索引，
    // 那些条目的备份文件仍躺在 bakDir 里却永远无从恢复。至少要在日志里点名，
    // 让用户知道有 N 条被跳过、可手动找回。
    const valid = [];
    let invalid = 0;
    for (const e of m) {
      if (e && typeof e.original_name === "string" && typeof e.backup_name === "string") {
        valid.push(e);
      } else {
        invalid++;
      }
    }
    if (invalid > 0) {
      log(
        `WARN: token manifest has ${invalid} invalid entry/entries skipped; their backup ` +
          `files may still be in ${bakDir} (recover manually if needed)`
      );
    }
    return valid;
  }

  function writeManifest(list) {
    fs.mkdirSync(bakDir, { recursive: true });
    // 原子写：先写同目录临时文件再 rename。直接覆写时若中途崩溃/断电，
    // manifest 会变成截断的 JSON，下次被判为损坏，备份索引就丢了。
    const tmp = `${bakManifest}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(list, null, 2), "utf8");
      fs.renameSync(tmp, bakManifest);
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
  // 内容未变的重复备份会被复用（返回已有备份名），避免每次重启桥接都存一遍。
  // 失败抛错，由调用方决定是否忽略。
  function backupTokenFile(fileName, reason) {
    fs.mkdirSync(bakDir, { recursive: true });
    const src = path.join(tokenDir, fileName);
    const stat = fs.statSync(src);
    const content = fs.readFileSync(src);

    // 去重：已有同名 + 同内容的备份就直接复用
    const manifest = readManifest();
    for (const e of manifest) {
      if (e.original_name !== fileName || e.size !== stat.size) continue;
      const cand = path.join(bakDir, e.backup_name);
      if (!isInside(bakDir, cand) || !fs.existsSync(cand)) continue;
      try {
        if (fs.readFileSync(cand).equals(content)) return e.backup_name;
      } catch {
        /* 读不动就当没匹配上，照常新建备份 */
      }
    }

    // 目标名加时间戳前缀避免多次备份互相覆盖；附原文件名便于识别
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const destName = `${stamp}__${fileName}`;
    const dest = path.join(bakDir, destName);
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

  // ------------------------------------------------------------ sync

  function syncTokenFile(apiKey) {
    const key = readOauthKey(keyFile);
    const payload = JSON.stringify({
      access_token: apiKey,
      refresh_token: null,
      token_expires_at: "2099-01-01T00:00:00.000Z",
      account_uuid: env,
      email: "",
      provider: "gateway",
      scopes: ["user:inference"],
    });

    fs.mkdirSync(tokenDir, { recursive: true });

    // UA() 要求"恰好一个" .enc，所以别的 .enc 必须让位 —— 但绝不删除。
    // 它们可能是用户原生的 Anthropic 官方登录凭据；一律备份到 .oauth-tokens.bak，
    // 可用 `--restore-tokens` 原样恢复。备份失败时保留原文件（宁可 UA() 报错，
    // 也不能悄悄丢用户凭据）。
    for (const f of fs.readdirSync(tokenDir)) {
      if (f.endsWith(".enc") && f !== `${env}.enc`) {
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
          fs.unlinkSync(path.join(tokenDir, f));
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

  // ------------------------------------------------------------ restore

  function restoreTokens() {
    const manifest = readManifest();
    if (manifest.length === 0) {
      const exists = fs.existsSync(bakManifest);
      console.log(
        exists
          ? `nothing to restore (${bakManifest} exists but has no valid entries)`
          : `no backed-up tokens found (${bakManifest} does not exist)`
      );
      // 备份目录里可能还有备份文件（比如 manifest 损坏被留档后），提示用户别删
      const stray = fs.existsSync(bakDir)
        ? fs.readdirSync(bakDir).filter((f) => f.endsWith(".enc") || f.endsWith(".bak"))
        : [];
      if (stray.length) {
        console.log(`  note: ${stray.length} file(s) still in ${bakDir} — see .corrupt-* manifests for their originals`);
      }
      return 0;
    }
    fs.mkdirSync(tokenDir, { recursive: true });
    let restored = 0;
    let skipped = 0;
    for (const entry of manifest) {
      const src = path.join(bakDir, entry.backup_name);
      const dest = path.join(tokenDir, entry.original_name);
      // 防御：manifest 是人可编辑的（也可能被别的程序改），路径必须落在预期目录内。
      // 否则 "../foo" 之类会把文件写到 .claude-science 之外。
      if (!isInside(tokenDir, dest) || !isInside(bakDir, src)) {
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

  // ------------------------------------------------------------ status

  // 供 --check 与 /_bridge/health 使用的只读快照。绝不返回任何 Key 字符。
  function listTokenFiles() {
    try {
      return fs.readdirSync(tokenDir).filter((f) => f.endsWith(".enc"));
    } catch {
      return [];
    }
  }

  function status() {
    const files = listTokenFiles();
    const keyExists = fs.existsSync(keyFile);
    let keyBytes = null;
    let decrypted = null;
    let tokenError = null;
    let keyError = null;
    if (keyExists) {
      try {
        keyBytes = readOauthKey(keyFile).length;
      } catch (e) {
        keyError = e.message;
      }
    }
    if (keyExists && keyBytes !== null && files.includes(`${env}.enc`)) {
      try {
        decrypted = JSON.parse(fernetDecrypt(fs.readFileSync(tokenFilePath(), "utf8"), readOauthKey(keyFile)));
      } catch (e) {
        tokenError = e.message;
      }
    }
    // decrypted 是内部字段：checkOnly 需要读它判断 access_token 是否非空，
    // 但绝不能进入任何 JSON 序列化（health endpoint / 日志 / 网络响应）。
    // 用 non-enumerable 属性，既保留内部访问，又保证 JSON.stringify 不外泄明文 Key。
    const snapshot = { tokenDir, files, keyFile, keyExists, keyBytes, keyError, tokenError };
    Object.defineProperty(snapshot, "decrypted", {
      value: decrypted,
      enumerable: false,
    });
    return snapshot;
  }

  return {
    accountId: env,
    tokenDir,
    keyFile,
    bakDir,
    tokenFilePath,
    readGatewayTokenFromDb,
    backupTokenFile,
    readManifest,
    writeManifest,
    syncTokenFile,
    restoreTokens,
    listTokenFiles,
    status,
    get lastDbTokenError() {
      return lastDbTokenError;
    },
  };
}
