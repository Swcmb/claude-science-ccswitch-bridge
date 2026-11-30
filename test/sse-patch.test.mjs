// SSE 修补的核心契约：三种换行 + UTF-8 跨块 + 流式推进。
// 这些都是曾经真实踩过的坑，写成测试防止回退。
import test from "node:test";
import assert from "node:assert/strict";

import {
  SSE_EVENT_BREAK,
  SSE_LINE_BREAK,
  patchEvent,
  patchSSELine,
  patchSSEBlock,
  createSSEStreamPatcher,
} from "../lib/sse-patch.mjs";

const MS = {
  type: "message_start",
  message: { id: "msg_1", role: "assistant" },
};
const MS_LINE = `data: ${JSON.stringify(MS)}`;

function collect() {
  const out = [];
  return { out, write: (t) => out.push(t) };
}

test("分隔符正则同时认 LF / CRLF / CR", () => {
  // 混入真实上游偶发的混搭换行，确保宽匹配不漏判（漏判=一路缓存到流结束）
  for (const br of ["\n\n", "\r\n\r\n", "\r\r", "\r\n\n", "\n\r", "\r\n\r"]) {
    const re = new RegExp(SSE_EVENT_BREAK.source);
    const m = re.exec(`data: x${br}data: y`);
    assert.ok(m, `应命中 ${JSON.stringify(br)}`);
    assert.equal(m[0], br);
  }
  // 反例：CRLF 里不含 "\n\n" 子串，证明旧 split("\n\n") 为何失效
  assert.equal("\r\n\r\n".includes("\n\n"), false);
});

test("行分隔符正则三种换行都切得开", () => {
  assert.deepEqual("a\r\nb\nc\rd".split(SSE_LINE_BREAK), ["a", "b", "c", "d"]);
});

test("patchEvent 只补 message_start 的三个字段，不动其他事件", () => {
  const patched = patchEvent(structuredClone(MS));
  assert.deepEqual(patched.message.content, []);
  assert.equal(patched.message.stop_reason, null);
  assert.equal(patched.message.stop_sequence, null);

  const other = { type: "content_block_delta", delta: { text: "hi" } };
  assert.deepEqual(patchEvent(structuredClone(other)), other);
});

test("patchSSELine 忽略 [DONE] / 非 data 行 / 坏 JSON", () => {
  assert.equal(patchSSELine("event: ping"), "event: ping");
  assert.equal(patchSSELine("data: [DONE]"), "data: [DONE]");
  assert.equal(patchSSELine("data: {not json"), "data: {not json");
  assert.equal(patchSSELine("data: "), "data: ");
});

test("patchSSEBlock 报 changed=true 仅当真正修补了 data 行", () => {
  const r = patchSSEBlock(MS_LINE);
  assert.equal(r.changed, true);
  assert.match(r.text, /"content":\[\]/);
  // 已经是完整事件：不该被判为 change
  const full = `data: ${JSON.stringify(patchEvent(structuredClone(MS)))}`;
  assert.equal(patchSSEBlock(full).changed, false);
});

// ---- 端到端：三种换行都能即时流出（不是攒到 end） ----

for (const [name, br] of [
  ["LF", "\n\n"],
  ["CRLF", "\r\n\r\n"],
  ["CR", "\r\r"],
]) {
  test(`流式修补：${name} 分隔符即时输出且补齐字段`, () => {
    const { out, write } = collect();
    const p = createSSEStreamPatcher({ write });
    p.push(Buffer.from(MS_LINE + br));
    // 关键：push 之后应已写出，不等 end。旧 split("\n\n") 在 CRLF/CR 下这里会是空
    assert.equal(out.length, 1, `${name}: 应当立刻输出一个事件`);
    assert.match(out[0], /"content":\[\]/);
    assert.ok(out[0].endsWith("\n\n"));
    p.end();
    assert.equal(p.patched, 1);
  });
}

