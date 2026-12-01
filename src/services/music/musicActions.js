import { once } from 'node:events';
import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import { successEmbed } from '../../utils/embeds.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { botHasPermission } from '../../utils/permissionGuard.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';
import { getGuildMusicData, clearUpdateInterval } from './playerStore.js';
import { canControlMusic, requireVoiceChannel, VOICE_CHANNEL_DENIAL } from './permissions.js';
import {
    buildNowPlayingEmbed,
    buildQueueEmbed,
    buildQueuePaginationRow,
    getQueuePageSize,
} from './musicEmbeds.js';
import { refreshPlayerMessage } from './playerHandler.js';
import { getSpotifyTracks, isSpotifyLink, MAX_SPOTIFY_TRACKS } from './spotify.js';

const PLAYER_CONNECT_TIMEOUT_MS = 12_000;

function getConnectedLavalinkNodes(client) {
    if (!client.riffy?.nodeMap) {
        return [];
    }

    return [...client.riffy.nodeMap.values()].filter((node) => node.connected);
}

export function assertLavalinkNodeAvailable(client) {
    if (!getConnectedLavalinkNodes(client).length) {
        throw new TitanBotError(
            'Lavalink unavailable',
            ErrorTypes.CONFIGURATION,
            'Music is temporarily unavailable — no Lavalink nodes are connected. Try again shortly or configure your own Lavalink server.',
        );
    }
}

