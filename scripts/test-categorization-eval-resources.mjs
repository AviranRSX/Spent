import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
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

const { breaches, stepDown, DEFAULT_LIMITS } = await import(
  "../src/lib/categorization-eval/resource-guard.ts"
);
const { startSampler, parseNvidiaSmi } = await import(
  "./eval/resource-sampler.mjs"
);

function sample(overrides = {}) {
  return {
    at: "2026-01-01T00:00:00.000Z",
    vramUsedMb: 1000,
    vramTotalMb: 24576,
    freeRamMb: 32000,
    offloaded: false,
    ...overrides,
  };
}

test("DEFAULT_LIMITS match the spec", () => {
  assert.deepEqual(DEFAULT_LIMITS, { vramFraction: 0.95, minFreeRamMb: 8192 });
});

test("breaches flags vram above 95%", () => {
  assert.deepEqual(
    breaches(sample({ vramUsedMb: 23500, vramTotalMb: 24576 }), DEFAULT_LIMITS),
    ["vram"],
  );
});

test("breaches flags low free RAM", () => {
  assert.deepEqual(breaches(sample({ freeRamMb: 4000 }), DEFAULT_LIMITS), ["ram"]);
});

test("breaches flags offload", () => {
  assert.deepEqual(breaches(sample({ offloaded: true }), DEFAULT_LIMITS), ["offload"]);
});

test("breaches is empty with null GPU fields and enough RAM", () => {
  assert.deepEqual(
    breaches(
      sample({ vramUsedMb: null, vramTotalMb: null, offloaded: null }),
      DEFAULT_LIMITS,
    ),
    [],
  );
});

test("breaches returns codes in order offload, vram, ram", () => {
  assert.deepEqual(
    breaches(
      sample({ offloaded: true, vramUsedMb: 24000, vramTotalMb: 24576, freeRamMb: 100 }),
      DEFAULT_LIMITS,
    ),
    ["offload", "vram", "ram"],
  );
});

test("breaches ignores vram when total is zero", () => {
  assert.deepEqual(breaches(sample({ vramUsedMb: 10, vramTotalMb: 0 }), DEFAULT_LIMITS), []);
});

test("stepDown halves numCtx, then steps batchSize", () => {
  let cfg = { numCtx: 32768, batchSize: 50, k: 5 };
  cfg = stepDown(cfg, 6000);
  assert.deepEqual(cfg, { numCtx: 16384, batchSize: 50, k: 5 });
  cfg = stepDown(cfg, 6000);
  assert.deepEqual(cfg, { numCtx: 8192, batchSize: 50, k: 5 });
  cfg = stepDown(cfg, 6000);
  assert.deepEqual(cfg, { numCtx: 8192, batchSize: 25, k: 5 });
});

test("stepDown walks batchSize then k to the end", () => {
  let cfg = { numCtx: 4096, batchSize: 25, k: 20 };
  const seen = [];
  for (;;) {
    const next = stepDown(cfg, 100);
    if (next === null) break;
    seen.push([next.batchSize, next.k]);
    cfg = next;
  }
  assert.deepEqual(seen, [
    [10, 20],
    [5, 20],
    [1, 20],
    [1, 10],
    [1, 5],
    [1, 3],
    [1, 0],
  ]);
});

test("stepDown never halves numCtx below 4096", () => {
  assert.deepEqual(stepDown({ numCtx: 6000, batchSize: 50, k: 5 }, 100), {
    numCtx: 6000,
    batchSize: 25,
    k: 5,
  });
});

test("stepDown halves a non power of two numCtx anyway", () => {
  assert.deepEqual(stepDown({ numCtx: 12000, batchSize: 50, k: 5 }, 100), {
    numCtx: 6000,
    batchSize: 50,
    k: 5,
  });
});

