// /v1/models 的 display_name 修补。纯函数，供主桥接与测试共用。
//
// 为什么需要：Claude Science 的 Yan() 里有两道过滤
//   1) b.filter((L) => !lV(L))         —— lV = Eh(id) || hRo(name)
//   2) Van(b.filter(...))              —— 按 family 归并，要求 OB(id) 命中 claude-(opus|sonnet|haiku)-N
// hRo(name) 正则是 /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/ —— 专门用来剔除内部 slug 名。
// 真实 Anthropic API 会下发 display_name:"Claude Sonnet 4.5"（含大写与空格）所以不命中；
// CC Switch 网关只给 id 不给 display_name，代码回退 name=id="claude-sonnet-5"，正好命中该
// slug 正则，于是 4 个模型全被当成内部模型丢掉，UI 模型选择器显示 "No models"。
// 修法：给每条 model 补一个 Title Case 的 display_name，让 hRo 不命中。

export function humanizeModelId(id) {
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

// 返回修补后的 JSON 字符串；无改动 / 无法解析时返回 null（调用方据此决定是否替换 body）。
export function patchModelsJson(rawText) {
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
