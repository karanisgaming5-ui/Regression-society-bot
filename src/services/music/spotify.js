// Spotify playlist metadata via the public Spotify Web API (Client Credentials).
// The public embed is retained as a credential-free fallback, but may expose only
// a limited preview of large playlists.
import axios from 'axios';

const LINK = /open\.spotify\.com\/(?:intl-[a-z]+\/)?(playlist|album|track)\/([A-Za-z0-9]+)/i;
export const MAX_SPOTIFY_TRACKS = Math.max(1, Number(process.env.SPOTIFY_MAX_TRACKS) || 10000);
export const isSpotifyLink = (q) => LINK.test(String(q));

let tokenCache = { value: null, expiresAt: 0 };
async function getSpotifyToken() {
    const id = process.env.SPOTIFY_CLIENT_ID;
    const secret = process.env.SPOTIFY_CLIENT_SECRET;
    if (!id || !secret) return null;
    if (tokenCache.value && tokenCache.expiresAt > Date.now() + 30000) return tokenCache.value;
    const credentials = Buffer.from(`${id}:${secret}`).toString('base64');
    const { data } = await axios.post('https://accounts.spotify.com/api/token',
        new URLSearchParams({ grant_type: 'client_credentials' }).toString(),
        { timeout: 12000, headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' } });
    tokenCache = { value: data.access_token, expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000 };
    return tokenCache.value;
}

async function getSpotifyApiTracks(type, id, token) {
    const headers = { Authorization: `Bearer ${token}` };
    let name = 'Spotify playlist';
    const queries = [];
    if (type === 'track') {
        const { data } = await axios.get(`https://api.spotify.com/v1/tracks/${id}`, { headers, timeout: 15000 });
        return { name: data.name, total: 1, queries: [`${data.name} ${(data.artists || []).map(a => a.name).join(' ')}`.trim()] };
    }
    const endpoint = type === 'album' ? `https://api.spotify.com/v1/albums/${id}/tracks` : `https://api.spotify.com/v1/playlists/${id}/tracks`;
    const meta = await axios.get(type === 'album' ? `https://api.spotify.com/v1/albums/${id}` : `https://api.spotify.com/v1/playlists/${id}`, { headers, timeout: 15000 });
    name = meta.data.name || name;
    let url = endpoint;
    let params = { limit: 100, offset: 0 };
    while (url && queries.length < MAX_SPOTIFY_TRACKS) {
        const { data } = await axios.get(url, { headers, params, timeout: 20000 });
        const items = type === 'album' ? data.items : data.items;
        for (const entry of items || []) {
            const track = entry.track || entry;
            if (!track || track.is_local || !track.name) continue;
            queries.push(`${track.name} ${(track.artists || []).map(a => a.name).join(' ')}`.trim());
            if (queries.length >= MAX_SPOTIFY_TRACKS) break;
        }
        url = data.next || null;
        params = undefined;
    }
    return { name, total: Number(meta.data.tracks?.total || queries.length), queries };
}

// Small, defensive parser for Spotify's public embed as a no-credentials fallback.
function findTrackList(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 12) return null;
    if (Array.isArray(node)) {
        if (node.length && node.every(x => x && typeof x === 'object' && typeof x.title === 'string' && 'subtitle' in x)) return node;
        for (const item of node) { const found = findTrackList(item, depth + 1); if (found) return found; }
        return null;
    }
    for (const value of Object.values(node)) { const found = findTrackList(value, depth + 1); if (found) return found; }
    return null;
}
function findEntity(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 10) return null;
    if (node.entity && typeof node.entity === 'object') return node.entity;
    for (const value of Object.values(node)) { const found = findEntity(value, depth + 1); if (found) return found; }
    return null;
}
async function getSpotifyEmbedTracks(type, id) {
    const { data: html } = await axios.get(`https://open.spotify.com/embed/${type}/${id}`, {
        timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RegressionSocietyBot/2.3)', 'Accept-Language': 'en' }, responseType: 'text',
    });
    const raw = String(html).match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
    if (!raw) throw new Error('Spotify page had no track data (playlist may be private).');
    const json = JSON.parse(raw);
    const entity = findEntity(json) || {};
    let list = findTrackList(json);
    if (!list && type === 'track' && entity.name) list = [{ title: entity.name, subtitle: (entity.artists || []).map(a => a.name).join(', ') }];
    if (!list?.length) throw new Error('Could not read tracks. Configure Spotify API credentials for full playlist imports.');
    return { name: entity.name || entity.title || 'Spotify playlist', total: list.length, queries: list.slice(0, MAX_SPOTIFY_TRACKS).map(t => `${t.title} ${t.subtitle || ''}`.replace(/\s+/g, ' ').trim()) };
}
export async function getSpotifyTracks(link) {
    const match = String(link).match(LINK);
    if (!match) throw new Error('Not a Spotify link');
    const [, type, id] = match;
    const token = await getSpotifyToken();
    if (token) {
        try { return await getSpotifyApiTracks(type, id, token); }
        catch (error) {
            if (error.response?.status === 401 || error.response?.status === 403) tokenCache = { value: null, expiresAt: 0 };
            // Public playlists may still be available through their embed if API access is restricted.
            try { return await getSpotifyEmbedTracks(type, id); } catch { throw error; }
        }
    }
    return getSpotifyEmbedTracks(type, id);
}
