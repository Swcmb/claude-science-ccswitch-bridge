// /v1/models 契约：display_name 必须补齐到"不再命中 Claude Science 的 slug 过滤正则"。
import test from "node:test";
import assert from "node:assert/strict";

import { humanizeModelId, patchModelsJson } from "../lib/models-patch.mjs";

// Claude Science 里用于丢弃内部 slug 的正则（与源码 hRo 等价）
const SLUG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;

test("humanizeModelId：把 slug 变成标题式展示名", () => {
  assert.equal(humanizeModelId("claude-sonnet-5"), "Claude Sonnet 5");
  assert.equal(humanizeModelId("claude-haiku-5-5"), "Claude Haiku 5.5");
  assert.equal(humanizeModelId("claude-opus-5-5"), "Claude Opus 5.5");
  assert.equal(humanizeModelId("claude-sonnet-4-5"), "Claude Sonnet 4.5");
});

test("契约：网关典型返回（只有 id，无 display_name）全部补齐且不再被判为 slug", () => {
  const upstream = JSON.stringify({
    data: [
      { type: "model", id: "claude-sonnet-5" },
      { type: "model", id: "claude-haiku-5-5" },
      { type: "model", id: "claude-opus-5-5" },
      { type: "model", id: "claude-sonnet-5-5" },
    ],
  });
  const patched = patchModelsJson(upstream);
  assert.ok(patched, "应当产生改动");
  const out = JSON.parse(patched);
  const expected = {
    "claude-sonnet-5": "Claude Sonnet 5",
    "claude-haiku-5-5": "Claude Haiku 5.5",
    "claude-opus-5-5": "Claude Opus 5.5",
    "claude-sonnet-5-5": "Claude Sonnet 5.5",
  };
  for (const m of out.data) {
    assert.equal(m.display_name, expected[m.id], `${m.id} 的 display_name 不符`);
    // 关键断言：展示名必须 NOT match slug 正则，否则 UI 又会把它丢掉
    assert.equal(SLUG_RE.test(m.display_name), false, `${m.display_name} 仍会被判为 slug`);
  }
});

test("已有合法 display_name（含大写/空格）保持不动", () => {
  const upstream = JSON.stringify({
    data: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }],
  });
  assert.equal(patchModelsJson(upstream), null, "无改动应返回 null");
});

test("display_name 恰好是 slug 时会被替换成标题式", () => {
  const upstream = JSON.stringify({
    data: [{ id: "claude-opus-5-5", display_name: "claude-opus-5-5" }],
  });
  const out = JSON.parse(patchModelsJson(upstream));
  assert.equal(out.data[0].display_name, "Claude Opus 5.5");
});

test("兼容 OpenAI 风格 {models:[...]}", () => {
  const upstream = JSON.stringify({ models: [{ id: "claude-haiku-5-5" }] });
  const out = JSON.parse(patchModelsJson(upstream));
  assert.equal(out.models[0].display_name, "Claude Haiku 5.5");
});

test("坏 JSON / 无列表 / 列表为空 → 返回 null（调用方保留原始 body）", () => {
  assert.equal(patchModelsJson("not json"), null);
  assert.equal(patchModelsJson(JSON.stringify({ object: "list" })), null);
  assert.equal(patchModelsJson(JSON.stringify({ data: [] })), null);
});

test("跳过缺乏 id 的元素，不抛错", () => {
  const upstream = JSON.stringify({ data: [{ not_an_id: true }, { id: "claude-sonnet-5" }] });
  const out = JSON.parse(patchModelsJson(upstream));
  assert.equal(out.data[1].display_name, "Claude Sonnet 5");
});
