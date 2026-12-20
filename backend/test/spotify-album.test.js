"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spotifyAlbumId, readAlbumEmbed, fetchSpotifyAlbum } = require("../spotify-album");

const id = "abcdefghijklmnopqrstuvwxyz".slice(0, 22);
function embed(overrides = {}) {
  const entity = { type: "album", id, name: "Test album", subtitle: "Album artist",
    releaseDate: "2012-01-01", visualIdentity: { image: [{ url: "https://i.scdn.co/image/sample" }] },
    trackList: [{ title: "Movement 1", subtitle: "Performer A" }, { title: "Movement 2", subtitle: "Performer B" }],
    ...overrides };
  return '<script id="__NEXT_DATA__" type="application/json">'
    + JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } }) + "</script>";
}

test("recognizes shared album URLs, localized links, embeds and Spotify URIs", () => {
  for (const url of [
    ` https://open.spotify.com/album/${id}?si=share&utm_source=copy-link#track `,
    `https://open.spotify.com/intl-it/album/${id}`, `https://open.spotify.com/embed/album/${id}/`,
    `spotify:album:${id}`,
  ]) assert.equal(spotifyAlbumId(url), id);
  for (const url of [
    `https://open.spotify.com/playlist/${id}`, `https://open.spotify.com/track/${id}`,
    `https://open.spotify.com.example.com/album/${id}`, `https://example.com/album/${id}`,
    `https://example.com/?url=https://open.spotify.com/album/${id}`, `http://open.spotify.com/album/${id}`,
    `https://user@open.spotify.com/album/${id}`, `https://open.spotify.com/album/${id}/extra`,
    `https://open.spotify.com/album/${id}a`, [`https://open.spotify.com/album/${id}`],
  ]) assert.equal(spotifyAlbumId(url), null);
});

test("keeps album order and per-track performers distinct from the album artist", () => {
  const result = readAlbumEmbed(embed(), id);
  assert.equal(result.kind, "album");
  assert.equal(result.truncated, false);
  assert.deepEqual(result.tracks.map(t => [t.artist, t.albumArtist, t.trackNumber, t.partOfAlbum]), [
    ["Performer A", "Album artist", 1, true], ["Performer B", "Album artist", 2, true],
  ]);
  assert.equal(result.tracks[0].year, "2012");
  assert.equal(result.tracks[0].coverArtUrl, "https://i.scdn.co/image/sample");
});

test("flags incomplete listings and does not invent a year", () => {
  const result = readAlbumEmbed(embed({ totalTracks: 3, releaseDate: null }), id);
  assert.equal(result.truncated, true);
  assert.equal(result.tracks[0].year, null);
  assert.throws(() => readAlbumEmbed(embed({ type: "playlist" }), id), /unavailable/);
  assert.throws(() => readAlbumEmbed(embed({ id: "another" }), id), /unavailable/);
});

test("complete public embeds require neither a token nor audio requests", async () => {
  const result = await fetchSpotifyAlbum(id, {
    getToken: () => assert.fail("should not ask for credentials"),
    request: async (url, opts) => {
      assert.equal(url, `https://open.spotify.com/embed/album/${id}`);
      assert.equal(opts.redirect, "error");
      return new Response(embed());
    },
  });
  assert.equal(result.tracks.length, 2);
});

test("official fallback follows pagination without trusting remote URLs", async () => {
  const root = `https://api.spotify.com/v1/albums/${id}`;
  const urls = [];
  const result = await fetchSpotifyAlbum(id, {
    getToken: async () => "fake-token",
    request: async (url, opts) => {
      urls.push(url);
      if (url.startsWith("https://open.spotify.com")) return new Response(embed({ totalTracks: 3 }));
      assert.equal(opts.headers.Authorization, "Bearer fake-token");
      assert.equal(opts.redirect, "error");
      if (url === root) return Response.json({ name: "Test", total_tracks: 2, artists: [{ name: "A" }],
        tracks: { items: [{ name: "First" }], next: "https://example.com/never-follow" } });
      assert.equal(url, root + "/tracks?offset=1&limit=50");
      return Response.json({ items: [{ name: "Second", artists: [{ name: "B" }] }], next: null });
    },
  });
  assert.equal(urls.length, 3);
  assert.deepEqual(result.tracks.map(t => [t.title, t.artist, t.trackNumber]), [["First", "A", 1], ["Second", "B", 2]]);
  assert.equal(result.truncated, false);
});

test("an unavailable official API does not hide a usable partial preview", async () => {
  const result = await fetchSpotifyAlbum(id, {
    getToken: async () => { throw new Error("unavailable"); },
    request: async () => new Response(embed({ totalTracks: 3 })),
  });
  assert.equal(result.truncated, true);
  assert.equal(result.tracks.length, 2);
});
