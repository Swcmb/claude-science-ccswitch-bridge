// Fernet（AES-128-CBC + HMAC-SHA256）的最小实现。
// 供主桥接写 Claude Science 的 .enc 登录凭据，也供测试构造 fixture。
//
// 格式：0x80 | ts(8) | IV(16) | AES-128-CBC(PKCS7) | HMAC-SHA256(32)
// key 32 字节：前 16 = HMAC 签名密钥，后 16 = AES 加密密钥

import crypto from "node:crypto";

export function base64UrlEncode(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
}

export function base64UrlDecode(str) {
  const norm = str.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(norm, "base64");
}

export function fernetEncrypt(plaintext, key) {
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

export function fernetDecrypt(token, key) {
  // 先校验形状，畸形输入给明确错误而不是 crypto 的低级异常
  // （如 timingSafeEqual 的长度不等 / createDecipheriv 的 invalid key length）。
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new Error("bad Fernet key: expected 32 bytes");
  }
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("bad Fernet token: empty");
  }
  const raw = base64UrlDecode(token);
  // 最小长度：1(ver) + 8(ts) + 16(iv) + 16(最小密文块) + 32(hmac) = 73
  if (raw.length < 73) throw new Error("bad Fernet token: too short");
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
