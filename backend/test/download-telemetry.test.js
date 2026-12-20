"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { EventEmitter } = require("node:events");
const { makeTransfer, providerFor, runTransfer, readProgressLine, progressReader } = require("../download-telemetry");

test("parse numeric current speed and percent, or mark estimated percent", () => {
  assert.deepEqual(readProgressLine("FREELISTEN-PROGRESS|d|downloading|512|2048|NA|1024.5"),
    { phase: "downloading", percent: 25, percentEstimated: false, bytesPerSecond: 1024.5 });
  assert.deepEqual(readProgressLine("FREELISTEN-PROGRESS|d|downloading|314159|NA|3.5e5|NA"),
    { phase: "downloading", percent: 89.8, percentEstimated: true, bytesPerSecond: null });
  assert.deepEqual(readProgressLine("FREELISTEN-PROGRESS|d|downloading|1|0|NA|1e400"),
    { phase: "downloading", percent: null, percentEstimated: false, bytesPerSecond: null });
  assert.equal(readProgressLine("[download] signed https://example.com/a?private=123"), null);
});

test("phase changes clear speed and stale speed disappears without clearing percent", () => {
  let now = 100;
  const state = makeTransfer("youtube", "https://www.youtube.com/watch?v=abcdefghijk", () => now);
  state.accept(readProgressLine("FREELISTEN-PROGRESS|d|downloading|10|20|NA|12"));
  assert.equal(state.snapshot().bytesPerSecond, 12);
  now += 6001;
  assert.equal(state.snapshot().bytesPerSecond, null);
  assert.equal(state.snapshot().percent, 50);
  state.accept(readProgressLine("FREELISTEN-PROGRESS|p|started"));
  state.accept(readProgressLine("FREELISTEN-PROGRESS|d|downloading|10|20|NA|50"));
  assert.equal(state.snapshot().phase, "converting");
  assert.equal(state.snapshot().bytesPerSecond, null);
  assert.equal(state.snapshot().pageUrl, "https://www.youtube.com/watch?v=abcdefghijk");
  state.tagging();
  assert.equal(state.snapshot().phase, "tagging");
});

test("framing tolerates split chunks, CRLF and oversized untrusted output", () => {
  const events = [];
  const receive = progressReader(evt => events.push(evt));
  receive(Buffer.from("FREELISTEN-"));
  receive(Buffer.from("PROGRESS|d|downloading|2|3|NA|4\r\n"));
  receive("x".repeat(513) + "FREELISTEN-PROGRESS|p|started");
  receive("\rFREELISTEN-PROGRESS|p|finished\n");
  assert.deepEqual(events.map(x => x.phase), ["downloading", "converting"]);
});

test("reads both live execa streams, detaches listeners, configures bounded progress", async () => {
  const stdout = new EventEmitter(), stderr = new EventEmitter(), calls = [], events = [];
  let done;
  const child = new Promise(resolve => { done = resolve; });
  child.stdout = stdout; child.stderr = stderr;
  const extractor = { exec(...args) { calls.push(args); return child; } };
  const task = runTransfer(extractor, "ytsearch1:test", { extractAudio: true }, { env: {} }, evt => events.push(evt));
  stdout.emit("data", "FREELISTEN-PROGRESS|d|downloading|2|3|NA|4\n");
  stderr.emit("data", "FREELISTEN-PROGRESS|p|started\n");
  done({ stdout: "" });
  await task;
  assert.deepEqual(events.map(x => x.phase), ["downloading", "converting"]);
  assert.equal(stdout.listenerCount("data"), 0);
  assert.equal(stderr.listenerCount("data"), 0);
  assert.equal(calls[0][1].extractAudio, true);
  assert.equal(calls[0][1].newline, true);
  assert.equal(calls[0][1].progressTemplate.length, 2);
});

test("fallback extractor keeps original arguments; validated pinned source overrides configured provider", async () => {
  const flags = { extractAudio: true }, options = { env: {} };
  const extractor = (input, a, b) => { assert.equal(input, "fake"); assert.equal(a, flags); assert.equal(b, options); return "ok"; };
  assert.equal(await runTransfer(extractor, "fake", flags, options, () => assert.fail()), "ok");
  assert.equal(providerFor("https://soundcloud.com/artist/track", "youtube"), "soundcloud");
  assert.equal(providerFor(null, "soundcloud"), "soundcloud");
  assert.equal(providerFor("https://www.youtube.com/watch?v=abcdefghijk", "soundcloud"), "youtube");
  assert.equal(makeTransfer("youtube").snapshot().pageUrl, null);
});
