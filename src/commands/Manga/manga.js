import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, EmbedBuilder } from 'discord.js';
import { getGuildConfig, setGuildConfig } from '../../services/config/guildConfig.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { botHasPermission } from '../../utils/permissionGuard.js';
import {
  getTrackerConfig, searchManga, getManga, extractMangaId, seedSeries, originLabel, checkMangaUpdates,
} from '../../services/mangaTrackerService.js';
import { seedRegressor, checkRegressor } from '../../services/regressorTrackerService.js';

const needsManage = (i) =>
  i.memberPermissions?.has(PermissionFlagsBits.ManageGuild) || i.guild.ownerId === i.user.id;

const seriesOption = (o, desc) =>
  o.setName('series').setDescription(desc).setAutocomplete(true).setRequired(true);

export default {
  category: 'Manga',
  slashOnly: true,
  data: new SlashCommandBuilder()
    .setName('manga')
    .setDescription('Get pinged when manga / manhwa / manhua chapters drop')
    .setDMPermission(false)
    .addSubcommand((s) => s.setName('channel').setDescription('Set where chapter updates are posted (Manage Server)')
      .addChannelOption((o) => o.setName('channel').setDescription('Updates channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true))
      .addRoleOption((o) => o.setName('role').setDescription('Optional role pinged on EVERY update')))
    .addSubcommand((s) => s.setName('add').setDescription('Track a series (Manage Server)')
      .addStringOption((o) => seriesOption(o, 'Search by name, or paste a MangaDex link'))
    )
    .addSubcommand((s) => s.setName('remove').setDescription('Stop tracking a series (Manage Server)')
      .addStringOption((o) => seriesOption(o, 'Tracked series')))
    .addSubcommand((s) => s.setName('list').setDescription('Show tracked series'))
    .addSubcommand((s) => s.setName('ping').setDescription('Get pinged for a tracked series')
      .addStringOption((o) => seriesOption(o, 'Tracked series')))
    .addSubcommand((s) => s.setName('unping').setDescription('Stop being pinged for a series')
      .addStringOption((o) => seriesOption(o, 'Tracked series')))
    .addSubcommand((s) => s.setName('regressor').setDescription("Dedicated channel for A Regressor's Tale of Cultivation (Manage Server)")
      .addChannelOption((o) => o.setName('channel').setDescription('Channel just for this series').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true))
      .addRoleOption((o) => o.setName('role').setDescription('Role to ping on every new chapter')))
    .addSubcommand((s) => s.setName('check').setDescription('Check for new chapters right now (Manage Server)')),

  async autocomplete(interaction, client) {
    const focused = interaction.options.getFocused().trim();
    const sub = interaction.options.getSubcommand();
    try {
      if (sub === 'add') {
        if (focused.length < 2) return interaction.respond([]);
        const results = await searchManga(focused, 10);
        return interaction.respond(results.map((m) => ({
          name: `${m.title} (${originLabel(m.origin)})`.slice(0, 100),
          value: m.id,
        })));
      }
      const gc = await getGuildConfig(client, interaction.guildId);
      const { series } = getTrackerConfig(gc);
      const choices = Object.entries(series)
        .filter(([, v]) => v.title.toLowerCase().includes(focused.toLowerCase()))
        .slice(0, 25)
        .map(([id, v]) => ({ name: v.title.slice(0, 100), value: id }));
      return interaction.respond(choices);
    } catch {
      return interaction.respond([]).catch(() => {});
    }
  },

  async execute(interaction, _config, client) {
    await InteractionHelper.safeDefer(interaction, { ephemeral: true });
    const sub = interaction.options.getSubcommand();
    const reply = (p) => InteractionHelper.safeEditReply(interaction, p);

    if (['channel', 'add', 'remove', 'check', 'regressor'].includes(sub) && !needsManage(interaction)) {
      return reply({ content: 'You need **Manage Server** permission for that.' });
    }

    const gc = await getGuildConfig(client, interaction.guildId);
    const cfg = getTrackerConfig(gc);
    const save = async () => { gc.mangaTracker = cfg; await setGuildConfig(client, interaction.guildId, gc); };

    if (sub === 'regressor') {
      const channel = interaction.options.getChannel('channel');
      const role = interaction.options.getRole('role');
      if (!botHasPermission(channel, ['ViewChannel', 'SendMessages', 'EmbedLinks'])) {
        return reply({ content: `I need View Channel, Send Messages and Embed Links in ${channel}.` });
      }
      const prev = gc.regressorTracker || {};
      const state = { ...prev, channelId: channel.id, roleId: role?.id ?? prev.roleId ?? null, seen: prev.seen || [] };
      let count = 0;
      try { count = await seedRegressor(state); } catch { /* still save; next poll retries */ }
      gc.regressorTracker = state;
      await setGuildConfig(client, interaction.guildId, gc);
      return reply({ content: `New chapters of **A Regressor's Tale of Cultivation** will post in ${channel}${state.roleId ? ` and ping <@&${state.roleId}>` : ''}. Checked every 2 minutes (Webtoon + MangaDex). ${count} existing chapters were skipped so nothing old gets spammed.` });
    }

    if (sub === 'channel') {
      const channel = interaction.options.getChannel('channel');
      const role = interaction.options.getRole('role');
      if (!botHasPermission(channel, ['ViewChannel', 'SendMessages', 'EmbedLinks'])) {
        return reply({ content: `I need View Channel, Send Messages and Embed Links in ${channel}.` });
      }
      cfg.channelId = channel.id;
      cfg.pingRoleId = role?.id ?? cfg.pingRoleId;
      await save();
      return reply({ content: `Chapter updates will post in ${channel}${role ? `, pinging ${role}` : ''}. Add series with \`/manga add\`.` });
    }

    if (sub === 'add') {
      if (!cfg.channelId) return reply({ content: 'Set a channel first with `/manga channel`.' });
      const input = interaction.options.getString('series');
      let manga;
      try {
        const id = extractMangaId(input);
        manga = id ? await getManga(id) : (await searchManga(input, 1))[0];
      } catch {
        return reply({ content: 'MangaDex did not respond or the series was not found. Try again in a moment.' });
      }
      if (!manga) return reply({ content: 'No series found for that.' });
      if (cfg.series[manga.id]) return reply({ content: `**${manga.title}** is already tracked.` });
      if (Object.keys(cfg.series).length >= 50) return reply({ content: 'Limit reached: 50 tracked series per server.' });

      const seed = await seedSeries(manga.id);
      cfg.series[manga.id] = { title: manga.title, subscribers: [], ...seed };
      await save();
      const embed = new EmbedBuilder().setColor(0x2ECC71).setTitle(`Now tracking: ${manga.title}`)
        .setURL(manga.url).setDescription(`${originLabel(manga.origin)} • ${manga.status}\nMembers can use \`/manga ping\` to get pinged for it.`);
      if (manga.cover) embed.setThumbnail(manga.cover);
      return reply({ embeds: [embed] });
    }

    if (sub === 'remove') {
      const id = interaction.options.getString('series');
      const entry = cfg.series[id];
      if (!entry) return reply({ content: 'That series is not tracked.' });
      delete cfg.series[id];
      await save();
      return reply({ content: `Stopped tracking **${entry.title}**.` });
    }

    if (sub === 'list') {
      const rows = Object.values(cfg.series);
      if (!rows.length) return reply({ content: 'Nothing tracked yet. Use `/manga add`.' });
      const mine = interaction.user.id;
      return reply({ embeds: [new EmbedBuilder().setColor(0xE67E22).setTitle('Tracked series')
        .setDescription(rows.map((r) => `• **${r.title}** — ${r.subscribers.length} pinged${r.subscribers.includes(mine) ? ' (you)' : ''}`).join('\n').slice(0, 4000))
        .setFooter({ text: cfg.channelId ? 'Updates channel is set' : 'No updates channel set' })] });
    }

    if (sub === 'ping' || sub === 'unping') {
      const id = interaction.options.getString('series');
      const entry = cfg.series[id];
      if (!entry) return reply({ content: 'That series is not tracked here.' });
      const set = new Set(entry.subscribers);
      if (sub === 'ping') set.add(interaction.user.id); else set.delete(interaction.user.id);
      entry.subscribers = [...set];
      await save();
      return reply({ content: sub === 'ping' ? `You will be pinged for **${entry.title}**.` : `No more pings for **${entry.title}**.` });
    }

    if (sub === 'check') {
      await checkMangaUpdates(client);
      await checkRegressor(client);
      return reply({ content: 'Checked. Any new chapters were posted.' });
    }
  },
};