function assertBotVoicePermissions(channel) {
    if (!channel) {
        throw new TitanBotError(
            'Voice channel unavailable',
            ErrorTypes.CONFIGURATION,
            'Could not access that voice channel.',
        );
    }

    if (!botHasPermission(channel, [PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
        throw new TitanBotError(
            'Missing voice permissions',
            ErrorTypes.PERMISSION,
            'I need **Connect** and **Speak** permissions in your voice channel.',
        );
    }
}

async function waitForPlayerConnection(player) {
    if (player.connected) {
        return;
    }

    try {
        await player.connection.resolve();
    } catch {
        // Fall through to event-based wait below.
    }

    if (player.connected) {
        return;
    }

    try {
        await once(player, 'connectionRestored', {
            signal: AbortSignal.timeout(PLAYER_CONNECT_TIMEOUT_MS),
        });
    } catch {
        // Timed out waiting for Lavalink to confirm the voice session.
    }

    if (!player.connected) {
        throw new TitanBotError(
            'Voice connection failed',
            ErrorTypes.CONFIGURATION,
            `Could not get audio flowing through Lavalink node **${player.node?.name || 'unknown'}**. The node may be down or too old for Discord's required voice encryption (DAVE). Try again, or switch to your own up-to-date Lavalink node.`,
        );
    }
}

async function startPlayback(player) {
    await waitForPlayerConnection(player);
    await player.play();
}

export function getPlayer(client, guildId) {
    return client.riffy?.players?.get(guildId) || null;
}

export function assertRiffyAvailable(client) {
    if (!client.riffy) {
        throw new TitanBotError(
            'Lavalink not configured',
            ErrorTypes.CONFIGURATION,
            'Music is unavailable — Lavalink is not configured.',
        );
    }
}

export function assertInVoice(member) {
    if (!requireVoiceChannel(member)) {
        throw new TitanBotError(
            'Not in voice channel',
            ErrorTypes.USER_INPUT,
            'You need to be in a voice channel.',
        );
    }
}

export function assertCanControl(member, player) {
    if (!canControlMusic(member, player)) {
        throw new TitanBotError(
            'Wrong voice channel',
            ErrorTypes.PERMISSION,
            VOICE_CHANNEL_DENIAL,
        );
    }
}

export async function ensurePlayer(client, interaction) {
    assertRiffyAvailable(client);
    assertLavalinkNodeAvailable(client);
    assertInVoice(interaction.member);

    const guildId = interaction.guild.id;
    const guildData = getGuildMusicData(guildId);
    let player = getPlayer(client, guildId);

    if (!player) {
        player = client.riffy.createConnection({
            guildId,
            voiceChannel: interaction.member.voice.channel.id,
            textChannel: interaction.channel.id,
            deaf: true,
        });
        guildData.playerChannelId = interaction.channel.id;
    }

    player.setVolume(guildData.volume);
    return { player, guildData };
}


const EMPTY_LOAD_TYPES = new Set(['empty', 'error', 'NO_MATCHES', 'LOAD_FAILED']);
const FALLBACK_SOURCES = ['ytsearch', 'scsearch'];

/**
 * Resolve a query; if the default source (YouTube Music) finds nothing or the node
 * errors (very common on public/free Lavalink nodes), retry other sources.
 */
export async function resolveWithFallback(client, query, requester) {
    const isUrl = /^https?:\/\//i.test(query);
    let result = null;
    let lastError = null;

    try {
        result = await client.riffy.resolve({ query, requester });
    } catch (error) {
        lastError = error;
    }

    if (!isUrl && (!result || EMPTY_LOAD_TYPES.has(result.loadType) || !result.tracks?.length)) {
        for (const source of FALLBACK_SOURCES) {
            try {
                const retry = await client.riffy.resolve({ query, source, requester });
                if (retry && !EMPTY_LOAD_TYPES.has(retry.loadType) && retry.tracks?.length) {
                    return retry;
                }
            } catch (error) {
                lastError = error;
            }
        }
    }

    if (!result) {
        throw new TitanBotError(
            'Search failed',
            ErrorTypes.CONFIGURATION,
            `The music node failed to search (${lastError?.message || 'no response'}). Try again, or use a different Lavalink node.`,
        );
    }
    return result;
}

function isDuplicateTrack(player, track) {
    const uri = track?.info?.uri;
    if (!uri) {
        return false;
    }
    if (player.current?.info?.uri === uri) {
        return true;
    }
    return player.queue.some((existing) => existing.info?.uri === uri);
}

export async function joinVoiceChannel(client, interaction) {
    assertRiffyAvailable(client);
    assertInVoice(interaction.member);

    const guildId = interaction.guild.id;
    const guildData = getGuildMusicData(guildId);
    const channel = interaction.member.voice.channel;
    assertBotVoicePermissions(channel);
    let player = getPlayer(client, guildId);

    if (player && player.voiceChannel !== channel.id) {
        try {
            player.destroy();
        } catch {
            // player may already be gone
        }
        player = null;
    }

    if (!player) {
        player = client.riffy.createConnection({
            guildId,
            voiceChannel: channel.id,
            textChannel: interaction.channel.id,
            deaf: true,
        });
        guildData.playerChannelId = interaction.channel.id;
    }

    player.setVolume(guildData.volume);

    return successEmbed(
        'Joined Voice Channel',
        `Connected to **${channel.name}**. Use /play to start music, or /music for playback controls.`,
    );
}

async function addResolvedPlaylist(player, tracks, requester, name = 'Playlist') {
    const usable = (tracks || []).slice(0, MAX_SPOTIFY_TRACKS);
    if (!usable.length) throw new TitanBotError('Empty playlist', ErrorTypes.USER_INPUT, 'No playable tracks were found in that playlist.');
    let added = 0;
    let skipped = 0;
    for (const track of usable) {
        track.info.requester = requester;
        if (isDuplicateTrack(player, track)) { skipped += 1; continue; }
        player.queue.add(track);
        added += 1;
        // Start the first song immediately; don't wait for the rest of the queue to be built.
        if (added === 1 && !player.playing && !player.paused) await startPlayback(player);
    }
    return { added, skipped, total: usable.length, name };
}

async function importSpotifyPlaylist(client, interaction, query, player) {
    const guildData = getGuildMusicData(interaction.guild.id);
    // Start the Lavalink full-playlist request and Spotify's public tracklist fetch in parallel.
    // The first song can then start from the public tracklist without waiting for the full resolver.
    const directPromise = Promise.race([
        resolveWithFallback(client, query, interaction.user).catch(() => null),
        new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);
    const embedPromise = getSpotifyTracks(query).then((playlist) => ({ ok: true, playlist })).catch((error) => ({ ok: false, error }));
    const firstOutcome = await Promise.race([
        directPromise.then((result) => ({ type: 'direct', result })),
        embedPromise.then((result) => ({ type: 'embed', result })),
    ]);

    // A complete Lavalink playlist wins immediately; this also supports private
    // playlists when the configured node has Spotify source access.
    if (firstOutcome.type === 'direct' && firstOutcome.result && ['playlist', 'PLAYLIST_LOADED'].includes(firstOutcome.result.loadType) && firstOutcome.result.tracks?.length) {
        const imported = await addResolvedPlaylist(player, firstOutcome.result.tracks, interaction.user, firstOutcome.result.playlistInfo?.name || 'Spotify playlist');
        return { embed: successEmbed('Spotify playlist added', `**${imported.name}**\nStarted playback immediately and added ${imported.added} of ${imported.total} tracks${imported.skipped ? `; skipped ${imported.skipped} duplicates` : ''}.`) };
    }

    let embedResult = firstOutcome.type === 'embed' ? firstOutcome.result : await embedPromise;
    if (!embedResult.ok) {
        const direct = await directPromise;
        if (direct && ['playlist', 'PLAYLIST_LOADED'].includes(direct.loadType) && direct.tracks?.length) {
            const imported = await addResolvedPlaylist(player, direct.tracks, interaction.user, direct.playlistInfo?.name || 'Spotify playlist');
            return { embed: successEmbed('Spotify playlist added', `**${imported.name}**\nStarted playback immediately and added ${imported.added} of ${imported.total} tracks${imported.skipped ? `; skipped ${imported.skipped} duplicates` : ''}.`) };
        }
        throw embedResult.error;
    }
    const playlist = embedResult.playlist;
    const queries = playlist.queries.slice(0, MAX_SPOTIFY_TRACKS);
    if (!queries.length) throw new TitanBotError('Empty Spotify playlist', ErrorTypes.USER_INPUT, 'Spotify did not provide any playable tracks for that playlist.');

    const firstResult = await resolveWithFallback(client, queries[0], interaction.user);
    const firstTrack = firstResult?.tracks?.[0];
    if (!firstTrack) throw new TitanBotError('First track unavailable', ErrorTypes.USER_INPUT, 'I could read the playlist, but could not find a playable first song.');
    firstTrack.info.requester = interaction.user;
    if (!isDuplicateTrack(player, firstTrack)) {
        player.queue.add(firstTrack);
        if (!player.playing && !player.paused) await startPlayback(player);
    }

    const remaining = queries.slice(1);
    guildData.pendingImports = (guildData.pendingImports || 0) + 1;
    void (async () => {
        // If the Lavalink Spotify source returns a complete playlist, use that result
        // (which can include more than the public embed's visible track window).
        const direct = await directPromise;
        if (direct && ['playlist', 'PLAYLIST_LOADED'].includes(direct.loadType) && direct.tracks?.length) {
            await addResolvedPlaylist(player, direct.tracks, interaction.user, direct.playlistInfo?.name || playlist.name);
            return;
        }

        let cursor = 0;
        const concurrency = 4;
        while (cursor < remaining.length) {
            const batch = remaining.slice(cursor, cursor + concurrency);
            cursor += batch.length;
            const resolved = await Promise.all(batch.map(async (songQuery) => {
                try {
                    const result = await resolveWithFallback(client, songQuery, interaction.user);
                    return result?.tracks?.[0] || null;
                } catch (error) {
                    console.warn('[Music] Spotify playlist track resolution failed:', error?.message || error);
                    return null;
                }
            }));
            for (const track of resolved) {
                if (!track) continue;
                track.info.requester = interaction.user;
                if (!isDuplicateTrack(player, track)) player.queue.add(track);
            }
        }
    })().catch((error) => console.error('[Music] Spotify background queue import failed:', error)).finally(async () => {
        guildData.pendingImports = Math.max(0, (guildData.pendingImports || 1) - 1);
        if (!guildData.pendingImports && player.queue.length && !player.playing && !player.paused && !player.current) {
            try { await startPlayback(player); } catch (error) { console.error('[Music] Could not resume Spotify queue:', error); }
        }
    });

    return { embed: successEmbed('Spotify playlist started', `**${playlist.name}**\n▶ Started **${firstTrack.info.title}**. The remaining ${remaining.length} track(s) are being added to the queue in the background. The full available tracklist is being imported in order; unavailable tracks are skipped.`) };
}

export async function addQueryToQueue(client, interaction, query) {
    const { player } = await ensurePlayer(client, interaction);
    const result = await resolveWithFallback(client, query, interaction.user);
    const track = result?.tracks?.[0];
    if (!track) throw new TitanBotError('No results', ErrorTypes.USER_INPUT, 'No playable track was found.');
    track.info.requester = interaction.user;
    if (isDuplicateTrack(player, track)) {
        throw new TitanBotError('Duplicate track', ErrorTypes.USER_INPUT, `**${track.info.title}** is already playing or queued.`);
    }
    const startNow = !player.playing && !player.paused && !player.current;
    player.queue.add(track);
    if (startNow) await startPlayback(player);
    return { track, started: startNow };
}

export async function playQuery(client, interaction, query) {
    const { player, guildData } = await ensurePlayer(client, interaction);

    if (isSpotifyLink(query) && /playlist|album/i.test(query)) {
        return importSpotifyPlaylist(client, interaction, query, player);
    }

    const result = await resolveWithFallback(client, query, interaction.user);

    const { loadType, tracks, playlistInfo } = result;

    if (loadType === 'playlist' || loadType === 'PLAYLIST_LOADED') {
        const playlist = await addResolvedPlaylist(player, tracks, interaction.user, playlistInfo?.name || 'Playlist');
        return {
            embed: successEmbed(
                'Playlist Added',
                `**${playlist.name}**\nAdded ${playlist.added} of ${playlist.total} track(s).${playlist.skipped ? ` Skipped ${playlist.skipped} duplicate(s).` : ''}`,
            ),
        };
    }

    if (
        loadType === 'search'
        || loadType === 'track'
        || loadType === 'SEARCH_RESULT'
        || loadType === 'TRACK_LOADED'
    ) {
        const track = tracks?.[0];
        if (!track) {
            throw new TitanBotError('No results', ErrorTypes.USER_INPUT, 'No results found for that query.');
        }

        if (isDuplicateTrack(player, track)) {
            throw new TitanBotError(
                'Duplicate track',
                ErrorTypes.USER_INPUT,
                `**${track.info.title}** is already in the queue or playing.`,
            );
        }

        track.info.requester = interaction.user;

        const willPlayNow = !player.playing && !player.paused;
        player.queue.add(track);
        const queuePosition = player.queue.length;

        if (willPlayNow) {
            await startPlayback(player);
        }

        return {
            embed: successEmbed(
                willPlayNow ? 'Now Playing' : 'Track Added',
                willPlayNow
                    ? `**${track.info.title}**\n${track.info.author}`
                    : `**${track.info.title}**\n${track.info.author}\nPosition: #${queuePosition} in queue`,
            ),
        };
    }

    throw new TitanBotError('No results', ErrorTypes.USER_INPUT, `No results found. (loadType: ${loadType})`);
}

export async function skipTrack(client, interaction) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.current) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'Nothing is playing right now.');
    }
    assertCanControl(interaction.member, player);
    const title = player.current.info?.title || 'Unknown';
    // Under track-loop, stop() would replay the same track. Clear it so the skip
    // advances; trackStart re-applies the stored loop mode to the next track.
    if (player.loop === 'track') {
        player.setLoop('none');
    }
    player.stop();
    return successEmbed('Skipped', `Skipped **${title}**.`);
}

