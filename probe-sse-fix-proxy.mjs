// 临时验证代理：验证「补 content:[] 与缺失字段」能否修复 Claude Science 的流解析
// 仅用于诊断。不持久化，不做产品化。
import http from "node:http";

const UPSTREAM = process.env.CCS_UPSTREAM || "http://127.0.0.1:15721/claude-desktop";
const TOKEN = process.env.CCS_API_KEY || "";
const PORT = Number(process.env.CCS_BRIDGE_PORT || 15722);

if (!TOKEN) {
  console.error(
    "[proxy] 缺少 API Key。请设置环境变量 CCS_API_KEY（CC Switch 网关的 key），或改用\n" +
      "        ccswitch-bridge.mjs —— 它会自动从 CC Switch 配置目录读取，无需手工填。"
  );
  process.exit(1);
}

function fixMessageStart(obj) {
  if (!obj || obj.type !== "message_start" || !obj.message) return obj;
  const m = obj.message;
  if (!Array.isArray(m.content)) m.content = [];
  if (m.stop_reason === undefined) m.stop_reason = null;
  if (m.stop_sequence === undefined) m.stop_sequence = null;
  return obj;
}

// 逐行处理 SSE，只在 message_start 事件里补字段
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
  if (obj.type !== "message_start") return line;
  fixMessageStart(obj);
  return "data: " + JSON.stringify(obj);
}

const server = http.createServer(async (req, res) => {
  const target = new URL(req.url, UPSTREAM);
  console.log(`[proxy] ${req.method} ${req.url}`);

  const headers = { ...req.headers, host: new URL(UPSTREAM).host };
  if (!headers.authorization) headers.authorization = `Bearer ${TOKEN}`;

  const upstream = http.request(
    {
      hostname: "127.0.0.1",
      port: 15721,
      path: target.pathname + target.search,
      method: req.method,
      headers,
    },
    (upRes) => {
      const isSSE = (upRes.headers["content-type"] || "").includes("event-stream");
      if (!isSSE) {
        res.writeHead(upRes.statusCode || 500, upRes.headers);
        upRes.pipe(res);
        return;
      }
      res.writeHead(upRes.statusCode || 200, {
        ...upRes.headers,
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      let buf = "";
      upRes.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        // SSE 以空行分隔事件，最后一个不完整的事件留在 buf 里
        const parts = buf.split("\n\n");
        buf = parts.pop() ?? "";
        for (const part of parts) {
          const out = part.split("\n").map(patchSSELine).join("\n");
          res.write(out + "\n\n");
        }
      });
      upRes.on("end", () => {
        if (buf.trim()) {
          res.write(buf.split("\n").map(patchSSELine).join("\n"));
        }
        res.end();
      });
      upRes.on("error", () => res.end());
    }
  );

  upstream.on("error", (e) => {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: String(e) }));
  });

  if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
    req.pipe(upstream);
  } else {
    upstream.end();
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[proxy] listening on http://127.0.0.1:${PORT} -> ${UPSTREAM}`);
});