test("不完整事件留在缓冲里，补上分隔符后才输出（真正的流式）", () => {
  const { out, write } = collect();
  const p = createSSEStreamPatcher({ write });
  p.push(Buffer.from(MS_LINE)); // 没有终止符
  assert.equal(out.length, 0, "未收到分隔符不应输出");
  p.push(Buffer.from("\n\n"));
  assert.equal(out.length, 1);
});

test("UTF-8 多字节字符被 chunk 边界切开也不产生 U+FFFD", () => {
  const zh = "代理服务器是中间服务器";
  const event =
    `data: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: zh },
    })}\n\n`;
  const buf = Buffer.from(event, "utf8");

  // 在缓冲区中间某处切开——汉字 3 字节，一定会有切在字符内部的情况
  for (let cut = 1; cut < buf.length; cut++) {
    const { out, write } = collect();
    const p = createSSEStreamPatcher({ write });
    p.push(buf.subarray(0, cut));
    p.push(buf.subarray(cut));
    p.end();
    const joined = out.join("");
    assert.equal(joined.includes("\uFFFD"), false, `cut=${cut} 出现了替换字符`);
    assert.ok(joined.includes(zh), `cut=${cut} 中文没能完整回拼`);
  }
});

test("逐字节喂入（最极端的 TCP 切分）仍正确", () => {
  const zh = "汉字按字节切分";
  const event = `data: ${JSON.stringify({ type: "content_block_delta", delta: { text: zh } })}\n\n`;
  const buf = Buffer.from(event, "utf8");
  const { out, write } = collect();
  const p = createSSEStreamPatcher({ write });
  for (const byte of buf) p.push(Buffer.from([byte]));
  p.end();
  const joined = out.join("");
  assert.equal(joined.includes("\uFFFD"), false);
  assert.ok(joined.includes(zh));
});

test("混合换行（LF 与 CRLF 混用）也能逐个推进", () => {
  const { out, write } = collect();
  const p = createSSEStreamPatcher({ write });
  p.push(Buffer.from(MS_LINE + "\r\n\r\n"));
  p.push(Buffer.from(`data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`));
  p.end();
  assert.equal(out.length, 2);
  assert.match(out[0], /"content":\[\]/);
  // 第二个事件不是 message_start，原样保留
  assert.match(out[1], /content_block_stop/);
  assert.equal(p.patched, 1);
});

test("事件内部的单个 CRLF 行分隔不被误判为事件结束", () => {
  const { out, write } = collect();
  const p = createSSEStreamPatcher({ write });
  // event 行与 data 行之间是单个 CRLF（事件内部换行），只有末尾 \r\n\r\n 才是事件结束。
  // 旧宽匹配 /(?:\r\n|\n|\r){2}/ 会把单个 \r\n backtrack 成 \r+\n，提前切出事件。
  const event = `event: message_start\r\ndata: ${JSON.stringify(MS)}\r\n\r\n`;
  p.push(Buffer.from(event));
  p.end();
  assert.equal(out.length, 1, "单个 CRLF 不得切成两个事件");
  assert.match(out[0], /event: message_start/);
  assert.match(out[0], /"content":\[\]/);
  assert.equal(p.patched, 1);
});

test("流末尾没有终止符的残留事件也会被 flush 出去", () => {
  const { out, write } = collect();
  const p = createSSEStreamPatcher({ write });
  p.push(Buffer.from(MS_LINE)); // 无终止符
  p.end();
  assert.equal(out.length, 1);
  assert.match(out[0], /"content":\[\]/);
});

test("连续分隔符产生的空事件被跳过", () => {
  const { out, write } = collect();
  const p = createSSEStreamPatcher({ write });
  p.push(Buffer.from(MS_LINE + "\n\n\n\n"));
  p.end();
  assert.equal(out.length, 1);
});

test("createSSEStreamPatcher 缺少 write 时抛 TypeError", () => {
  assert.throws(() => createSSEStreamPatcher({}), TypeError);
});
