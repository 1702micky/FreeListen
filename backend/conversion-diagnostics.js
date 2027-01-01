// Read-only diagnostics for a missing local conversion output. Never expose
// names, paths, URLs or arbitrary filename extensions in Activity or logs.
const KNOWN_FORMATS = ["mp3", "flac", "opus", "m4a", "wav", "aac", "ogg", "webm", "mp4", "mka"];
const OUTPUT_FORMATS = ["mp3", "flac", "opus", "m4a"];

function missingOutputMessage(entries, expected) {
  const format = OUTPUT_FORMATS.includes(expected) ? expected : "audio";
  const names = Array.isArray(entries) ? entries : [];
  const formats = new Set();
  let partial = 0;
  let other = 0;
  for (const name of names) {
    if (typeof name !== "string") { other++; continue; }
    const normalized = name.toLowerCase();
    if (/\.(?:part|partial|tmp|temp|ytdl)$/.test(normalized)) {
      partial++;
      continue;
    }
    const extension = normalized.slice(normalized.lastIndexOf(".") + 1);
    if (normalized.includes(".") && KNOWN_FORMATS.includes(extension) && extension !== format) {
      formats.add(extension);
    } else {
      other++;
    }
  }
  const findings = [];
  if (formats.size) findings.push("other recognized extensions: " + [...formats].sort().map(ext => "." + ext).join(", "));
  if (partial) findings.push(partial + " temporary/partial name(s)");
  if (other) findings.push(other + " other entry/entries");
  if (!findings.length) findings.push("temporary directory empty");
  return "Conversion did not produce a ." + format + " file (" + findings.join("; ") + "). Cause not established; check converter logs and temporary storage.";
}

module.exports = { missingOutputMessage };