test("stepDown moves an off-list batchSize to the next lower step", () => {
  assert.deepEqual(stepDown({ numCtx: 4096, batchSize: 40, k: 5 }, 100), {
    numCtx: 4096,
    batchSize: 25,
    k: 5,
  });
});

test("stepDown returns null when nothing is left", () => {
  assert.equal(stepDown({ numCtx: 4096, batchSize: 1, k: 0 }, 6000), null);
});

test("parseNvidiaSmi reads the first GPU and rejects garbage", () => {
  assert.deepEqual(parseNvidiaSmi("2450, 24576\r\n"), { usedMb: 2450, totalMb: 24576 });
  assert.equal(parseNvidiaSmi("NVIDIA-SMI has failed"), null);
  assert.equal(parseNvidiaSmi(""), null);
});

function stubFetch(models) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/api\/ps$/);
    return new Response(JSON.stringify({ models }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return () => {
    globalThis.fetch = original;
  };
}

function firstSample(options) {
  return new Promise((resolve, reject) => {
    let sampler;
    try {
      sampler = startSampler({
        intervalMs: 50,
        ollamaUrl: "http://127.0.0.1:11434",
        model: "test-model:1b",
        ...options,
        onSample: (s) => {
          sampler.stop();
          resolve({ sample: s, hasGpu: sampler.hasGpu });
        },
      });
    } catch (error) {
      reject(error);
    }
  });
}

test("sampler without nvidia-smi on PATH yields null vram and hasGpu false", async () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "spent-empty-path-"));
  const originalPath = process.env.PATH;
  const restore = stubFetch([
    { name: "test-model:1b", model: "test-model:1b", size: 100, size_vram: 100 },
  ]);
  process.env.PATH = emptyDir;
  try {
    const { sample: s, hasGpu } = await firstSample({});
    assert.equal(hasGpu, false);
    assert.equal(s.vramUsedMb, null);
    assert.equal(s.vramTotalMb, null);
    assert.equal(s.offloaded, false);
    assert.equal(typeof s.freeRamMb, "number");
    assert.ok(s.freeRamMb > 0);
    assert.ok(!Number.isNaN(Date.parse(s.at)));
  } finally {
    process.env.PATH = originalPath;
    restore();
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("sampler with a missing command yields null vram and hasGpu false", async () => {
  const restore = stubFetch([
    { name: "test-model:1b", model: "test-model:1b", size: 200, size_vram: 100 },
  ]);
  try {
    const { sample: s, hasGpu } = await firstSample({
      command: "spent-no-such-command-xyz",
    });
    assert.equal(hasGpu, false);
    assert.equal(s.vramUsedMb, null);
    assert.equal(s.vramTotalMb, null);
    assert.equal(s.offloaded, true);
  } finally {
    restore();
  }
});

test("sampler gives offloaded null when the model is not loaded or fetch fails", async () => {
  let restore = stubFetch([{ name: "other:7b", model: "other:7b", size: 1, size_vram: 0 }]);
  try {
    const { sample: s } = await firstSample({ command: "spent-no-such-command-xyz" });
    assert.equal(s.offloaded, null);
  } finally {
    restore();
  }
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("connection refused");
  };
  try {
    const { sample: s } = await firstSample({ command: "spent-no-such-command-xyz" });
    assert.equal(s.offloaded, null);
  } finally {
    globalThis.fetch = original;
  }
});

test("sampler keeps sampling on the interval until stop", async () => {
  const restore = stubFetch([]);
  try {
    const count = await new Promise((resolve) => {
      let n = 0;
      const sampler = startSampler({
        intervalMs: 20,
        ollamaUrl: "http://127.0.0.1:11434",
        model: "test-model:1b",
        command: "spent-no-such-command-xyz",
        onSample: () => {
          n += 1;
          if (n === 3) {
            sampler.stop();
            setTimeout(() => resolve(n), 100);
          }
        },
      });
    });
    assert.equal(count, 3);
  } finally {
    restore();
  }
});
