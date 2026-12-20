import assert from "node:assert/strict";
import path from "node:path";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith(".") &&
      path.extname(specifier) === "" &&
      context.parentURL?.includes("/src/")
    ) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { OllamaProvider } = await import("../src/server/ai/providers/ollama.ts");
const { OpenAIProvider } = await import("../src/server/ai/providers/openai.ts");
const { ClaudeProvider } = await import("../src/server/ai/providers/claude.ts");
const { BASELINE_RENDER } = await import("../src/server/ai/prompt-render.ts");

const txs = [
  { description: "Shop A", amount: -10, currency: "ILS", signedAmount: -10 },
];
const cats = [{ name: "Groceries", description: null }];
const answer = JSON.stringify([{ index: 0, categoryName: "Groceries", confidence: 6 }]);

async function withFetch(respond, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify(respond), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

const ollamaReply = {
  message: { content: answer },
  prompt_eval_count: 1234,
  eval_count: 56,
};

test("ollama keeps production defaults", async () => {
  await withFetch(ollamaReply, async (calls) => {
    await new OllamaProvider("http://x", "m").categorize(txs, cats);
    assert.equal(calls[0].body.options.temperature, 0);
    assert.equal(calls[0].body.options.num_ctx, 8192);
    assert.equal("seed" in calls[0].body.options, false);
  });
});

test("ollama honours sampling", async () => {
  await withFetch(ollamaReply, async (calls) => {
    await new OllamaProvider("http://x", "m").categorize(txs, cats, {
      sampling: { temperature: 0.7, numCtx: 16384, seed: 7 },
    });
    assert.deepEqual(calls[0].body.options, {
      temperature: 0.7,
      num_ctx: 16384,
      seed: 7,
    });
  });
});

test("ollama reports usage", async () => {
  await withFetch(ollamaReply, async () => {
    const usages = [];
    await new OllamaProvider("http://x", "m").categorize(txs, cats, {
      onUsage: (u) => usages.push(u),
    });
    assert.equal(usages.length, 1);
    assert.equal(usages[0].promptTokens, 1234);
    assert.equal(usages[0].outputTokens, 56);
    assert.ok(usages[0].durationMs >= 0);
  });
});

test("ollama usage is null when counts are missing", async () => {
  await withFetch({ message: { content: answer } }, async () => {
    const usages = [];
    await new OllamaProvider("http://x", "m").categorize(txs, cats, {
      onUsage: (u) => usages.push(u),
    });
    assert.equal(usages[0].promptTokens, null);
    assert.equal(usages[0].outputTokens, null);
  });
});

test("variant reaches the prompt", async () => {
  await withFetch(ollamaReply, async (calls) => {
    await new OllamaProvider("http://x", "m").categorize(txs, cats, {
      variant: { render: { ...BASELINE_RENDER, includeDirection: true } },
    });
    const user = calls[0].body.messages.find((m) => m.role === "user").content;
    assert.ok(user.includes("(out)"));
  });
});

test("openai passes temperature only when given and reports usage", async () => {
  const reply = {
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ results: [{ index: 0, categoryName: "Groceries", isNew: false, confidence: 6 }] }) }] }],
    usage: { input_tokens: 300, output_tokens: 20 },
  };
  await withFetch(reply, async (calls) => {
    const usages = [];
    const p = new OpenAIProvider("k", "m");
    await p.categorize(txs, cats, { onUsage: (u) => usages.push(u) });
    await p.categorize(txs, cats, { sampling: { temperature: 0.3, numCtx: 1 } });
    assert.equal("temperature" in calls[0].body, false);
    assert.equal(calls[1].body.temperature, 0.3);
    assert.equal("num_ctx" in calls[1].body, false);
    assert.equal(usages[0].promptTokens, 300);
    assert.equal(usages[0].outputTokens, 20);
  });
});

test("claude passes temperature only when given and reports usage", async () => {
  const reply = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "m",
    content: [{ type: "text", text: answer }],
    stop_reason: "end_turn",
    usage: { input_tokens: 410, output_tokens: 33 },
  };
  await withFetch(reply, async (calls) => {
    const usages = [];
    const p = new ClaudeProvider("k", "claude-haiku-5-5");
    await p.categorize(txs, cats, { onUsage: (u) => usages.push(u) });
    await p.categorize(txs, cats, { sampling: { temperature: 0.2 } });
    assert.equal("temperature" in calls[0].body, false);
    assert.equal(calls[1].body.temperature, 0.2);
    assert.equal(usages[0].promptTokens, 410);
    assert.equal(usages[0].outputTokens, 33);
  });
});
