const test = require("node:test");
const assert = require("node:assert/strict");
const { missingOutputMessage } = require("../conversion-diagnostics");

test("empty local output directory is distinguished from partial entries", () => {
  assert.match(missingOutputMessage([], "mp3"), /temporary directory empty/);
  const message = missingOutputMessage(["recording.wav.part"], "mp3");
  assert.match(message, /1 temporary\/partial name\(s\)/);
  assert.doesNotMatch(message, /recording|other recognized extensions/);
});

test("other known extensions are grouped and redacted", () => {
  const message = missingOutputMessage(["private.M4A", "private.WEBM", "another.m4a", "notes.secret-token"], "mp3");
  assert.match(message, /other recognized extensions: \.m4a, \.webm/);
  assert.match(message, /1 other entry/);
  assert.doesNotMatch(message, /private|another|secret-token/);
});

test("mixed directory entries do not imply an underlying cause", () => {
  const message = missingOutputMessage(["case.wav", "job.part", "opaque"], "flac");
  assert.match(message, /\.flac file/);
  assert.match(message, /\.wav/);
  assert.match(message, /temporary\/partial/);
  assert.match(message, /Cause not established/);
  assert.doesNotMatch(message, /case|job|opaque/);
});

test("unexpected format and unknown extensions do not leak user data", () => {
  const message = missingOutputMessage(["https://example.invalid/sensitive-token"], "private-value");
  assert.match(message, /\.audio file/);
  assert.doesNotMatch(message, /example|sensitive|private-value/);
});
