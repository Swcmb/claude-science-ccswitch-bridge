// Token 让位备份 / 恢复 / 去重 / manifest 健壮性。
// 每个用例在独立临时目录里跑，绝不碰真实 ~/.claude-science。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { createTokenStore, isInside, ACCOUNT_ID } from "../lib/token-store.mjs";
import { fernetDecrypt, base64UrlEncode } from "../lib/fernet.mjs";

// 造一个隔离的 CS_HOME：有 encryption.key、有桥接自己的 token 目录
function makeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cs-bridge-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const key = crypto.randomBytes(32);
  fs.writeFileSync(path.join(home, "encryption.key"), `OAUTH_ENCRYPTION_KEY=${base64UrlEncode(key)}\n`);
  return { home, key };
}

function storeFor(home) {
  return createTokenStore({ csHome: home, dbPath: null, log: () => {} });
}

function writeEnc(home, name, content) {
  const dir = path.join(home, ".oauth-tokens");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
}

test("isInside：目录内的相对路径为真，越界为假", () => {
  const base = path.resolve("/tmp/base");
  assert.equal(isInside(base, path.join(base, "a", "b")), true);
  assert.equal(isInside(base, path.join(base, "..", "evil")), false);
  assert.equal(isInside(base, base), false, "相同路径不算 inside");
});

test("syncTokenFile 写入桥接 token，并让位其他 .enc（备份而非删除）", (t) => {
  const { home, key } = makeHome(t);
  writeEnc(home, "official-a.enc", "AAA-official-token-a");
  writeEnc(home, "official-b.enc", "BBB-official-token-b");

  const store = storeFor(home);
  const changed = store.syncTokenFile("gateway-key-xyz");
  assert.equal(changed, true);

  // 桥接自己的文件在里面，其他两个已让位
  const files = store.listTokenFiles();
  assert.deepEqual(files, [`${ACCOUNT_ID}.enc`]);

  // 桥接 token 内容正确
  const data = JSON.parse(fernetDecrypt(fs.readFileSync(store.tokenFilePath(), "utf8"), key));
  assert.equal(data.access_token, "gateway-key-xyz");
  assert.equal(data.provider, "gateway");

  // 两个官方凭据都被备份（字节级一致），且 manifest 有两条
  const manifest = store.readManifest();
  assert.equal(manifest.length, 2);
  const originals = manifest.map((e) => e.original_name).sort();
  assert.deepEqual(originals, ["official-a.enc", "official-b.enc"]);
  for (const e of manifest) {
    assert.equal(e.reason, "displaced-by-bridge");
    const bakContent = fs.readFileSync(path.join(store.bakDir, e.backup_name), "utf8");
    assert.equal(bakContent.startsWith("AAA") || bakContent.startsWith("BBB"), true);
  }
});

test("重复 sync 不重复备份（去重），manifest 不膨胀", (t) => {
  const { home } = makeHome(t);
  writeEnc(home, "official-a.enc", "official-token-a");
  const store = storeFor(home);

  store.syncTokenFile("k1");
  // 再把同一个官方文件放回来模拟"用户重新登录原生账号"
  writeEnc(home, "official-a.enc", "official-token-a");
  store.syncTokenFile("k2");

  const manifest = store.readManifest();
  assert.equal(manifest.length, 1, "同内容不应产生第二条备份");
});

test("内容不同的同名 .enc 会新建备份（不是无脑去重）", (t) => {
  const { home } = makeHome(t);
  writeEnc(home, "official-a.enc", "version-1");
  const store = storeFor(home);
  store.syncTokenFile("k1");

  writeEnc(home, "official-a.enc", "version-2-different");
  store.syncTokenFile("k2");

  const manifest = store.readManifest();
  assert.equal(manifest.length, 2);
});

test("restoreTokens 把备份搬回，内容完好，并清理让位状态", (t) => {
  const { home } = makeHome(t);
  writeEnc(home, "official-a.enc", "AAA");
  writeEnc(home, "official-b.enc", "BBB");
  const store = storeFor(home);
  store.syncTokenFile("gw");

  const restored = store.restoreTokens();
  assert.equal(restored, 2);

  const dir = path.join(home, ".oauth-tokens");
  const back = fs.readdirSync(dir).sort();
  assert.deepEqual(back, [`${ACCOUNT_ID}.enc`, "official-a.enc", "official-b.enc"].sort());
  assert.equal(fs.readFileSync(path.join(dir, "official-a.enc"), "utf8"), "AAA");
  assert.equal(fs.readFileSync(path.join(dir, "official-b.enc"), "utf8"), "BBB");
});

