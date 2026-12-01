// Turns a Spotify playlist / album / track link into a list of "title artist" searches.
// Uses Spotify's public embed page (no API key needed). Limits: public playlists only,
// and the embed page lists up to ~100 tracks.

import axios from 'axios';

const LINK = /open\.spotify\.com\/(?:intl-[a-z]+\/)?(playlist|album|track)\/([A-Za-z0-9]+)/i;
export const MAX_SPOTIFY_TRACKS = Number(process.env.SPOTIFY_MAX_TRACKS) || 500;

export const isSpotifyLink = (q) => LINK.test(String(q));

// Finds the first array of track-like objects anywhere in the embed JSON.
function findTrackList(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return null;
  if (Array.isArray(node)) {
    if (node.length && node.every((x) => x && typeof x === 'object' && typeof x.title === 'string' && 'subtitle' in x)) return node;
    for (const item of node) { const r = findTrackList(item, depth + 1); if (r) return r; }
    return null;
  }
  for (const v of Object.values(node)) { const r = findTrackList(v, depth + 1); if (r) return r; }
  return null;
}

function findEntity(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 10) return null;
  if (node.entity && typeof node.entity === 'object') return node.entity;
  for (const v of Object.values(node)) { const r = findEntity(v, depth + 1); if (r) return r; }
  return null;
}

export async function getSpotifyTracks(link) {
  const m = String(link).match(LINK);
  if (!m) throw new Error('Not a Spotify link');
  const [, type, id] = m;

  const { data: html } = await axios.get(`https://open.spotify.com/embed/${type}/${id}`, {
    timeout: 15000,
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RegressionSocietyBot/2.3)', 'Accept-Language': 'en' },
    responseType: 'text',
  });

  const raw = String(html).match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  if (!raw) throw new Error('Spotify page had no track data (playlist may be private).');
  const json = JSON.parse(raw);
  const entity = findEntity(json) || {};
  const name = entity.name || entity.title || 'Spotify playlist';

  let list = findTrackList(json);
  if (!list && type === 'track' && entity.name) {
    list = [{ title: entity.name, subtitle: (entity.artists || []).map((a) => a.name).join(', ') }];
  }
  if (!list?.length) throw new Error('Could not read any tracks. The playlist may be private or empty.');

  return {
    name,
    total: list.length,
    queries: list.slice(0, MAX_SPOTIFY_TRACKS).map((t) => `${t.title} ${t.subtitle || ''}`.replace(/\s+/g, ' ').trim()),
  };
}
