import { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { playQuery, replyMusicSuccess } from '../../services/music/musicActions.js';
import {
    clearLibrary,
    getCurrentTrackForLibrary,
    getLibraryPage,
    getLibraryTracks,
    removeLibraryTrack,
    resolveTrackForLibrary,
    saveLibraryTrack,
} from '../../services/music/musicLibrary.js';

function formatDuration(ms) {
    if (!ms) return 'Live / unknown length';
    const seconds = Math.floor(ms / 1000);
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function libraryEmbed(title, description) {
    return new EmbedBuilder().setColor(0x5865f2).setTitle(title).setDescription(description).setFooter({ text: 'REGRESSION SOCIETY  •  MUSIC LIBRARY' }).setTimestamp();
}

const BROWSE_PAGE_SIZE = 10;

function buildLibraryBrowsePayload(tracks, requestedPage, userId) {
    const page = getLibraryPage(tracks, requestedPage, BROWSE_PAGE_SIZE);
    const description = page.items.length
        ? page.items.map((track, index) => {
            const number = (page.page - 1) * BROWSE_PAGE_SIZE + index + 1;
            return `**${String(number).padStart(2, '0')}  ${track.title}**\n🎵 ${track.author}  ·  ${formatDuration(track.length)}`;
        }).join('\n\n')
        : 'Your library is empty. Save a song with `/library save` and it will appear here.';

    const embed = new EmbedBuilder()
        .setColor(0x5865f2)
        .setAuthor({ name: 'REGRESSION SOCIETY  /  YOUR COLLECTION' })
        .setTitle(`Music Library  ·  ${page.total} saved`)
        .setDescription(description)
        .setFooter({ text: `PAGE ${page.page} OF ${page.totalPages}  •  PLAY OR QUEUE ANY TRACK BELOW` })
        .setTimestamp();

    if (page.items[0]?.artworkUrl) embed.setThumbnail(page.items[0].artworkUrl);

    // Discord allows at most 5 action rows and 5 buttons per row.
    // Pack 20 song actions into four rows, leaving the fifth for pagination.
    const songButtons = page.items.flatMap((track, index) => {
        const number = (page.page - 1) * BROWSE_PAGE_SIZE + index + 1;
        const label = String(number).padStart(2, '0');
        return [
            new ButtonBuilder()
                .setCustomId(`library_play:${userId}:${track.id}`)
                .setLabel(`Play ${label}`)
                .setEmoji('▶️')
                .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
                .setCustomId(`library_add:${userId}:${track.id}`)
                .setLabel(`Queue ${label}`)
                .setEmoji('➕')
                .setStyle(ButtonStyle.Secondary),
        ];
    });
    const components = [];
    for (let index = 0; index < songButtons.length; index += 5) {
        components.push(new ActionRowBuilder().addComponents(...songButtons.slice(index, index + 5)));
    }

    if (page.totalPages > 1) {
        components.push(new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`library_prev:${userId}:${page.page}`).setLabel('Previous').setEmoji('◀️').setStyle(ButtonStyle.Secondary).setDisabled(page.page <= 1),
            new ButtonBuilder().setCustomId(`library_next:${userId}:${page.page}`).setLabel('Next').setEmoji('▶️').setStyle(ButtonStyle.Secondary).setDisabled(page.page >= page.totalPages),
        ));
    }
    return { embeds: [embed], components };
}

export { buildLibraryBrowsePayload };

