// 临时验证代理：验证「补 content:[] 与缺失字段」能否修复 Claude Science 的流解析
// 仅用于诊断。不持久化，不做产品化。
//
// SSE 修补逻辑复用 lib/sse-patch.mjs —— 与主桥接 ccswitch-bridge.mjs 是同一份实现。
// 这一点很关键：过去这里单独写了一份 split("\n\n") + chunk.toString("utf8")，主桥接
// 修好了 CRLF 与 UTF-8 分块后诊断脚本没跟上，于是出现"诊断说没问题、生产仍丢事件"
// 的假象。现在只有一处实现，改哪儿都同步。
import http from "node:http";
import { createSSEStreamPatcher } from "./lib/sse-patch.mjs";

const UPSTREAM = process.env.CCS_UPSTREAM || "http://127.0.0.1:15721/claude-desktop";
const TOKEN = process.env.CCS_API_KEY || "";
const PORT = Number(process.env.CCS_BRIDGE_PORT || 15722);

const upstreamUrl = new URL(UPSTREAM);

// 上游前缀可能带路径（如 /claude-desktop），必须保留。
// 之前 `new URL(req.url, UPSTREAM)` 会把 "/v1/messages" 解析成 host 根路径，
// 前缀被吃掉，实际打到 127.0.0.1:15721/v1/messages 而不是 .../claude-desktop/v1/messages。
function buildUpstreamPath(incomingUrl) {
  const prefix = upstreamUrl.pathname.replace(/\/+$/, "");
  const suffix = incomingUrl.startsWith("/") ? incomingUrl : `/${incomingUrl}`;
  return prefix + suffix;
}

if (!TOKEN) {
  console.error(
    "[proxy] 缺少 API Key。请设置环境变量 CCS_API_KEY（CC Switch 网关的 key），或改用\n" +
      "        ccswitch-bridge.mjs —— 它会自动从 CC Switch 配置目录读取，无需手工填。"
  );
  process.exit(1);
}

const server = http.createServer((req, res) => {
  console.log(`[proxy] ${req.method} ${req.url}`);

  const headers = { ...req.headers, host: upstreamUrl.host };
  if (!headers.authorization) headers.authorization = `Bearer ${TOKEN}`;

  const upstream = http.request(
    {
      // 从 UPSTREAM 解析出的 host/port，别再硬编码 127.0.0.1:15721 ——
      // 否则 CCS_UPSTREAM 只在 path 部分生效，改地址等于没改。
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port || 80,
      path: buildUpstreamPath(req.url),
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
      // 增量 UTF-8 解码 + LF/CRLF/CR 三种分隔符，与主桥接同源。
      const patcher = createSSEStreamPatcher({ write: (text) => res.write(text) });
      upRes.on("data", (chunk) => patcher.push(chunk));
      upRes.on("end", () => {
        patcher.end();
        res.end();
        console.log(`[proxy] stream done, patched_events=${patcher.patched}`);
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
