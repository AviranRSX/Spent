// Samples GPU memory (nvidia-smi), free RAM and Ollama offload state for the
// categorization benchmark. Never throws: a missing or failing nvidia-smi gives
// null VRAM fields, an unreachable Ollama gives offloaded null.
import { execFile, execFileSync } from "node:child_process";
import os from "node:os";

const NVIDIA_SMI_ARGS = [
  "--query-gpu=memory.used,memory.total",
  "--format=csv,noheader,nounits",
];
const PROBE_TIMEOUT_MS = 5_000;
const FETCH_TIMEOUT_MS = 2_000;

/** Parses the first GPU line of nvidia-smi CSV output. Null when it does not parse. */
export function parseNvidiaSmi(stdout) {
  const line = String(stdout).split(/\r?\n/).find((l) => l.trim() !== "");
  if (!line) return null;
  const parts = line.split(",").map((p) => Number(p.trim()));
  if (parts.length < 2 || !parts.every((n) => Number.isFinite(n))) return null;
  return { usedMb: parts[0], totalMb: parts[1] };
}

function probeGpu(command) {
  try {
    const stdout = execFileSync(command, NVIDIA_SMI_ARGS, {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    return parseNvidiaSmi(stdout) !== null;
  } catch {
    return false;
  }
}

function readGpu(command) {
  return new Promise((resolve) => {
    try {
      execFile(
        command,
        NVIDIA_SMI_ARGS,
        { encoding: "utf8", timeout: PROBE_TIMEOUT_MS, windowsHide: true },
        (error, stdout) => resolve(error ? null : parseNvidiaSmi(stdout)),
      );
    } catch {
      resolve(null);
    }
  });
}

async function readOffloaded(ollamaUrl, model) {
  try {
    const response = await fetch(`${ollamaUrl.replace(/\/+$/, "")}/api/ps`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = await response.json();
    const entry = (body?.models ?? []).find((m) => m?.name === model || m?.model === model);
    if (!entry || typeof entry.size !== "number" || typeof entry.size_vram !== "number") {
      return null;
    }
    return entry.size_vram < entry.size;
  } catch {
    return null;
  }
}

/**
 * Starts sampling every intervalMs; the first sample is taken right away.
 * hasGpu is fixed by a synchronous nvidia-smi probe at start, so it is
 * correct as soon as startSampler returns. Without a GPU, later samples skip
 * nvidia-smi. Timers are unref'd, so the sampler never keeps the process alive.
 */
export function startSampler({
  intervalMs,
  ollamaUrl,
  model,
  onSample,
  command = "nvidia-smi",
}) {
  const hasGpu = probeGpu(command);
  let stopped = false;
  let running = false;

  // `measuredAt` is when the measurement started; `at` when it finished. A
  // caller that changed the model's configuration drops samples whose
  // measurement started before the change.
  async function measure() {
    const measuredAt = new Date().toISOString();
    const [gpu, offloaded] = await Promise.all([
      hasGpu ? readGpu(command) : Promise.resolve(null),
      readOffloaded(ollamaUrl, model),
    ]);
    return {
      at: new Date().toISOString(),
      measuredAt,
      vramUsedMb: gpu ? gpu.usedMb : null,
      vramTotalMb: gpu ? gpu.totalMb : null,
      freeRamMb: Math.round(os.freemem() / (1024 * 1024)),
      offloaded,
    };
  }

  function deliver(sample) {
    try {
      onSample(sample);
    } catch (error) {
      console.error("resource sampler: onSample threw", error);
    }
  }

  async function tick() {
    if (stopped || running) return;
    running = true;
    try {
      const sample = await measure();
      if (!stopped) deliver(sample);
    } finally {
      running = false;
    }
  }

  const first = setTimeout(tick, 0);
  first.unref?.();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();

  return {
    hasGpu,
    /** Takes one sample now, outside the interval, and delivers it like the others. */
    async sampleNow() {
      const sample = await measure();
      if (!stopped) deliver(sample);
      return sample;
    },
    stop() {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