export async function stopPlayback(client, interaction) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'No active music player.');
    }
    assertCanControl(interaction.member, player);

    const guildData = getGuildMusicData(interaction.guild.id);
    const queueLength = player.queue?.length || 0;

    if (queueLength >= 5 && guildData.stopConfirmPending !== interaction.user.id) {
        guildData.stopConfirmPending = interaction.user.id;
        setTimeout(() => {
            if (guildData.stopConfirmPending === interaction.user.id) {
                guildData.stopConfirmPending = null;
            }
        }, 15000);
        return successEmbed(
            'Confirm Stop',
            `There are **${queueLength}** tracks in the queue. Run **/music stop** again within 15 seconds to confirm.`,
        );
    }

    guildData.stopConfirmPending = null;
    guildData.suppressContinuation = true;
    await destroyPlayerSession(client, interaction.guild.id, player, guildData);
    return successEmbed('Stopped', 'Playback stopped and the queue was cleared.');
}

export async function applyPause(client, guildId) {
    const player = getPlayer(client, guildId);
    if (!player?.current || player.paused) {
        return false;
    }

    player.pause(true);
    await refreshPlayerMessage(client, guildId);
    return true;
}

export async function applyResume(client, guildId) {
    const player = getPlayer(client, guildId);
    if (!player?.current || !player.paused) {
        return false;
    }

    player.pause(false);
    await refreshPlayerMessage(client, guildId);
    return true;
}

