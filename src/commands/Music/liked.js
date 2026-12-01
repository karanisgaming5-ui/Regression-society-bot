import { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { getLibraryTracks, getLibraryPage } from '../../services/music/musicLibrary.js';

const PAGE_SIZE = 5;
function buildLikedPayload(tracks, page, userId) {
    const data = getLibraryPage(tracks, page, PAGE_SIZE);
    const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(`♥ Your liked songs (${data.total})`)
        .setDescription(data.items.map((track, i) => `**${i + 1 + (data.page - 1) * PAGE_SIZE}. ${track.title}**\n${track.author}`).join('\n\n') || 'Your liked library is empty. Use `/library save` to add songs.')
        .setFooter({ text: `Page ${data.page}/${data.totalPages} • Use ▶ to play • ＋ to queue` });
    const rows = [];
    if (data.items.length) {
        rows.push(new ActionRowBuilder().addComponents(...data.items.map((track) =>
            new ButtonBuilder().setCustomId(`liked_play:${userId}:${track.id}`).setLabel(`▶ ${track.title}`.slice(0, 80)).setStyle(ButtonStyle.Primary),
        )));
        rows.push(new ActionRowBuilder().addComponents(...data.items.map((track) =>
            new ButtonBuilder().setCustomId(`liked_add:${userId}:${track.id}`).setLabel(`＋ ${track.title}`.slice(0, 80)).setStyle(ButtonStyle.Secondary),
        )));
    }
    if (data.totalPages > 1) {
        rows.push(new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`liked_prev:${userId}:${data.page}`).setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(data.page <= 1),
            new ButtonBuilder().setCustomId(`liked_next:${userId}:${data.page}`).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(data.page >= data.totalPages),
        ));
    }
    return { embeds: [embed], components: rows };
}

export { buildLikedPayload };
export default {
    slashOnly: true,
    category: 'Music',
    data: new SlashCommandBuilder().setName('liked').setDescription('Open your liked songs and play any song with one tap'),
    async execute(interaction, _config, client) {
        await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        const tracks = await getLibraryTracks(client, interaction.user.id);
        return InteractionHelper.safeEditReply(interaction, buildLikedPayload(tracks, 1, interaction.user.id));
    },
};
