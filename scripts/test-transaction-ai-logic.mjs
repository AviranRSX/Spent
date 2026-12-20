import assert from "node:assert/strict";
import path from "node:path";
import { registerHooks } from "node:module";
import test from "node:test";
import { rmSync } from "node:fs";
import { createTempDataDir, registerSrcAliases } from "./phone-sync-test-helpers.mjs";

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

// The pipeline tests below open a database: keep it in a temp data dir.
const pipelineDataDir = createTempDataDir("spent-ai-logic-");
registerSrcAliases();
test.after(() => {
  globalThis._db?.close();
  rmSync(pipelineDataDir, { recursive: true, force: true });
});

const transfers = await import("../src/server/lib/transfers.ts");
const sourceTypes = await import("../src/lib/transaction-source-types.ts");

test("classifies bank account import credits as income", () => {
  assert.equal(
    transfers.detectKind("משכורת · המבצע: חברה לדוגמה", "hapoalim_bank_account", 10000),
    "income"
  );
  assert.equal(
    transfers.detectKind("העברת משכורת", "leumi_bank_account", 9000),
    "income"
  );
});

test("classifies bank account credit card settlements as transfers", () => {
  assert.equal(transfers.detectKind("כאל", "hapoalim_bank_account", -1000), "transfer");
  assert.equal(
    transfers.detectKind("ישראכרט בעמ · עבור: מזהה 123456789", "hapoalim_bank_account", -1234.56),
    "transfer"
  );
  assert.equal(
    transfers.detectKind("ל.מאסטרקרד(יש)", "leumi_bank_account", -2345.67),
    "transfer"
  );
  assert.equal(
    transfers.detectKind("כרטיסי אשראי לדוגמה", "leumi_bank_account", -480),
    "transfer"
  );
});

test("parses Ollama JSON object wrappers", async () => {
  const { parseCategorizationResponse } = await import(
    "../src/server/ai/parse-response.ts"
  );
  assert.equal(typeof parseCategorizationResponse, "function");

  assert.deepEqual(
    parseCategorizationResponse(
      JSON.stringify({
        transactions: [
          { index: 0, categoryName: "Groceries", confidence: 6 },
          { index: 1, categoryName: "Pet Supplies", isNew: true, confidence: 4 },
        ],
      }),
      ["Groceries"],
      true
    ),
    [
      {
        index: 0,
        categoryName: "Groceries",
        isNew: false,
        confidence: 6,
      },
      {
        index: 1,
        categoryName: "Pet Supplies",
        isNew: true,
        confidence: 4,
      },
    ]
  );
});

test("parses a single Ollama mapping object", async () => {
  const { parseCategorizationResponse } = await import(
    "../src/server/ai/parse-response.ts"
  );

  assert.deepEqual(
    parseCategorizationResponse(
      JSON.stringify({ index: 0, categoryName: "Groceries", confidence: 6 }),
      ["Groceries"],
      false
    ),
    [
      {
        index: 0,
        categoryName: "Groceries",
        isNew: false,
        confidence: 6,
      },
    ]
  );
});

