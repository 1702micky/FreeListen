"use strict";

const MARKER = "FREELISTEN-PROGRESS";
const LINE_LIMIT = 512;
const STALE_SPEED_MS = 6000;
const PROGRESS_OPTIONS = {
  progress: true,
  newline: true,
  progressDelta: 0.8,
  progressTemplate: [
    "download:" + MARKER + "|d|%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s",
    "postprocess:" + MARKER + "|p|%(progress.status)s",
  ],
};

function number(value, max) {
  if (typeof value !== "string" || value.length > 32 || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= max ? n : null;
}

function readProgressLine(line) {
  if (line.length > LINE_LIMIT || !line.startsWith(MARKER + "|")) return null;
  const [, kind, state, ...fields] = line.split("|");
  if (kind === "p" && !fields.length && ["started", "processing", "finished"].includes(state)) {
    return { phase: "converting", percent: null, percentEstimated: false, bytesPerSecond: null };
  }
  if (kind !== "d" || fields.length !== 4) return null;
  if (state === "finished") return { phase: "converting", percent: null, percentEstimated: false, bytesPerSecond: null };
  if (state !== "downloading") return null;
  const maxBytes = 2 ** 46;
  const downloaded = number(fields[0], maxBytes), total = number(fields[1], maxBytes), estimated = number(fields[2], maxBytes);
  const denominator = total || estimated || null;
  const percent = denominator && downloaded !== null ? Math.min(99.9, Math.round(downloaded / denominator * 1000) / 10) : null;
  return { phase: "downloading", percent, percentEstimated: percent !== null && !total, bytesPerSecond: number(fields[3], 2 ** 38) };
}

// Each child stream gets a separate bounded line reader (arbitrary chunk
// boundaries are allowed). Once a line is overlong discard it until CR/LF.
function progressReader(onProgress) {
  let partial = "", discarding = false;
  function feed(chunk) {
    for (const piece of String(chunk).split(/([\r\n])/)) {
      if (piece === "\n" || piece === "\r") {
        if (!discarding && partial) {
          const progress = readProgressLine(partial);
          if (progress) onProgress(progress);
        }
        partial = "";
        discarding = false;
      } else if (!discarding) {
        if (partial.length + piece.length <= LINE_LIMIT) partial += piece;
        else { partial = ""; discarding = true; }
      }
    }
  }
  return feed;
}

function makeTransfer(provider, pageUrl = null, now = Date.now) {
  let current = { provider, pageUrl, phase: "searching", percent: null, percentEstimated: false, bytesPerSecond: null };
  let at = now();
  const order = ["searching", "downloading", "converting", "tagging"];
  return {
    accept(update) {
      // stdout/stderr callbacks can interleave; don't revert from postprocess.
      if (order.indexOf(update.phase) < order.indexOf(current.phase)) return;
      current = { provider, pageUrl, ...update };
      at = now();
    },
    tagging() {
      this.accept({ phase: "tagging", percent: null, percentEstimated: false, bytesPerSecond: null });
    },
    snapshot() {
      const bytesPerSecond = now() - at <= STALE_SPEED_MS ? current.bytesPerSecond : null;
      return { ...current, bytesPerSecond };
    },
  };
}

function providerFor(selected, configured) {
  if (selected) return selected.startsWith("https://soundcloud.com/") ? "soundcloud" : "youtube";
  return configured === "soundcloud" ? "soundcloud" : "youtube";
}

async function runTransfer(extractor, target, flags, options, onProgress) {
  // Existing test adapters and fallback extractors may only provide a function.
  if (typeof extractor.exec !== "function") return extractor(target, flags, options);
  const child = extractor.exec(target, { ...flags, ...PROGRESS_OPTIONS }, options);
  const stdout = progressReader(onProgress), stderr = progressReader(onProgress);
  child.stdout?.on("data", stdout);
  child.stderr?.on("data", stderr);
  try {
    return await child;
  } finally {
    child.stdout?.removeListener("data", stdout);
    child.stderr?.removeListener("data", stderr);
  }
}

module.exports = { makeTransfer, providerFor, runTransfer, readProgressLine, progressReader };
