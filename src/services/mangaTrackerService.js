// Manga / manhwa / manhua chapter tracker (MangaDex API, no key needed).
// Per-guild settings live in guildConfig.mangaTracker:
// { channelId, pingRoleId, series: { [mangaId]: { title, lastChapterId, lastPublishAt, subscribers: [] } } }

import axios from 'axios';
import { EmbedBuilder } from 'discord.js';
import { getGuildConfig, setGuildConfig } from './config/guildConfig.js';
import { logger } from '../utils/logger.js';

const API = 'https://api.mangadex.org';
const http = axios.create({
  baseURL: API,
  timeout: 15000,
  headers: { 'User-Agent': 'RegressionSocietyBot/2.2 (discord bot)' },
});

export const MANGA_DEFAULTS = { channelId: null, pingRoleId: null, series: {} };
const MAX_USER_PINGS = 60;

export function getTrackerConfig(guildConfig) {
  return { ...MANGA_DEFAULTS, ...(guildConfig.mangaTracker || {}), series: { ...(guildConfig.mangaTracker?.series || {}) } };
}

const pickTitle = (attrs) =>
  attrs.title?.en || Object.values(attrs.title || {})[0] ||
  attrs.altTitles?.find((t) => t.en)?.en || 'Unknown title';

export function extractMangaId(input) {
  const m = String(input).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return m ? m[0].toLowerCase() : null;
}

export async function searchManga(query, limit = 10) {
  const { data } = await http.get('/manga', {
    params: {
      title: query,
      limit,
      'order[relevance]': 'desc',
      'contentRating[]': ['safe', 'suggestive', 'erotica'],
      'includes[]': ['cover_art'],
    },
  });
  return (data.data || []).map(shapeManga);
}

export async function getManga(id) {
  const { data } = await http.get(`/manga/${id}`, { params: { 'includes[]': ['cover_art'] } });
  return shapeManga(data.data);
}

function shapeManga(m) {
  const cover = m.relationships?.find((r) => r.type === 'cover_art')?.attributes?.fileName;
  return {
    id: m.id,
    title: pickTitle(m.attributes),
    origin: m.attributes.originalLanguage, // ja = manga, ko = manhwa, zh/zh-hk = manhua
    status: m.attributes.status,
    cover: cover ? `https://uploads.mangadex.org/covers/${m.id}/${cover}.256.jpg` : null,
    url: `https://mangadex.org/title/${m.id}`,
  };
}

export function originLabel(code) {
  if (code === 'ko') return 'Manhwa';
  if (code === 'ja') return 'Manga';
  if (code?.startsWith('zh')) return 'Manhua';
  return 'Series';
}

export async function fetchLatestChapters(mangaId, limit = 10) {
  const { data } = await http.get(`/manga/${mangaId}/feed`, {
    params: {
      limit,
      'translatedLanguage[]': ['en'],
      'order[publishAt]': 'desc',
      'includeFutureUpdates': '0',
      'includeExternalUrl': '1',
      'contentRating[]': ['safe', 'suggestive', 'erotica', 'pornographic'],
    },
  });
  return (data.data || []).map((c) => ({
    id: c.id,
    chapter: c.attributes.chapter,
    title: c.attributes.title,
    publishAt: c.attributes.publishAt,
    url: c.attributes.externalUrl || `https://mangadex.org/chapter/${c.id}`,
  }));
}

/** Seed lastPublishAt so adding a series never spams old chapters. */
export async function seedSeries(mangaId) {
  const latest = await fetchLatestChapters(mangaId, 1).catch(() => []);
  return {
    lastChapterId: latest[0]?.id || null,
    lastPublishAt: latest[0]?.publishAt || new Date().toISOString(),
  };
}

function buildMentions(cfg, entry) {
  const users = (entry.subscribers || []).slice(0, MAX_USER_PINGS).map((id) => `<@${id}>`);
  const parts = [];
  if (cfg.pingRoleId) parts.push(`<@&${cfg.pingRoleId}>`);
  parts.push(...users);
  return parts.join(' ');
}