export async function pausePlayback(client, interaction) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.current) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'Nothing is playing right now.');
    }
    assertCanControl(interaction.member, player);

    if (player.paused) {
        throw new TitanBotError('Already paused', ErrorTypes.USER_INPUT, 'Playback is already paused.');
    }

    await applyPause(client, interaction.guild.id);
    return successEmbed('Paused', 'Playback paused.');
}

export async function resumePlayback(client, interaction) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.current) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'Nothing is playing right now.');
    }
    assertCanControl(interaction.member, player);

    if (!player.paused) {
        throw new TitanBotError('Not paused', ErrorTypes.USER_INPUT, 'Playback is not paused.');
    }

    await applyResume(client, interaction.guild.id);
    return successEmbed('Resumed', 'Playback resumed.');
}

export async function shuffleQueue(client, interaction) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.queue?.length) {
        throw new TitanBotError('Empty queue', ErrorTypes.USER_INPUT, 'The queue is empty.');
    }
    assertCanControl(interaction.member, player);
    player.queue.shuffle();
    getGuildMusicData(interaction.guild.id).shuffle = true;
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Shuffled', 'The queue has been shuffled.');
}

export async function setLoopMode(client, interaction, mode) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'No active music player.');
    }
    assertCanControl(interaction.member, player);

    const guildData = getGuildMusicData(interaction.guild.id);
    guildData.loop = mode;
    player.setLoop(mode);

    const labels = { none: 'Off', track: 'Track', queue: 'Queue' };
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Loop Updated', `Loop mode set to **${labels[mode] || mode}**.`);
}