test("restoreTokens：目标已占用时另存为 .restored，第二次 .restored-2", (t) => {
  const { home } = makeHome(t);
  writeEnc(home, "official-a.enc", "backup-version");
  const store = storeFor(home);
  store.syncTokenFile("gw");

  // 占用原名（模拟用户又登了一个新原生账号）
  writeEnc(home, "official-a.enc", "currently-active");

  store.restoreTokens();
  const dir = path.join(home, ".oauth-tokens");
  assert.equal(fs.readFileSync(path.join(dir, "official-a.enc"), "utf8"), "currently-active", "不得覆盖当前可用凭据");
  assert.equal(fs.readFileSync(path.join(dir, "official-a.enc.restored"), "utf8"), "backup-version");

  // 第二次恢复再叠一层，编号递增而不是 .restored.restored
  store.restoreTokens();
  assert.equal(fs.readFileSync(path.join(dir, "official-a.enc.restored-2"), "utf8"), "backup-version");
  assert.equal(fs.existsSync(path.join(dir, "official-a.enc.restored.restored")), false);
});

test("restoreTokens：manifest 里越界路径被跳过，不写到 CS_HOME 之外", (t) => {
  const { home } = makeHome(t);
  const store = storeFor(home);
  fs.mkdirSync(store.bakDir, { recursive: true });
  // 手工塞一条 ../evil 的 manifest
  fs.writeFileSync(
    path.join(store.bakDir, "manifest.json"),
    JSON.stringify([{ original_name: "../../evil.enc", backup_name: "../../evil.enc", size: 1 }])
  );
  const restored = store.restoreTokens();
  assert.equal(restored, 0);
  // 确保 CS_HOME 的父目录下没多出 evil.enc
  assert.equal(fs.existsSync(path.join(home, "..", "evil.enc")), false);
});

test("manifest 损坏 → 改名留档为 .corrupt-*，不静默覆盖", (t) => {
  const { home } = makeHome(t);
  const store = storeFor(home);
  fs.mkdirSync(store.bakDir, { recursive: true });
  fs.writeFileSync(path.join(store.bakDir, "manifest.json"), "{ this is not json");

  const manifest = store.readManifest();
  assert.deepEqual(manifest, []);
  const corrupt = fs.readdirSync(store.bakDir).filter((f) => f.includes(".corrupt-"));
  assert.equal(corrupt.length, 1, "损坏文件应被留档");
});

test("manifest 含非法条目 → 跳过并告警，不静默丢失", (t) => {
  const { home } = makeHome(t);
  const warns = [];
  const store = createTokenStore({ csHome: home, dbPath: null, log: (m) => warns.push(m) });
  fs.mkdirSync(store.bakDir, { recursive: true });
  fs.writeFileSync(
    path.join(store.bakDir, "manifest.json"),
    JSON.stringify([
      { original_name: "ok.enc", backup_name: "x__ok.enc" },
      { original_name: 123 },
      null,
    ])
  );
  const m = store.readManifest();
  assert.equal(m.length, 1, "只保留合法条目");
  assert.equal(warns.some((w) => /invalid entry/.test(w)), true, "跳过非法条目必须告警");
});

test("manifest 存在但读不了 → 抛错阻断，绝不按空覆盖", (t) => {
  const { home } = makeHome(t);
  const store = storeFor(home);
  fs.mkdirSync(store.bakDir, { recursive: true });
  // 用目录伪装 manifest.json：readFileSync 会抛 EISDIR，且 existsSync 为真
  fs.mkdirSync(path.join(store.bakDir, "manifest.json"));
  assert.throws(() => store.readManifest(), /could not be read/);
});

test("manifest 原子写：写完后不留 .tmp- 残留", (t) => {
  const { home } = makeHome(t);
  const store = storeFor(home);
  fs.mkdirSync(store.bakDir, { recursive: true });
  store.writeManifest([{ original_name: "a.enc", backup_name: "x__a.enc", size: 3 }]);
  const leftovers = fs.readdirSync(store.bakDir).filter((f) => f.includes(".tmp-"));
  assert.deepEqual(leftovers, []);
});

test("status() 不含任何 Key 字符，只给结构与长度", (t) => {
  const { home } = makeHome(t);
  const store = storeFor(home);
  store.syncTokenFile("SUPER-SECRET-GATEWAY-KEY");
  const st = store.status();
  const json = JSON.stringify(st);
  assert.equal(json.includes("SUPER-SECRET"), false, "status 不应泄露 key 内容");
  assert.equal(st.decrypted.access_token, "SUPER-SECRET-GATEWAY-KEY", "内部值仅供 --check 判断非空");
  // 但对外打印时只用 length，见 ccswitch-bridge checkOnly
  assert.equal(st.keyExists, true);
  assert.equal(typeof st.keyBytes, "number");
});

test("缺少 encryption.key 时 syncTokenFile 抛清晰错误", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cs-nokey-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = storeFor(home);
  assert.throws(() => store.syncTokenFile("x"), /encryption\.key missing/);
});