async function announce(client, guildId, cfg, mangaId, entry, chapters) {
  const channel = await client.channels.fetch(cfg.channelId).catch(() => null);
  if (!channel?.isTextBased?.()) return false;

  let info = null;
  try { info = await getManga(mangaId); } catch { /* embed works without it */ }

  for (const ch of chapters) {
    const label = ch.chapter ? `Chapter ${ch.chapter}` : 'New chapter';
    const embed = new EmbedBuilder()
      .setColor(0xE67E22)
      .setTitle(`${entry.title} — ${label}`)
      .setURL(ch.url)
      .setDescription(`${ch.title ? `**${ch.title}**\n` : ''}[Read it here](${ch.url})`)
      .setFooter({ text: `${originLabel(info?.origin)} • MangaDex` })
      .setTimestamp(new Date(ch.publishAt));
    if (info?.cover) embed.setThumbnail(info.cover);

    const mentions = buildMentions(cfg, entry);
    await channel.send({
      content: mentions || undefined,
      embeds: [embed],
      allowedMentions: { parse: [], users: entry.subscribers || [], roles: cfg.pingRoleId ? [cfg.pingRoleId] : [] },
    }).catch((e) => logger.warn(`Manga announce failed in guild ${guildId}: ${e.message}`));
  }
  return true;
}

let running = false;

/** Poll every tracked series across all guilds. Called by cron. */
export async function checkMangaUpdates(client) {
  if (running) return;
  running = true;
  try {
    // Group by series so each title is fetched once even if many guilds track it.
    const guildCfgs = new Map();
    const bySeries = new Map();
    for (const guildId of client.guilds.cache.keys()) {
      const gc = await getGuildConfig(client, guildId).catch(() => null);
      const cfg = gc && getTrackerConfig(gc);
      if (!cfg?.channelId || !Object.keys(cfg.series).length) continue;
      guildCfgs.set(guildId, { gc, cfg, dirty: false });
      for (const id of Object.keys(cfg.series)) {
        if (!bySeries.has(id)) bySeries.set(id, []);
        bySeries.get(id).push(guildId);
      }
    }

    for (const [mangaId, guildIds] of bySeries) {
      let chapters;
      try {
        chapters = await fetchLatestChapters(mangaId, 10);
      } catch (e) {
        logger.warn(`MangaDex fetch failed for ${mangaId}: ${e.message}`);
        continue;
      }
      await new Promise((r) => setTimeout(r, 300)); // stay well under MangaDex rate limits

      for (const guildId of guildIds) {
        const state = guildCfgs.get(guildId);
        const entry = state.cfg.series[mangaId];
        const since = new Date(entry.lastPublishAt || 0).getTime();
        const fresh = chapters
          .filter((c) => new Date(c.publishAt).getTime() > since)
          .sort((a, b) => new Date(a.publishAt) - new Date(b.publishAt))
          .slice(-5);
        if (!fresh.length) continue;

        await announce(client, guildId, state.cfg, mangaId, entry, fresh);
        const newest = fresh[fresh.length - 1];
        state.cfg.series[mangaId] = { ...entry, lastChapterId: newest.id, lastPublishAt: newest.publishAt };
        state.dirty = true;
      }
    }

    for (const [guildId, { gc, cfg, dirty }] of guildCfgs) {
      if (!dirty) continue;
      // Re-read so we don't clobber changes made via commands during the poll.
      const latest = await getGuildConfig(client, guildId).catch(() => gc);
      const live = getTrackerConfig(latest);
      for (const [id, entry] of Object.entries(cfg.series)) {
        if (live.series[id]) {
          live.series[id] = { ...live.series[id], lastChapterId: entry.lastChapterId, lastPublishAt: entry.lastPublishAt };
        }
      }
      latest.mangaTracker = live;
      await setGuildConfig(client, guildId, latest);
    }
  } catch (error) {
    logger.error('Manga tracker run failed:', error);
  } finally {
    running = false;
  }
}