export default {
    slashOnly: true,
    category: 'Music',
    data: new SlashCommandBuilder()
        .setName('library')
        .setDescription('Save and play songs from your personal music library')
        .addSubcommand((sub) => sub
            .setName('save')
            .setDescription('Save the currently playing song or search for a song to save')
            .addStringOption((opt) => opt.setName('query').setDescription('Song title or artist (leave empty to save the current song)').setMaxLength(200)))
        .addSubcommand((sub) => sub
            .setName('browse')
            .setDescription('Open your clickable music library') )
        .addSubcommand((sub) => sub
            .setName('list')
            .setDescription('Browse your saved songs')
            .addIntegerOption((opt) => opt.setName('page').setDescription('Page number').setMinValue(1)))
        .addSubcommand((sub) => sub
            .setName('play')
            .setDescription('Play a song from your saved library')
            .addIntegerOption((opt) => opt.setName('number').setDescription('Song number shown by /library list').setRequired(true).setMinValue(1)))
        .addSubcommand((sub) => sub
            .setName('remove')
            .setDescription('Remove a song from your library')
            .addIntegerOption((opt) => opt.setName('number').setDescription('Song number shown by /library list').setRequired(true).setMinValue(1)))
        .addSubcommand((sub) => sub
            .setName('clear')
            .setDescription('Remove every song from your personal library')
            .addBooleanOption((opt) => opt.setName('confirm').setDescription('Confirm permanent removal of all saved songs').setRequired(true))),

    async execute(interaction, _config, client) {
        await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        const action = interaction.options.getSubcommand();
        const userId = interaction.user.id;

        if (action === 'save') {
            const query = interaction.options.getString('query');
            const track = query
                ? await resolveTrackForLibrary(client, interaction, query)
                : getCurrentTrackForLibrary(client, interaction.guild.id);
            const result = await saveLibraryTrack(client, userId, track);
            const message = result.saved
                ? `Saved **${result.track.title}** — ${result.track.author} to your library.`
                : `**${result.track.title}** is already in your library.`;
            return InteractionHelper.safeEditReply(interaction, { embeds: [libraryEmbed(result.saved ? 'Song saved' : 'Already saved', message)] });
        }

        if (action === 'browse') {
            const tracks = await getLibraryTracks(client, userId);
            return InteractionHelper.safeEditReply(interaction, buildLibraryBrowsePayload(tracks, 1, userId));
        }

        if (action === 'list') {
            const tracks = await getLibraryTracks(client, userId);
            if (!tracks.length) {
                return InteractionHelper.safeEditReply(interaction, { embeds: [libraryEmbed('Your music library is empty', 'Save the song playing with `/library save`, or search for one with `/library save query:<song>`.')] });
            }
            const page = getLibraryPage(tracks, interaction.options.getInteger('page') || 1, 10);
            const lines = page.items.map((track) => `**${track.number}. ${track.title}** — ${track.author} · ${formatDuration(track.length)}`);
            const embed = libraryEmbed(`Your music library • ${page.total} song(s)`, lines.join('\n'));
            embed.setFooter({ text: `Page ${page.page}/${page.totalPages} • ${page.total} saved songs • No app-imposed song cap` });
            return InteractionHelper.safeEditReply(interaction, { embeds: [embed] });
        }

        if (action === 'play') {
            const number = interaction.options.getInteger('number');
            const tracks = await getLibraryTracks(client, userId);
            const track = tracks[number - 1];
            if (!track) return InteractionHelper.safeEditReply(interaction, { embeds: [libraryEmbed('Song not found', 'That number is not in your library. Use `/library list` to see the available numbers.')] });
            const result = await playQuery(client, interaction, track.uri || `${track.title} ${track.author}`);
            return replyMusicSuccess(interaction, result.embed);
        }

        if (action === 'remove') {
            const track = await removeLibraryTrack(client, userId, interaction.options.getInteger('number'));
            if (!track) return InteractionHelper.safeEditReply(interaction, { embeds: [libraryEmbed('Song not found', 'Use `/library list` to check the song numbers.')] });
            return InteractionHelper.safeEditReply(interaction, { embeds: [libraryEmbed('Song removed', `Removed **${track.title}** — ${track.author} from your library.`)] });
        }

        if (action === 'clear') {
            if (!interaction.options.getBoolean('confirm')) {
                return InteractionHelper.safeEditReply(interaction, { embeds: [libraryEmbed('Confirmation required', 'Run `/library clear confirm:true` to permanently remove your saved songs.')] });
            }
            const count = await clearLibrary(client, userId);
            return InteractionHelper.safeEditReply(interaction, { embeds: [libraryEmbed('Library cleared', `Removed ${count} saved song(s) from your library.`)] });
        }
    },
};