export async function toggleLoop(client, interaction) {
    const guildData = getGuildMusicData(interaction.guild.id);
    const next = guildData.loop === 'none' ? 'track' : guildData.loop === 'track' ? 'queue' : 'none';
    return setLoopMode(client, interaction, next);
}

export async function setVolume(client, interaction, volume) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'No active music player.');
    }
    assertCanControl(interaction.member, player);

    const guildData = getGuildMusicData(interaction.guild.id);
    guildData.volume = Math.max(0, Math.min(100, volume));
    player.setVolume(guildData.volume);
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Volume Updated', `Volume set to **${guildData.volume}%**.`);
}

export async function adjustVolume(client, interaction, delta) {
    const guildData = getGuildMusicData(interaction.guild.id);
    return setVolume(client, interaction, guildData.volume + delta);
}

export async function seekTrack(client, interaction, seconds) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.current) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'Nothing is playing right now.');
    }
    assertCanControl(interaction.member, player);

    const info = player.current.info || {};
    if (info.isStream || info.isSeekable === false) {
        throw new TitanBotError(
            'Not seekable',
            ErrorTypes.USER_INPUT,
            'This track cannot be seeked (it may be a live stream).',
        );
    }

    const position = Math.max(0, seconds * 1000);
    if (info.length && position > info.length) {
        throw new TitanBotError(
            'Seek out of range',
            ErrorTypes.USER_INPUT,
            `You can only seek up to ${Math.floor(info.length / 1000)}s for this track.`,
        );
    }

    player.seek(position);
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Seeked', `Seeked to **${seconds}s**.`);
}

export async function removeFromQueue(client, interaction, index) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.queue?.length) {
        throw new TitanBotError('Empty queue', ErrorTypes.USER_INPUT, 'The queue is empty.');
    }
    assertCanControl(interaction.member, player);

    const queueIndex = index - 1;
    if (queueIndex < 0 || queueIndex >= player.queue.length) {
        throw new TitanBotError('Invalid index', ErrorTypes.USER_INPUT, `Invalid queue position. Queue has ${player.queue.length} track(s).`);
    }

    const removed = player.queue[queueIndex];
    player.queue.remove(queueIndex);
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Removed', `Removed **${removed.info?.title || 'track'}** from the queue.`);
}

