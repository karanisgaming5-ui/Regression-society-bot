// Dedicated tracker: "A Regressor's Tale of Cultivation".
// Watches the official Webtoon RSS feed AND MangaDex, posts to its own channel.
// State lives in guildConfig.regressorTracker = { channelId, roleId, seen: [chapterKeys], mangaDexId }

import axios from 'axios';
import { EmbedBuilder } from 'discord.js';
import { getGuildConfig, setGuildConfig } from './config/guildConfig.js';
import { searchManga, fetchLatestChapters } from './mangaTrackerService.js';
import { logger } from '../utils/logger.js';

const TITLE = "A Regressor's Tale of Cultivation";
const WEBTOON_RSS = 'https://www.webtoons.com/en/action/a-regressors-tale-of-cultivation/rss?title_no=8795';
const WEBTOON_PAGE = 'https://www.webtoons.com/en/action/a-regressors-tale-of-cultivation/list?title_no=8795';
const MAX_SEEN = 400;

const http = axios.create({
  timeout: 15000,
  headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RegressionSocietyBot/2.3)' },
  responseType: 'text',
});

const decode = (s = '') => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").trim();

const tag = (block, name) => decode((block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i')) || [])[1] || '');

// Chapter number so Webtoon + MangaDex posts for the same chapter dedupe.
const chapterKey = (text, fallback) => {
  const m = String(text).match(/(?:ep(?:isode)?\.?|ch(?:apter)?\.?|#)\s*(\d+(?:\.\d+)?)/i) || String(text).match(/\b(\d{1,4}(?:\.\d+)?)\b/);
  return m ? `ch:${Number(m[1])}` : `id:${fallback}`;
};

async function fetchWebtoon() {
  const { data } = await http.get(WEBTOON_RSS);
  return [...String(data).matchAll(/<item>([\s\S]*?)<\/item>/gi)].map(([, b]) => {
    const title = tag(b, 'title');
    const link = tag(b, 'link');
    return { key: chapterKey(title, link), title, url: link, date: new Date(tag(b, 'pubDate') || Date.now()), source: 'Webtoon' };
  });
}

async function fetchMangaDex(state) {
  if (!state.mangaDexId) {
    const hit = (await searchManga("Regressor's Tale of Cultivation", 5))
      .find((m) => /regressor/i.test(m.title) && /cultivation/i.test(m.title));
    if (!hit) return [];
    state.mangaDexId = hit.id;
  }
  const chapters = await fetchLatestChapters(state.mangaDexId, 5);
  return chapters.map((c) => ({
    key: chapterKey(c.chapter ? `chapter ${c.chapter}` : c.title || '', c.id),
    title: c.chapter ? `Chapter ${c.chapter}${c.title ? ` — ${c.title}` : ''}` : (c.title || 'New chapter'),
    url: c.url, date: new Date(c.publishAt), source: 'MangaDex',
  }));
}

async function gather(state) {
  const results = await Promise.allSettled([fetchWebtoon(), fetchMangaDex(state)]);
  const items = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') items.push(...r.value);
    else logger.warn(`Regressor tracker source ${i === 0 ? 'Webtoon' : 'MangaDex'} failed: ${r.reason?.message}`);
  });
  const byKey = new Map(); // prefer Webtoon (official) when both have the chapter
  for (const it of items) if (!byKey.has(it.key) || it.source === 'Webtoon') byKey.set(it.key, it);
  return [...byKey.values()];
}

/** Called by /manga regressor: records everything that already exists so only NEW chapters post. */
export async function seedRegressor(state) {
  const items = await gather(state);
  state.seen = [...new Set([...(state.seen || []), ...items.map((i) => i.key)])].slice(-MAX_SEEN);
  return items.length;
}

let running = false;
export async function checkRegressor(client) {
  if (running) return;
  running = true;
  try {
    for (const guildId of client.guilds.cache.keys()) {
      const gc = await getGuildConfig(client, guildId).catch(() => null);
      const state = gc?.regressorTracker;
      if (!state?.channelId) continue;

      const items = await gather(state);
      const seen = new Set(state.seen || []);
      const fresh = items.filter((i) => !seen.has(i.key)).sort((a, b) => a.date - b.date);
      if (!fresh.length) continue;

      const channel = await client.channels.fetch(state.channelId).catch(() => null);
      if (!channel?.isTextBased?.()) { logger.warn(`Regressor channel missing in guild ${guildId}`); continue; }

      for (const ch of fresh) {
        const embed = new EmbedBuilder().setColor(0xC0392B).setTitle(`${TITLE} — ${ch.title}`.slice(0, 256))
          .setURL(ch.url || WEBTOON_PAGE).setDescription(`[Read it here](${ch.url || WEBTOON_PAGE})`)
          .setFooter({ text: `Source: ${ch.source}` }).setTimestamp(ch.date);
        const sent = await channel.send({
          content: state.roleId ? `<@&${state.roleId}> new chapter!` : undefined,
          embeds: [embed],
          allowedMentions: { roles: state.roleId ? [state.roleId] : [] },
        }).catch((e) => { logger.warn(`Regressor post failed: ${e.message}`); return null; });
        if (sent) seen.add(ch.key); // only mark seen if it actually posted -> retries next run
      }

      const latest = await getGuildConfig(client, guildId).catch(() => gc);
      latest.regressorTracker = { ...(latest.regressorTracker || state), seen: [...seen].slice(-MAX_SEEN), mangaDexId: state.mangaDexId };
      await setGuildConfig(client, guildId, latest);
    }
  } catch (e) {
    logger.error('Regressor tracker run failed:', e);
  } finally {
    running = false;
  }
}
