// Model, prompt variant and gold set construction shared by the eval CLIs
// (eval-categorization, eval-replay). `m` is the CLI's loaded src modules and
// `fromSrc` maps a path under src/ to an import URL; neither is imported here,
// so this file loads before the loader hooks exist.
import { readCardSample, readJsonIfExists, UsageError } from "./cli-support.mjs";

export const BANK_PROVIDERS = ["hapoalim_bank_account", "leumi_bank_account"];

/** Ollama by default; a cloud provider only with an explicit --provider and its key in the environment. */
export async function buildProvider(args, m, fromSrc) {
  const settings = m.getAISettings();
  const id = args.provider ?? settings.aiProvider;
  if (!args.provider && id !== "ollama") {
    throw new UsageError(
      id === "none"
        ? "No AI provider is configured. Pass --provider."
        : `The configured provider is ${id}, a cloud API. Pass --provider ${id} to send rows off this machine.`
    );
  }
  if (id === "ollama") {
    const url = (args.ollamaUrl ?? settings.ollamaUrl).replace(/\/+$/, "");
    const model = args.model ?? settings.ollamaModel;
    return { id, model, url, provider: new m.OllamaProvider(url, model) };
  }
  const cloud = {
    claude: { env: "ANTHROPIC_API_KEY", file: "server/ai/providers/claude.ts", cls: "ClaudeProvider", model: settings.claudeModel },
    openai: { env: "OPENAI_API_KEY", file: "server/ai/providers/openai.ts", cls: "OpenAIProvider", model: settings.openaiModel },
  }[id];
  if (!cloud) throw new UsageError(`Unknown provider: ${id}`);
  const key = process.env[cloud.env];
  if (!key) throw new UsageError(`--provider ${id} needs the ${cloud.env} environment variable.`);
  console.error(`Notice: ${id} is a cloud provider; gold rows are sent off this machine.`);
  const model = args.model ?? cloud.model;
  const mod = await import(fromSrc(cloud.file));
  return { id, model, url: null, provider: new mod[cloud.cls](key, model) };
}

/** One prompt variant by id (`V1+V4+V8`), with V4 conventions loaded and `--k` applied. */
export function buildVariant(id, args, m) {
  let variant;
  try {
    variant = m.combineVariants(id.split("+"));
  } catch (error) {
    throw new UsageError(error.message);
  }
  if (variant.requiresConventions) {
    const conventions = readJsonIfExists(args.conventionsFile);
    if (!conventions) {
      throw new UsageError(
        args.gold === "v2" ? `V4 with --gold v2 needs ${args.conventionsFile}` : "V4 needs data/eval/conventions.json"
      );
    }
    variant.categoryDescriptionOverrides = conventions;
  }
  if (variant.examples && args.k !== null) variant.examples = args.k > 0 ? { k: args.k } : null;
  return variant;
}

// v1: completed bank rows up to --until. v2 adds the card sample by id, with
// its sampling weights; both exclusion lists apply to both parts.
export function loadGold(args, m, workspaceId, excludeIds) {
  const bank = m.loadGoldSet({ workspaceId, until: args.until, providers: BANK_PROVIDERS, excludeIds });
  if (args.gold !== "v2") return bank;
  const sample = readCardSample(args.cardSampleFile);
  const card = m.loadGoldSet({ workspaceId, until: args.until, providers: [], excludeIds, ids: sample.ids, meta: sample.meta });
  const seen = new Set(bank.rows.map((r) => r.id));
  return {
    rows: [...bank.rows, ...card.rows.filter((r) => !seen.has(r.id))].sort((a, b) => a.id - b.id),
    excludedNaturalTransfer: bank.excludedNaturalTransfer + card.excludedNaturalTransfer,
  };
}
