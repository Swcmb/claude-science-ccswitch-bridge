// SSE 协议修补的纯逻辑 + 增量解码器。
//
// 为什么单独抽成一个模块：
//   1) 主桥接与 probe-sse-fix-proxy.mjs 原本各写一份 patchSSELine。改一处忘另一处，
//      就会出现"诊断脚本说没问题、生产仍在丢事件"的假象（本仓库踩过：主桥接修了
//      CRLF / UTF-8 分块，探针脚本没跟上）。
//   2) 这些函数是纯的（无 IO、无全局状态），可以直接单元测试 CRLF / CR / LF 与
//      UTF-8 跨块切分，不必真的起 HTTP 服务。

import { StringDecoder } from "node:string_decoder";

// 事件 / 行分隔符：SSE 规范允许 LF、CRLF、CR 三种换行。
// 为什么不能写死 "\n\n"：CRLF 的事件分隔符是 "\r\n\r\n"，其中并不包含 "\n\n"
// 子串（两个 \n 之间夹着 \r），用 split("\n\n") 会整段识别不到、一路缓存到流
// 结束才吐出，长文本 / 长时间科研任务的实时流式显示就会失效。
// 事件分隔符 = 两个连续的「换行」，CR/LF 混搭都要认：
//   \n\n  \r\r  \r\n\r\n  \r\n\n  \n\r  \r\n\r  \r\r\n
// 关键陷阱：\r\n 是【一个】换行（CRLF），绝不能被拆成 \r + \n 两个。
// 用 \r(?!\n) 保证 lone CR 后面不跟 LF，regex 就不会把单个 CRLF 误判成空行。
// （早期宽匹配 /(?:\r\n|\n|\r){2}/ 正是栽在这里：单个 \r\n 会 backtrack 成 \r+\n，
//  把事件内部的换行当成事件结束，导致一个事件被切成两段。）
export const SSE_EVENT_BREAK = /(?:\r\n|\n|\r(?!\n)){2}/;
export const SSE_LINE_BREAK = /\r\n|\n|\r/;

// 只在 message_start 事件里补齐 Claude Science 流累积器需要的三个字段。
// 缺 content 时，累积器执行 n.content.push(...) 会抛 TypeError。
export function patchEvent(obj) {
  if (!obj || obj.type !== "message_start" || !obj.message) return obj;
  const m = obj.message;
  if (!Array.isArray(m.content)) m.content = [];
  if (m.stop_reason === undefined) m.stop_reason = null;
  if (m.stop_sequence === undefined) m.stop_sequence = null;
  return obj;
}

// 逐行修补：只动 data: 行，且只动能解析成 message_start 的 JSON。
export function patchSSELine(line) {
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

// 修补一个完整事件块，返回 { text, changed }。
// 输出统一用 LF 拼行（下游再补 "\n\n"），changed 只反映 data 行是否真的被改过，
// 避免「仅换行符归一化」被误计成一次修补。
export function patchSSEBlock(block) {
  let changed = false;
  const lines = block.split(SSE_LINE_BREAK).map((line) => {
    const next = patchSSELine(line);
    if (next !== line) changed = true;
    return next;
  });
  return { text: lines.join("\n"), changed };
}

// 有状态的流式修补器：吃原始 Buffer 分块，吐修补后的 SSE 文本（每个事件以 "\n\n" 收尾）。
//
// - 内部用 StringDecoder 做增量 UTF-8 解码：HTTP chunk 边界可能正好切在一个汉字的
//   3 字节编码中间，逐块 Buffer.toString("utf8") 会产出 U+FFFD 且不可逆——坏字节进了
//   缓冲，后续 JSON.parse 必失败、该事件直接丢失。StringDecoder 会把不完整的多字节
//   序列留到下一次 write 再拼。
// - 反复在"最早的"分隔符处切一刀，三种换行混用也能正确推进。
//
// write(text) 由调用方提供（桥接里是 res.write，测试里是收集到数组）。
// onPatched(text) 可选，每修补一个事件回调一次（用于计数/日志）。
export function createSSEStreamPatcher({ write, onPatched } = {}) {
  if (typeof write !== "function") {
    throw new TypeError("createSSEStreamPatcher requires a write(text) function");
  }
  const decoder = new StringDecoder("utf8");
  let buf = "";
  let patched = 0;

  const drain = (flush) => {
    for (;;) {
      const m = SSE_EVENT_BREAK.exec(buf);
      if (!m) break;
      const block = buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      if (block === "") continue; // 连续分隔符：空事件，跳过
      const { text, changed } = patchSSEBlock(block);
      if (changed) {
        patched++;
        if (onPatched) onPatched(text);
      }
      write(text + "\n\n");
    }
    // 流结束时把没有以分隔符收尾的残留也吐出去
    if (flush && buf !== "") {
      const { text, changed } = patchSSEBlock(buf);
      if (changed) {
        patched++;
        if (onPatched) onPatched(text);
      }
      write(text + "\n\n");
      buf = "";
    }
  };

  return {
    push(chunk) {
      buf += decoder.write(chunk);
      drain(false);
    },
    end() {
      buf += decoder.end();
      drain(true);
    },
    get patched() {
      return patched;
    },
  };
}
