"use strict";

const ID = /^[A-Za-z0-9]{22}$/;
const MAX_TRACKS = 500;

function spotifyAlbumId(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  const uri = /^spotify:album:([A-Za-z0-9]{22})$/.exec(raw);
  if (uri) return uri[1];
  try {
    const url = new URL(raw);
    if (url.origin !== "https://open.spotify.com" || url.username || url.password) return null;
    return /^\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/|embed\/)?album\/([A-Za-z0-9]{22})\/?$/i.exec(url.pathname)?.[1] || null;
  } catch {
    return null;
  }
}

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function cover(images) {
  if (!Array.isArray(images)) return null;
  return text(images.find(i => (i?.width || i?.maxWidth) === 300)?.url) || text(images[0]?.url);
}

function names(artists) {
  return Array.isArray(artists) ? artists.map(a => text(a?.name)).filter(Boolean).join(", ") || null : null;
}

function collection({ album, albumArtist, year, coverArtUrl, items, truncated }) {
  if (!album || !Array.isArray(items)) throw new Error("Spotify did not return a readable album.");
  if (!albumArtist) {
    const artists = [...new Set(items.map(item => text(item?.artist)).filter(Boolean))];
    albumArtist = artists.length === 1 ? artists[0] : "Various Artists";
  }
  const tracks = items.flatMap((item, index) => {
    const title = text(item?.title);
    if (!title) return [];
    return [{
      title, artist: text(item.artist) || albumArtist,
      id: /^[A-Za-z0-9]{22}$/.test(item.id || "") ? item.id : null,
      durationMs: Number.isSafeInteger(item.durationMs) && item.durationMs > 0 ? item.durationMs : null,
      album, albumArtist, year: /^\d{4}/.exec(year || "")?.[0] || null, coverArtUrl,
      // The public listing has no disc/track fields. Keep an unambiguous
      // sequence across discs, using the same numbering with either source.
      trackNumber: index + 1, partOfAlbum: true,
    }];
  });
  return { kind: "album", name: album, tracks, truncated: truncated || tracks.length !== items.length };
}

function readAlbumEmbed(html, id) {
  const match = /<script\b[^>]*\bid="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!match) throw new Error("Could not read the public Spotify album page.");
  const album = JSON.parse(match[1])?.props?.pageProps?.state?.data?.entity;
  if (album?.type !== "album" || (album.id !== id && album.uri !== `spotify:album:${id}`)
    || !Array.isArray(album.trackList)) {
    throw new Error("That Spotify album is unavailable.");
  }
  return collection({
    album: text(album.name) || text(album.title),
    albumArtist: text(album.subtitle), year: text(album.releaseDate),
    coverArtUrl: cover(album.visualIdentity?.image),
    items: album.trackList.slice(0, MAX_TRACKS).map(t => ({
      title: t?.title, artist: t?.subtitle, durationMs: t?.duration,
      id: /^spotify:track:([A-Za-z0-9]{22})$/.exec(t?.uri || "")?.[1],
    })),
    // The embed does not reliably declare the total. Warn rather than claim
    // completeness at the same conservative threshold used for playlists.
    truncated: Number.isInteger(album.totalTracks)
      ? album.totalTracks > Math.min(album.trackList.length, MAX_TRACKS)
      : album.trackList.length >= 50,
  });
}

async function fetchSpotifyAlbum(id, { getToken, request = fetch } = {}) {
  if (!ID.test(id)) throw new Error("Invalid Spotify album ID.");
  let embedded;
  let embedError;
  try {
    const res = await request(`https://open.spotify.com/embed/album/${id}`, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36" },
      signal: AbortSignal.timeout(10000), redirect: "error",
    });
    if (!res.ok) throw new Error(`Spotify embed error (${res.status}).`);
    embedded = readAlbumEmbed(await res.text(), id);
    if (embedded.tracks.length && !embedded.truncated) return embedded;
  } catch (err) {
    embedError = err;
  }

  if (getToken) {
    try {
      const session = { headers: { Authorization: `Bearer ${await getToken()}` },
        signal: AbortSignal.timeout(12000), redirect: "error" };
      async function json(url) {
        const res = await request(url, session);
        if (!res.ok) throw new Error(`Spotify API error (${res.status}).`);
        return res.json();
      }
      const root = `https://api.spotify.com/v1/albums/${id}`;
      const album = await json(root);
      let page = album.tracks;
      const items = [];
      while (Array.isArray(page?.items) && page.items.length && items.length < MAX_TRACKS) {
        items.push(...page.items.slice(0, MAX_TRACKS - items.length));
        if (!page.next || items.length === MAX_TRACKS) break;
        // Never follow a remote URL with bearer credentials; build each page
        // ourselves using the number of entries consumed.
        page = await json(`${root}/tracks?offset=${items.length}&limit=50`);
      }
      if (!items.length) throw new Error("Spotify did not return any album tracks.");
      return collection({
        album: text(album.name), albumArtist: names(album.artists), year: text(album.release_date),
        coverArtUrl: cover(album.images),
        items: items.map(t => ({ title: t?.name, artist: names(t?.artists), id: t?.id, durationMs: t?.duration_ms })),
        truncated: Boolean(page?.next) || (album.total_tracks || page?.total || 0) > items.length,
      });
    } catch (err) {
      if (!embedded?.tracks.length) throw err;
    }
  }

  if (embedded) return embedded;
  throw embedError;
}

module.exports = { spotifyAlbumId, readAlbumEmbed, fetchSpotifyAlbum };
