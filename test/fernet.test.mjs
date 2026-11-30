// Fernet 往返 + 篡改检测（token 文件就是靠它加密的）。
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import {
  base64UrlEncode,
  base64UrlDecode,
  fernetEncrypt,
  fernetDecrypt,
} from "../lib/fernet.mjs";

const KEY = crypto.randomBytes(32);

test("base64url 往返（含 +/ 位）", () => {
  const buf = Buffer.from([0xfb, 0xff, 0xbf, 0x00, 0x10]);
  const enc = base64UrlEncode(buf);
  assert.equal(/[+/]/.test(enc), false, "不应出现 + /");
  assert.deepEqual(base64UrlDecode(enc), buf);
});

test("加解密往返（含中文 / 特殊字符）", () => {
  const plain = JSON.stringify({ access_token: "ccs-密钥-abc", n: 1 });
  const token = fernetEncrypt(plain, KEY);
  assert.equal(fernetDecrypt(token, KEY), plain);
});

test("每次加密密文不同（随机 IV），但都能解回同一明文", () => {
  const plain = "same-payload";
  const a = fernetEncrypt(plain, KEY);
  const b = fernetEncrypt(plain, KEY);
  assert.notEqual(a, b);
  assert.equal(fernetDecrypt(a, KEY), plain);
  assert.equal(fernetDecrypt(b, KEY), plain);
});

test("密文被篡改 → HMAC 校验失败", () => {
  const token = fernetEncrypt("secret", KEY);
  const raw = base64UrlDecode(token);
  raw[raw.length - 1] ^= 0xff; // 改最后一个字节（HMAC 尾部）
  const bad = base64UrlEncode(raw);
  assert.throws(() => fernetDecrypt(bad, KEY), /HMAC mismatch/);
});

test("用错 key 解不开", () => {
  const token = fernetEncrypt("secret", KEY);
  assert.throws(() => fernetDecrypt(token, crypto.randomBytes(32)));
});

test("畸形输入给出明确错误而不是 crypto 低级异常", () => {
  assert.throws(() => fernetDecrypt("x", Buffer.alloc(16)), /bad Fernet key/);
  assert.throws(() => fernetDecrypt("", KEY), /bad Fernet token: empty/);
  assert.throws(() => fernetDecrypt("AQID", KEY), /bad Fernet token: too short/);
});
