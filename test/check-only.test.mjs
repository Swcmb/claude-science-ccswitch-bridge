// CLI 契约（针对用户提的「--check 泄露 Key 前缀」）：--check 的任何输出都不得包含
// Key 的任何字符，只允许出现来源（config/db）与校验状态、长度这类元信息。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createTokenStore } from "../lib/token-store.mjs";
import { base64UrlEncode } from "../lib/fernet.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(HERE, "..", "ccswitch-bridge.mjs");

// 造一份最小可用的 CC Switch configLibrary（明文 key），返回 key 字面量
function makeConfigDir(t, apiKey) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccs-cfg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const appliedId = "prov-1";
  fs.writeFileSync(path.join(dir, "_meta.json"), JSON.stringify({ appliedId }));
  fs.writeFileSync(
    path.join(dir, `${appliedId}.json`),
    JSON.stringify({
      inferenceGatewayBaseUrl: "http://127.0.0.1:15721/claude-desktop",
      inferenceGatewayApiKey: apiKey,
    })
  );
  return dir;
}

function makeHome(t, accessToken) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccs-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const key = crypto.randomBytes(32);
  fs.writeFileSync(path.join(home, "encryption.key"), `OAUTH_ENCRYPTION_KEY=${base64UrlEncode(key)}\n`);
  if (accessToken) {
    const store = createTokenStore({ csHome: home, dbPath: null, log: () => {} });
    store.syncTokenFile(accessToken);
  }
  return home;
}

function runCheck(env) {
  return spawnSync(process.execPath, [BRIDGE, "--check"], {
    cwd: path.join(HERE, ".."),
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 20_000,
  });
}

test("--check 不泄露明文 Key 的任何前缀/片段", (t) => {
  const SECRET = "PLAINTEXT-GATEWAY-SECRET-KEY-0123456789";
  const cfg = makeConfigDir(t, SECRET);
  const home = makeHome(t, null);
  const r = runCheck({ CCS_CONFIG_DIR: cfg, CS_HOME: home, CCS_DB: path.join(home, "none.db") });

  assert.equal(r.status, 0, `--check 应成功退出，stderr=${r.stderr}`);
  const out = r.stdout + r.stderr;

  // 任何长度的前缀都不能出现（旧实现会打印前 12 字符）
  for (const n of [4, 8, 12, 16, 24]) {
    assert.equal(out.includes(SECRET.slice(0, n)), false, `泄露了 Key 前 ${n} 字符`);
  }
  assert.equal(out.includes(SECRET), false, "泄露了完整 Key");

  // 应当报告来源与状态
  assert.match(out, /source: config/);
  assert.match(out, /length: \d+/);
});

test("--check 不泄露 access_token 内容（token check 行）", (t) => {
  const SECRET = "ACCESS-TOKEN-SECRET-VALUE-abcdef";
  const cfg = makeConfigDir(t, "plaintext-key-for-config");
  const home = makeHome(t, SECRET); // 预先写入 .enc，access_token = SECRET
  const r = runCheck({ CCS_CONFIG_DIR: cfg, CS_HOME: home, CCS_DB: path.join(home, "none.db") });

  assert.equal(r.status, 0, `stderr=${r.stderr}`);
  const out = r.stdout + r.stderr;
  for (const n of [4, 8, 12]) {
    assert.equal(out.includes(SECRET.slice(0, n)), false, `token 行泄露了前 ${n} 字符`);
  }
  assert.equal(out.includes(SECRET), false, "token 行泄露了完整 access_token");
  // 应报 ok + 长度 + provider
  assert.match(out, /token check: ok/);
  assert.match(out, /access_token set: yes/);
  assert.match(out, /provider: gateway/);
});

test("--check 在 encryption.key 缺失时以非零退出", (t) => {
  const cfg = makeConfigDir(t, "k");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ccs-nokey-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const r = runCheck({ CCS_CONFIG_DIR: cfg, CS_HOME: home, CCS_DB: path.join(home, "none.db") });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /encryption : MISSING/);
});
