"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { createRecordingMatcher, rankRecordings, recordingUrl, trackInput } = require("../recording-matching");
const bach = {
  title: "Toccata e Fuga BWV 565: No. 1, Toccata",
  artist: "Silvio Celeghin",
  durationMs: 143_880,
};
const candidate = {
  id: "abcdef12345", title: "Toccata e Fuga BWV 565: I. Toccata",
  artist: "Silvio Celeghin", duration: 144,
};

test("pins only canonical recording URLs on trusted hosts", () => {
  for (const bad of [
    "https://127.0.0.1/watch?v=abcdef12345", "https://www.youtube.com.evil.example/watch?v=abcdef12345",
    "https://www.youtube.com:8443/watch?v=abcdef12345", "http://www.youtube.com/watch?v=abcdef12345",
    "https://foo@www.youtube.com/watch?v=abcdef12345", "https://www.youtube.com/redirect?q=abcdef12345",
    "https://soundcloud.com/artist/sets/a", "https://soundcloud.com/discover/x", "file:///etc/hosts",
  ]) assert.equal(recordingUrl(bad), null);
  assert.equal(recordingUrl("https://www.youtube.com/watch?v=abcdef12345&list=ignore"), "https://www.youtube.com/watch?v=abcdef12345");
  assert.equal(recordingUrl("https://soundcloud.com/artist/a-track?x=ignore"), "https://soundcloud.com/artist/a-track");
  assert.equal(trackInput({ title: "abc\n", artist: "\0x" }), null);
});

test("representative Bach recording requires title, movement, performer and duration", () => {
  const others = [
    { ...candidate, id: "abcdef12346", artist: "Other Organist" },
    { ...candidate, id: "abcdef12347", title: "Toccata e Fuga BWV 565: II. Fuga", duration: 144 },
    { ...candidate, id: "abcdef12348", title: "Toccata e Fuga BWV 565: I. Toccata (Live)", duration: 144 },
    { ...candidate, id: "abcdef12349", title: "Toccata e Fuga BWV 564: I. Toccata", duration: 144 },
    { ...candidate, id: "abcdef12350", duration: 250 },
  ];
  const result = rankRecordings(bach, [...others, candidate], "youtube");
  assert.equal(result.status, "matched");
  assert.equal(result.selected.url, "https://www.youtube.com/watch?v=abcdef12345");
  assert.equal(result.alternatives.length, 2);
  assert.match(result.alternatives[1].reason, /performer/);
});

test("same work with missing metadata or two equally plausible recordings requires review", () => {
  for (const entries of [[{ ...candidate, duration: null }], [candidate, { ...candidate, id: "abcdef12346" }]]) {
    const result = rankRecordings(bach, entries, "youtube");
    assert.equal(result.status, "ambiguous");
    assert.equal(result.selected, null);
    assert.equal(result.alternatives.length, entries.length);
  }
  assert.equal(rankRecordings(bach, [candidate, candidate], "youtube").status, "matched");
  assert.equal(rankRecordings(bach, [{ ...candidate, title: "Entire different work" }], "youtube").status, "not_found");
});

test("supports SoundCloud canonical paths and drops live and unsafe candidates", () => {
  const result = rankRecordings(bach, [
    { ...candidate, url: "https://soundcloud.com/classical/bach", is_live: true },
    { ...candidate, url: "https://example.com/classical/bach" },
    { ...candidate, url: "https://soundcloud.com/official/bach" },
  ], "soundcloud");
  assert.equal(result.status, "matched");
  assert.equal(result.selected.url, "https://soundcloud.com/official/bach");
});

test("coalesces repeated lookups, bounds concurrency, and runs metadata only", async () => {
  let calls = 0;
  let release;
  const block = new Promise(resolve => { release = resolve; });
  const matcher = createRecordingMatcher({
    getSource: () => "youtube",
    execute: async (target, flags, timeout) => {
      calls++;
      assert.match(target, /^ytsearch8:/);
      assert.equal(flags.skipDownload, true);
      assert.equal(flags.flatPlaylist, true);
      assert.ok(timeout <= 25_000);
      await block;
      return { entries: [candidate] };
    },
  });
  const a = matcher.lookup(bach), b = matcher.lookup(bach);
  const c = matcher.lookup({ ...bach, title: "different c" });
  const d = matcher.lookup({ ...bach, title: "different d" });
  await assert.rejects(matcher.lookup({ ...bach, title: "different e" }), { status: 429 });
  release();
  assert.deepEqual(await a, await b);
  await Promise.all([c, d]);
  await matcher.lookup(bach);
  assert.equal(calls, 3);
});

test("provider failures are not swallowed or cached", async () => {
  let calls = 0;
  const matcher = createRecordingMatcher({
    getSource: () => "youtube",
    execute: async () => {
      if (++calls === 1) throw Error("offline");
      return { entries: [] };
    },
  });
  await assert.rejects(matcher.lookup(bach), /offline/);
  assert.equal((await matcher.lookup(bach)).status, "not_found");
});

test("rejects a conflicting variation range for the actual Goldberg track", () => {
  const track = { title: "Goldberg Variations BWV 988: 28-30", artist: "Joel Spiegelman", durationMs: 235_200 };
  const entry = { id: "abcdef12345", title: "Goldberg Variations BWV 988: 28–30", artist: "Joel Spiegelman", duration: 235 };
  const bad = { ...entry, id: "abcdef12346", title: "Goldberg Variations BWV 988: 28-29" };
  const result = rankRecordings(track, [bad, entry], "youtube");
  assert.equal(result.status, "matched");
  assert.equal(result.alternatives.length, 1);
});