export async function moveInQueue(client, interaction, from, to) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.queue?.length) {
        throw new TitanBotError('Empty queue', ErrorTypes.USER_INPUT, 'The queue is empty.');
    }
    assertCanControl(interaction.member, player);

    const fromIndex = from - 1;
    const toIndex = to - 1;
    if (fromIndex < 0 || fromIndex >= player.queue.length || toIndex < 0 || toIndex >= player.queue.length) {
        throw new TitanBotError('Invalid index', ErrorTypes.USER_INPUT, 'Invalid queue positions.');
    }

    const track = player.queue[fromIndex];
    player.queue.remove(fromIndex);
    player.queue.splice(toIndex, 0, track);
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Moved', `Moved **${track.info?.title || 'track'}** to position #${to}.`);
}

export async function clearQueue(client, interaction) {
    const player = getPlayer(client, interaction.guild.id);
    if (!player?.queue?.length) {
        throw new TitanBotError('Empty queue', ErrorTypes.USER_INPUT, 'The queue is already empty.');
    }
    assertCanControl(interaction.member, player);
    player.queue.clear();
    await refreshPlayerMessage(client, interaction.guild.id);
    return successEmbed('Queue Cleared', 'All queued tracks were removed.');
}

export function buildNowPlayingReply(client, guildId) {
    const player = getPlayer(client, guildId);
    if (!player?.current) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'Nothing is playing right now.');
    }
    const guildData = getGuildMusicData(guildId);
    return {
        embeds: [buildNowPlayingEmbed(player.current, player, guildData)],
    };
}

export function buildQueueReply(client, guildId, page = 0) {
    const player = getPlayer(client, guildId);
    if (!player) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'No active music player.');
    }

    const totalPages = Math.max(1, Math.ceil((player.queue?.length || 0) / getQueuePageSize()));
    const safePage = Math.min(Math.max(page, 0), totalPages - 1);

    return {
        embeds: [buildQueueEmbed(player.queue, player.current, safePage)],
        components: totalPages > 1 ? [buildQueuePaginationRow(safePage, totalPages)] : [],
        page: safePage,
        totalPages,
    };
}

export async function destroyPlayerSession(client, guildId, player, guildData, { forceDisconnect = false } = {}) {
    clearUpdateInterval(guildData);
    if (guildData.idleTimeout) {
        clearTimeout(guildData.idleTimeout);
        guildData.idleTimeout = null;
    }

    guildData.previousTracks = [];
    guildData.stopConfirmPending = null;
    if (!forceDisconnect) guildData.suppressContinuation = true;
    guildData.autoPaused = false;
    guildData.queuePages?.clear();

    if (guildData.playerMessageId && guildData.playerChannelId) {
        try {
            const channel = client.channels.cache.get(guildData.playerChannelId);
            if (channel) {
                const msg = await channel.messages.fetch(guildData.playerMessageId);
                await msg.delete();
            }
        } catch {
            // message already deleted
        }
    }

    guildData.playerMessageId = null;
    guildData.playerChannelId = null;

    if (player) {
        player.queue.clear();
        player.stop();
        if (forceDisconnect) player.destroy();
    }
}

export async function leaveVoiceChannel(client, interaction) {
    assertRiffyAvailable(client);

    const guildId = interaction.guild.id;
    const player = getPlayer(client, guildId);
    if (!player) {
        throw new TitanBotError('No player', ErrorTypes.USER_INPUT, 'I am not in a voice channel.');
    }
    assertCanControl(interaction.member, player);

    const channel = interaction.guild.channels.cache.get(player.voiceChannel);
    const channelName = channel?.name || 'voice channel';
    const guildData = getGuildMusicData(guildId);

    await destroyPlayerSession(client, guildId, player, guildData, { forceDisconnect: true });

    return successEmbed('Left Voice Channel', `Disconnected from **${channelName}**.`);
}

export async function replyMusicSuccess(interaction, embed) {
    const options = { embeds: [embed] };
    if (!interaction._isPrefixCommand) {
        options.flags = MessageFlags.Ephemeral;
    }
    await InteractionHelper.safeReply(interaction, options);
}