test("uses deterministic low-memory options for Ollama categorization", async () => {
  const { OllamaProvider } = await import(
    "../src/server/ai/providers/ollama.ts"
  );
  const originalFetch = globalThis.fetch;
  let requestBody;
  let observedPrompt;

  globalThis.fetch = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body));
    return new Response(
      JSON.stringify({
        message: {
          content: JSON.stringify([
            { index: 0, categoryName: "Groceries", confidence: 7 },
          ]),
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  try {
    const provider = new OllamaProvider(
      "http://localhost:11434",
      "qwen3.5:9b"
    );

    await provider.categorize(
      [{ description: "Supermarket", amount: -100, currency: "ILS" }],
      [{ name: "Groceries", description: "Food stores" }],
      {
        matchingHistory: [
          {
            normalizedDescription: "supermarket",
            displayDescription: "Supermarket",
            total: 4,
            categories: [{ categoryName: "Groceries", count: 4 }],
          },
        ],
        onPrompt(observation) {
          observedPrompt = observation;
        },
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(requestBody.think, false);
  assert.deepEqual(requestBody.options, {
    temperature: 0,
    num_ctx: 8192,
  });
  assert.deepEqual(observedPrompt, {
    systemPrompt: requestBody.messages[0].content,
    userPrompt: requestBody.messages[1].content,
  });
});

test("proposal prompt matches main classification behavior", async () => {
  const { buildCategorizationPrompt } = await import(
    "../src/server/ai/prompts.ts"
  );

  const prompt = buildCategorizationPrompt(
    [{ description: "Supermarket", amount: -100, currency: "ILS" }],
    [{ name: "Groceries", description: "Food stores" }],
    true
  );

  assert.match(prompt, /When no existing category is a good fit, propose a new one/);
  assert.match(prompt, /If you propose a new category, add "isNew": true/);
  assert.match(prompt, /Don't over-propose/);
});

test("renders matching history once per normalized description without transaction numbers", async () => {
  const { buildCategorizationPrompt } = await import(
    "../src/server/ai/prompts.ts"
  );

  const prompt = buildCategorizationPrompt(
    [
      { description: "AM:PM", amount: -84.2, currency: "ILS" },
      { description: "am:pm 123", amount: -42.1, currency: "ILS" },
    ],
    [{ name: "Groceries", description: "Food stores" }],
    false,
    [],
    [
      {
        normalizedDescription: "am:pm",
        displayDescription: "AM:PM",
        total: 4,
        categories: [{ categoryName: "Groceries", count: 4 }],
      },
      {
        normalizedDescription: "am:pm",
        displayDescription: "am:pm 123",
        total: 4,
        categories: [{ categoryName: "Groceries", count: 4 }],
      },
    ]
  );

  assert.equal(
    (prompt.match(/Matching description history:/g) ?? []).length,
    1
  );
  assert.equal((prompt.match(/Groceries: 4\. Total: 4\./g) ?? []).length, 1);
  assert.doesNotMatch(prompt, /Transaction 0, "AM:PM"/);
  assert.match(prompt, /0: "AM:PM" \| ILS 84\.20/);
  assert.match(prompt, /1: "am:pm 123" \| ILS 42\.10/);
  assert.match(
    prompt,
    /Matching-description history contains prior categorized transactions/
  );
});

test("classifies imported card transaction providers as card sources", () => {
  assert.equal(
    sourceTypes.getTransactionSourceType("max_bill"),
    "card"
  );
  assert.equal(sourceTypes.getTransactionSourceType("cal_bill"), "card");
  assert.equal(sourceTypes.getTransactionSourceType("isracard_bill"), "card");
  assert.equal(sourceTypes.getTransactionSourceType("hapoalim_bank_account"), "bank");
  assert.equal(sourceTypes.getTransactionSourceType("leumi_bank_account"), "bank");
});

test("labels imported transaction providers by institution name", () => {
  assert.equal(sourceTypes.getTransactionProviderLabel("isracard_bill"), "Isracard");
  assert.equal(sourceTypes.getTransactionProviderLabel("max_bill"), "Max");
  assert.equal(sourceTypes.getTransactionProviderLabel("cal_bill"), "CAL");
  assert.equal(sourceTypes.getTransactionProviderLabel("hapoalim_bank_account"), "Hapoalim");
  assert.equal(sourceTypes.getTransactionProviderLabel("leumi_bank_account"), "Leumi");
  assert.equal(sourceTypes.getTransactionProviderLabel("hapoalim"), null);
});

test("combines category counts across normalized description variants", async () => {
  const { buildDescriptionHistory } = await import(
    "../src/server/sync/description-history.ts"
  );
  const history = buildDescriptionHistory([
    {
      description: " AM:PM  ",
      categoryId: 10,
      categoryName: "Groceries",
      count: 2,
    },
    {
      description: "am:pm 123",
      categoryId: 10,
      categoryName: "Groceries",
      count: 1,
    },
    {
      description: "am:pm",
      categoryId: 11,
      categoryName: "Restaurants",
      count: 1,
    },
  ]).get("am:pm");

  assert.deepEqual(history, {
    normalizedDescription: "am:pm",
    total: 4,
    categories: [
      { categoryId: 10, categoryName: "Groceries", count: 3 },
      { categoryId: 11, categoryName: "Restaurants", count: 1 },
    ],
  });
});

test("uses a unique history winner at exactly five matches", async () => {
  const { decideDescriptionHistory } = await import(
    "../src/server/sync/description-history.ts"
  );

  assert.deepEqual(
    decideDescriptionHistory({
      normalizedDescription: "am:pm",
      total: 5,
      categories: [
        { categoryId: 10, categoryName: "Groceries", count: 3 },
        { categoryId: 11, categoryName: "Restaurants", count: 2 },
      ],
    }),
    {
      route: "database",
      reason: "majority-vote",
      categoryId: 10,
      categoryName: "Groceries",
    }
  );
});

test("routes four history matches to AI", async () => {
  const { decideDescriptionHistory } = await import(
    "../src/server/sync/description-history.ts"
  );

  assert.deepEqual(
    decideDescriptionHistory({
      normalizedDescription: "am:pm",
      total: 4,
      categories: [
        { categoryId: 10, categoryName: "Groceries", count: 3 },
        { categoryId: 11, categoryName: "Restaurants", count: 1 },
      ],
    }),
    {
      route: "ai",
      reason: "below-threshold",
      categoryId: null,
      categoryName: null,
    }
  );
});

test("routes a top-count history tie to AI", async () => {
  const { decideDescriptionHistory } = await import(
    "../src/server/sync/description-history.ts"
  );

  assert.deepEqual(
    decideDescriptionHistory({
      normalizedDescription: "am:pm",
      total: 6,
      categories: [
        { categoryId: 10, categoryName: "Groceries", count: 3 },
        { categoryId: 11, categoryName: "Restaurants", count: 3 },
      ],
    }),
    {
      route: "ai",
      reason: "tied-vote",
      categoryId: null,
      categoryName: null,
    }
  );
});

test("routes an unseen description to AI as no history", async () => {
  const { decideDescriptionHistory } = await import(
    "../src/server/sync/description-history.ts"
  );

  assert.deepEqual(decideDescriptionHistory(null), {
    route: "ai",
    reason: "no-history",
    categoryId: null,
    categoryName: null,
  });
});

test("history query isolates workspace kind and categorized rows", async () => {
  const { default: Database } = await import("better-sqlite3");
  const { queryCategorizedDescriptionCounts } = await import(
    "../src/server/sync/description-history.ts"
  );
  const db = new Database(":memory:");

  try {
    db.exec(`
      CREATE TABLE categories (
        id INTEGER PRIMARY KEY,
        workspace_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        parent_id INTEGER,
        trip_version_of INTEGER
      );
      CREATE TABLE transactions (
        id INTEGER PRIMARY KEY,
        workspace_id INTEGER NOT NULL,
        description TEXT NOT NULL,
        kind TEXT NOT NULL,
        category_id INTEGER
      );
      INSERT INTO categories (id, workspace_id, name, kind) VALUES
        (10, 1, 'Groceries', 'expense'),
        (11, 1, 'Restaurants', 'expense'),
        (12, 1, 'Salary', 'income'),
        (20, 2, 'Workspace Two', 'expense');
      INSERT INTO transactions VALUES
        (1, 1, 'AM:PM', 'expense', 10),
        (2, 1, 'AM:PM', 'expense', 10),
        (3, 1, 'AM:PM', 'expense', NULL),
        (4, 1, 'AM:PM', 'income', 12),
        (5, 2, 'AM:PM', 'expense', 20);
    `);

    assert.deepEqual(queryCategorizedDescriptionCounts(db, 1, "expense"), [
      {
        description: "AM:PM",
        categoryId: 10,
        categoryName: "Groceries",
        count: 2,
      },
    ]);

    db.prepare("UPDATE transactions SET category_id = 11 WHERE id = 2").run();
    assert.deepEqual(queryCategorizedDescriptionCounts(db, 1, "expense"), [
      {
        description: "AM:PM",
        categoryId: 10,
        categoryName: "Groceries",
        count: 1,
      },
      {
        description: "AM:PM",
        categoryId: 11,
        categoryName: "Restaurants",
        count: 1,
      },
    ]);
  } finally {
    db.close();
  }
});

test("history vote counts trip versions as their everyday category", async () => {
  const { default: Database } = await import("better-sqlite3");
  const {
    buildDescriptionHistory,
    decideDescriptionHistory,
    queryCategorizedDescriptionCounts,
  } = await import("../src/server/sync/description-history.ts");
  const db = new Database(":memory:");

  try {
    db.exec(`
      CREATE TABLE categories (
        id INTEGER PRIMARY KEY,
        workspace_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        parent_id INTEGER,
        trip_version_of INTEGER
      );
      CREATE TABLE transactions (
        id INTEGER PRIMARY KEY,
        workspace_id INTEGER NOT NULL,
        description TEXT NOT NULL,
        kind TEXT NOT NULL,
        category_id INTEGER
      );
      INSERT INTO categories (id, workspace_id, name, kind, parent_id, trip_version_of) VALUES
        (1, 1, 'Food', 'expense', NULL, NULL),
        (2, 1, 'Trips & Travel', 'expense', NULL, NULL),
        (10, 1, 'Restaurants', 'expense', 1, NULL),
        (11, 1, 'Trip Restaurants', 'expense', 2, 10),
        (12, 1, 'Groceries', 'expense', 1, NULL),
        (13, 1, 'Trip Groceries', 'expense', 2, 12),
        (14, 1, 'Stale Child', 'expense', 13, NULL),
        (15, 1, 'Cafes', 'expense', 1, NULL),
        (16, 1, 'Trip Cafes', 'expense', 2, NULL);
      INSERT INTO transactions (workspace_id, description, kind, category_id) VALUES
        (1, 'SYNTH BISTRO', 'expense', 10),
        (1, 'SYNTH BISTRO', 'expense', 10),
        (1, 'SYNTH BISTRO', 'expense', 11),
        (1, 'SYNTH BISTRO', 'expense', 11),
        (1, 'SYNTH BISTRO', 'expense', 11),
        (1, 'SYNTH MARKET', 'expense', 13),
        (1, 'SYNTH KIOSK', 'expense', 16);
    `);

    const counts = queryCategorizedDescriptionCounts(db, 1, "expense");
    assert.deepEqual(counts, [
      { description: "SYNTH BISTRO", categoryId: 10, categoryName: "Restaurants", count: 5 },
      // A link whose trip version has children is stale and ignored.
      { description: "SYNTH KIOSK", categoryId: 16, categoryName: "Trip Cafes", count: 1 },
      { description: "SYNTH MARKET", categoryId: 13, categoryName: "Trip Groceries", count: 1 },
    ]);
    const decision = decideDescriptionHistory(
      buildDescriptionHistory(counts).get("synth bistro")
    );
    assert.equal(decision.route, "database");
    assert.equal(decision.categoryId, 10);
  } finally {
    db.close();
  }
});

test("plans memory database and AI routes with unique prompt history", async () => {
  const { planDescriptionHistoryRoutes } = await import(
    "../src/server/sync/description-history.ts"
  );
  const transactions = [
    { id: 1, description: "Known Memory" },
    { id: 2, description: "Five Wins" },
    { id: 3, description: "Four Needs AI" },
    { id: 4, description: "Tie Needs AI" },
    { id: 5, description: "four needs ai 99" },
  ];
  const history = new Map([
    [
      "five wins",
      {
        normalizedDescription: "five wins",
        total: 5,
        categories: [
          { categoryId: 10, categoryName: "Groceries", count: 3 },
          { categoryId: 11, categoryName: "Restaurants", count: 2 },
        ],
      },
    ],
    [
      "four needs ai",
      {
        normalizedDescription: "four needs ai",
        total: 4,
        categories: [
          { categoryId: 10, categoryName: "Groceries", count: 3 },
          { categoryId: 11, categoryName: "Restaurants", count: 1 },
        ],
      },
    ],
    [
      "tie needs ai",
      {
        normalizedDescription: "tie needs ai",
        total: 6,
        categories: [
          { categoryId: 10, categoryName: "Groceries", count: 3 },
          { categoryId: 11, categoryName: "Restaurants", count: 3 },
        ],
      },
    ],
  ]);

  const plan = planDescriptionHistoryRoutes(
    transactions,
    new Set([1]),
    history
  );

  assert.deepEqual(plan.memoryTransactions.map((transaction) => transaction.id), [
    1,
  ]);
  assert.deepEqual(
    plan.databaseTransactions.map(({ transaction, decision }) => ({
      id: transaction.id,
      categoryId: decision.categoryId,
    })),
    [{ id: 2, categoryId: 10 }]
  );
  assert.deepEqual(plan.aiTransactions.map(({ transaction }) => transaction.id), [
    3, 4, 5,
  ]);
  assert.deepEqual(plan.matchingHistory, [
    {
      normalizedDescription: "four needs ai",
      displayDescription: "Four Needs AI",
      total: 4,
      categories: [
        { categoryName: "Groceries", count: 3 },
        { categoryName: "Restaurants", count: 1 },
      ],
    },
    {
      normalizedDescription: "tie needs ai",
      displayDescription: "Tie Needs AI",
      total: 6,
      categories: [
        { categoryName: "Groceries", count: 3 },
        { categoryName: "Restaurants", count: 3 },
      ],
    },
  ]);
});

test("classification report focuses five-plus rows and preserves exact prompts", async () => {
  const { buildClassificationReport, renderClassificationReportMarkdown } =
    await import(
    "../scripts/debug-import-classification.mjs"
    );
  const report = buildClassificationReport({
    generatedAt: "2026-08-01T12:00:00.000Z",
    sourceDatabase: "data/spent.db",
    targetDatabase: "data/personal-dev/spent.db",
    workspace: { id: 21, name: "personal-dev" },
    files: [],
    importTotals: { added: 2, updated: 0, duplicates: 0 },
    importedTransactionIds: [7, 8],
    events: [
      {
        type: "decision",
        transactionId: 7,
        description: "A",
        normalizedDescription: "a",
        kind: "expense",
        historicalMatchCount: 5,
        history: [{ category: "Groceries", count: 5 }],
        route: "database",
        reason: "majority-vote",
        selectedCategory: "Groceries",
      },
      {
        type: "ai-batch",
        kind: "expense",
        transactionIds: [8],
        systemPrompt: "system",
        userPrompt: "exact prompt",
        mappings: [],
        updates: [],
        error: null,
      },
    ],
    aiWarning: null,
  });

  assert.equal(report.newRowDecisions.length, 1);
  assert.equal(report.fivePlusRows.length, 1);
  assert.equal(report.fivePlusRows[0].transactionId, 7);
  assert.equal(report.aiBatches[0].userPrompt, "exact prompt");
  const markdown = renderClassificationReportMarkdown(report);
  assert.match(markdown, /A \| a \| 5 \| Groceries: 5 \| database/);
  assert.match(markdown, /## AI Batch 1/);
  assert.match(markdown, /exact prompt/);
});

test("loads the migration runner under the ESM diagnostic runtime", async () => {
  const { runMigrations } = await import("../src/server/db/migrate.ts");
  assert.equal(typeof runMigrations, "function");
});

test("builds exact replay targets for duplicate sequences in each file", async () => {
  const { buildReplayTargets } = await import(
    "../scripts/debug-import-classification.mjs"
  );

  assert.deepEqual(
    buildReplayTargets([
      {
        fileName: "first.xlsx",
        rows: [
          { dedupHash: "same", duplicate: true },
          { dedupHash: "same", duplicate: true },
          { dedupHash: "new", duplicate: false },
        ],
      },
      {
        fileName: "second.xlsx",
        rows: [{ dedupHash: "same", duplicate: true }],
      },
    ]),
    [
      { dedupHash: "same", dedupSequence: 0 },
      { dedupHash: "same", dedupSequence: 1 },
      { dedupHash: "same", dedupSequence: 0 },
    ]
  );
});

const SAMPLE_TRANSACTIONS = [
  { description: "Supermarket", amount: -100, currency: "ILS" },
];
const SAMPLE_CATEGORIES = [{ name: "Groceries", description: "Food stores" }];

async function withMockedFetch(handler, run) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("keeps a stored cloud model only while it is still offered", async () => {
  const { CLAUDE_MODELS, DEFAULT_CLAUDE_MODEL, resolveCloudModel } =
    await import("../src/lib/ai-models.ts");

  assert.equal(DEFAULT_CLAUDE_MODEL, "claude-haiku-5-5");
  assert.equal(
    resolveCloudModel(CLAUDE_MODELS, "claude-haiku-4-5", DEFAULT_CLAUDE_MODEL),
    "claude-haiku-4-5"
  );
  assert.equal(
    resolveCloudModel(CLAUDE_MODELS, "retired-model", DEFAULT_CLAUDE_MODEL),
    DEFAULT_CLAUDE_MODEL
  );
  assert.equal(
    resolveCloudModel(CLAUDE_MODELS, null, DEFAULT_CLAUDE_MODEL),
    DEFAULT_CLAUDE_MODEL
  );
});

test("calls OpenAI gpt-6-luna with reasoning off and strict JSON output", async () => {
  const { OpenAIProvider } = await import("../src/server/ai/providers/openai.ts");
  let requestUrl;
  let requestInit;

  const mappings = await withMockedFetch(
    async (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return jsonResponse({
        status: "completed",
        output: [
          { type: "reasoning", summary: [] },
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: JSON.stringify({
                  results: [
                    { index: 0, categoryName: "Groceries", isNew: false, confidence: 7 },
                  ],
                }),
              },
            ],
          },
        ],
      });
    },
    () =>
      new OpenAIProvider("sk-test-key", "gpt-6-luna").categorize(
        SAMPLE_TRANSACTIONS,
        SAMPLE_CATEGORIES
      )
  );

  const body = JSON.parse(String(requestInit.body));
  assert.equal(requestUrl, "https://api.openai.com/v1/responses");
  assert.equal(requestInit.headers.Authorization, "Bearer sk-test-key");
  assert.equal(body.model, "gpt-6-luna");
  assert.deepEqual(body.reasoning, { effort: "none" });
  assert.equal(body.store, false);
  assert.equal(body.temperature, undefined);
  assert.equal(body.text.format.type, "json_schema");
  assert.equal(body.text.format.strict, true);
  assert.equal(body.text.format.schema.additionalProperties, false);
  assert.deepEqual(mappings, [
    { index: 0, categoryName: "Groceries", isNew: false, confidence: 7 },
  ]);
});

test("reports OpenAI HTTP errors with their status code", async () => {
  const { OpenAIProvider } = await import("../src/server/ai/providers/openai.ts");

  await withMockedFetch(
    async () => jsonResponse({ error: { message: "Incorrect API key provided" } }, 401),
    () =>
      assert.rejects(
        new OpenAIProvider("sk-bad").categorize(SAMPLE_TRANSACTIONS, SAMPLE_CATEGORIES),
        /\(401\): Incorrect API key provided/
      )
  );
});

test("rejects truncated OpenAI responses instead of parsing partial JSON", async () => {
  const { OpenAIProvider } = await import("../src/server/ai/providers/openai.ts");

  await withMockedFetch(
    async () =>
      jsonResponse({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [],
      }),
    () =>
      assert.rejects(
        new OpenAIProvider("sk-test").categorize(SAMPLE_TRANSACTIONS, SAMPLE_CATEGORIES),
        /incomplete: max_output_tokens/
      )
  );
});

function claudeMessage(content) {
  return jsonResponse({
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content,
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 10 },
  });
}

test("calls Claude Haiku 5.5 with thinking turned off", async () => {
  const { ClaudeProvider } = await import("../src/server/ai/providers/claude.ts");
  let body;

  const mappings = await withMockedFetch(
    async (_input, init) => {
      body = JSON.parse(String(init.body));
      return claudeMessage([
        {
          type: "text",
          text: JSON.stringify([{ index: 0, categoryName: "Groceries", confidence: 6 }]),
        },
      ]);
    },
    () =>
      new ClaudeProvider("sk-ant-test", "claude-haiku-5-5").categorize(
        SAMPLE_TRANSACTIONS,
        SAMPLE_CATEGORIES
      )
  );

  assert.equal(body.model, "claude-haiku-5-5");
  assert.deepEqual(body.thinking, { type: "disabled" });
  assert.equal(body.temperature, undefined);
  assert.deepEqual(mappings, [
    { index: 0, categoryName: "Groceries", isNew: false, confidence: 6 },
  ]);
});

test("leaves thinking unset for Claude Haiku 4.5, which only thinks when asked", async () => {
  const { ClaudeProvider } = await import("../src/server/ai/providers/claude.ts");
  let body;

  await withMockedFetch(
    async (_input, init) => {
      body = JSON.parse(String(init.body));
      return claudeMessage([{ type: "text", text: "[]" }]);
    },
    () =>
      new ClaudeProvider("sk-ant-test", "claude-haiku-4-5").categorize(
        SAMPLE_TRANSACTIONS,
        SAMPLE_CATEGORIES
      )
  );

  assert.equal(body.model, "claude-haiku-4-5");
  assert.equal(body.thinking, undefined);
});

// Benchmark-only options on categorizeWorkspaceTransactions. Synthetic rows only.
async function pipelineFixture(name) {
  const { getDb } = await import("../src/server/db/index.ts");
  const { createWorkspace } = await import("../src/server/db/queries/workspaces.ts");
  const { getCategoryByName } = await import("../src/server/db/queries/categories.ts");
  const db = getDb();
  const ws = createWorkspace(name);
  const syncRunId = db
    .prepare(
      `INSERT INTO sync_runs (workspace_id, provider, started_at, status, scrape_from_date)
       VALUES (?, 'max_bill', '2026-01-01', 'completed', '2026-01-01')`
    )
    .run(ws.id).lastInsertRowid;
  const insert = db.prepare(
    `INSERT INTO transactions
       (workspace_id, account_number, date, processed_date, original_amount,
        original_currency, charged_amount, description, type, status,
        provider, sync_run_id, dedup_hash, kind)
     VALUES (?, 'demo-card', ?, ?, ?, 'ILS', ?, ?, 'normal', 'completed', 'max_bill', ?, ?, 'expense')`
  );
  const seed = (rows) =>
    rows.map((r, i) =>
      Number(
        insert.run(ws.id, r.date, r.date, r.amount, r.amount, r.description, syncRunId, `${name}-${i}`)
          .lastInsertRowid
      )
    );
  const row = (id) =>
    db
      .prepare(
        "SELECT category_id AS cat, ai_confidence AS conf, needs_review AS review FROM transactions WHERE id = ?"
      )
      .get(id);
  const category = (catName) => getCategoryByName(ws.id, catName, "expense").id;
  return { ws, seed, row, category };
}

function fakeProvider(answers, calls = []) {
  return {
    async categorize(transactions, categories, options) {
      calls.push({ transactions, categories, options });
      return transactions.map((t, index) => ({ index, ...answers(t) }));
    },
  };
}

test("default options keep needsReview at LOW_CONFIDENCE_MAX", async () => {
  const { categorizeWorkspaceTransactions } = await import("../src/server/sync/categorization.ts");
  const { setGlobalSetting, deleteGlobalSetting } = await import("../src/server/db/queries/settings.ts");
  const { LOW_CONFIDENCE_MAX } = await import("../src/lib/transaction-review-filter.ts");
  const { ws, seed, row, category } = await pipelineFixture("Default review test");
  const [atMax, aboveMax, missing] = seed([
    { date: "2026-05-01", amount: -21, description: "Synthetic Market One" },
    { date: "2026-05-02", amount: -22, description: "Synthetic Market Two" },
    { date: "2026-05-03", amount: -23, description: "Synthetic Market Three" },
  ]);
  const confidence = {
    "Synthetic Market One": LOW_CONFIDENCE_MAX,
    "Synthetic Market Two": LOW_CONFIDENCE_MAX + 1,
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/tags")) {
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    }
    const body = JSON.parse(String(init.body));
    const lines = body.messages[1].content;
    const mappings = Object.keys({ ...confidence, "Synthetic Market Three": null }).map((d) => ({
      index: Number(new RegExp(`(\\d+): [^\\n]*${d}`).exec(lines)[1]),
      categoryName: "Groceries",
      ...(confidence[d] == null ? {} : { confidence: confidence[d] }),
    }));
    return new Response(JSON.stringify({ message: { content: JSON.stringify(mappings) } }), { status: 200 });
  };
  setGlobalSetting("ai_provider", "ollama");
  setGlobalSetting("ai_ollama_url", "http://127.0.0.1:9");
  try {
    const result = await categorizeWorkspaceTransactions(ws.id, "Default review test");
    assert.equal(result.aiWarning, null);
  } finally {
    globalThis.fetch = originalFetch;
    deleteGlobalSetting("ai_provider");
    deleteGlobalSetting("ai_ollama_url");
  }
  const groceries = category("Groceries");
  assert.deepEqual(row(atMax), { cat: groceries, conf: LOW_CONFIDENCE_MAX, review: 1 });
  assert.deepEqual(row(aboveMax), { cat: groceries, conf: LOW_CONFIDENCE_MAX + 1, review: 0 });
  assert.deepEqual(row(missing), { cat: groceries, conf: null, review: 1 });
});

test("a review policy decides needsReview", async () => {
  const { categorizeWorkspaceTransactions } = await import("../src/server/sync/categorization.ts");
  const { ws, seed, row, category } = await pipelineFixture("Review policy test");
  const [grocery, restaurant] = seed([
    { date: "2026-05-01", amount: -31, description: "Synthetic Grocer" },
    { date: "2026-05-02", amount: -32, description: "Synthetic Eatery" },
  ]);
  const seen = [];
  const provider = fakeProvider((t) =>
    t.description === "Synthetic Grocer"
      ? { categoryName: "Groceries", confidence: 2 }
      : { categoryName: "Restaurants", confidence: 7 }
  );
  await categorizeWorkspaceTransactions(ws.id, "Review policy test", undefined, undefined, {
    aiProvider: provider,
    reviewPolicy: (categoryName, confidence) => {
      seen.push([categoryName, confidence]);
      return categoryName === "Restaurants";
    },
  });
  // The policy overrides the global threshold both ways.
  assert.deepEqual(row(grocery), { cat: category("Groceries"), conf: 2, review: 0 });
  assert.deepEqual(row(restaurant), { cat: category("Restaurants"), conf: 7, review: 1 });
  assert.deepEqual(seen.sort(), [["Groceries", 2], ["Restaurants", 7]]);
});

test("an injected provider is used and a null confidence is reviewed", async () => {
  const { categorizeWorkspaceTransactions } = await import("../src/server/sync/categorization.ts");
  const { setGlobalSetting, deleteGlobalSetting } = await import("../src/server/db/queries/settings.ts");
  const { ws, seed, row, category } = await pipelineFixture("Injected provider test");
  const [noConfidence, confident] = seed([
    { date: "2026-05-01", amount: -41, description: "Synthetic Kiosk" },
    { date: "2026-05-02", amount: -42, description: "Synthetic Bakery" },
  ]);
  const calls = [];
  const provider = fakeProvider(
    (t) =>
      t.description === "Synthetic Kiosk"
        ? { categoryName: "Groceries" }
        : { categoryName: "Groceries", confidence: 6 },
    calls
  );
  // No provider is configured: only the injected one can answer.
  setGlobalSetting("ai_provider", "none");
  try {
    const result = await categorizeWorkspaceTransactions(ws.id, "Injected provider test", undefined, undefined, {
      aiProvider: provider,
      reviewPolicy: () => false,
    });
    assert.equal(result.aiWarning, null);
  } finally {
    deleteGlobalSetting("ai_provider");
  }
  assert.equal(calls.length, 1);
  const groceries = category("Groceries");
  // A missing confidence is always reviewed, whatever the policy says.
  assert.deepEqual(row(noConfidence), { cat: groceries, conf: null, review: 1 });
  assert.deepEqual(row(confident), { cat: groceries, conf: 6, review: 0 });
});

test("a prompt variant reaches the prompt builder", async () => {
  const { categorizeWorkspaceTransactions } = await import("../src/server/sync/categorization.ts");
  const { VARIANTS } = await import("../src/server/ai/prompt-variants.ts");
  const { buildCategorizationPrompt } = await import("../src/server/ai/prompts.ts");
  const prompts = new Map();
  for (const variantId of [null, "V0", "V2", "V7"]) {
    const name = `Prompt variant test ${variantId ?? "none"}`;
    const { ws, seed } = await pipelineFixture(name);
    seed([
      { date: "2026-05-01", amount: -51, description: "Synthetic Florist" },
      { date: "2026-05-02", amount: 12, description: "Synthetic Florist Refund" },
    ]);
    const calls = [];
    const provider = fakeProvider(() => ({ categoryName: "Groceries", confidence: 6 }), calls);
    await categorizeWorkspaceTransactions(ws.id, name, undefined, undefined, {
      aiProvider: provider,
      ...(variantId ? { promptVariant: VARIANTS[variantId] } : {}),
    });
    assert.equal(calls.length, 1);
    const { transactions, categories, options } = calls[0];
    prompts.set(
      variantId,
      buildCategorizationPrompt(
        transactions,
        categories,
        false,
        options.pastCorrections,
        options.matchingHistory,
        options.variant
      )
    );
    if (!variantId) {
      // Production sends the variant the v2 benchmark chose (V1+V4+V8).
      const { PRODUCTION_PROMPT_VARIANT } = await import("../src/server/ai/prompt-variants.ts");
      assert.deepEqual(options.variant, {
        render: PRODUCTION_PROMPT_VARIANT.render,
        confidenceRubric: PRODUCTION_PROMPT_VARIANT.confidenceRubric,
      });
      assert.equal(options.variant.render.dedupeSegments, true);
      assert.equal(options.variant.render.includeDetails, true);
      assert.ok(calls[0].categories.length > 0);
    }
  }
  assert.match(prompts.get("V2"), /51\.00 ILS \(purchase\)/);
  assert.match(prompts.get("V2"), /12\.00 ILS \(refund\)/);
  assert.doesNotMatch(prompts.get(null), /\(purchase\)/);
  assert.match(prompts.get("V7"), /A generic description with no details: at most 3\./);
});

test("a cross-kind variant offers signed leaves of the other kind and flips the row", async () => {
  const { categorizeWorkspaceTransactions } = await import("../src/server/sync/categorization.ts");
  const { VARIANTS } = await import("../src/server/ai/prompt-variants.ts");
  const { getDb } = await import("../src/server/db/index.ts");
  const { getAllCategories } = await import("../src/server/db/queries/categories.ts");
  const { ws, seed, row } = await pipelineFixture("Cross-kind variant test");
  const signedIncome = getAllCategories(ws.id, "income")[0];
  getDb().prepare("UPDATE categories SET signed = 1 WHERE id = ?").run(signedIncome.id);
  const [txn] = seed([{ date: "2026-05-01", amount: -61, description: "Synthetic Landlord" }]);
  const calls = [];
  const provider = fakeProvider(() => ({ categoryName: signedIncome.name, confidence: 7 }), calls);
  await categorizeWorkspaceTransactions(ws.id, "Cross-kind variant test", undefined, undefined, {
    aiProvider: provider,
    promptVariant: VARIANTS.V8,
  });
  assert.ok(calls[0].categories.some((c) => c.name === signedIncome.name));
  assert.deepEqual(row(txn), { cat: signedIncome.id, conf: 7, review: 0 });
  const { kind } = getDb().prepare("SELECT kind FROM transactions WHERE id = ?").get(txn);
  assert.equal(kind, "income");
});
