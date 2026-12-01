// Player event handlers for Riffy. Adapted from Musicify playerHandler (Apache-2.0).

import { logger } from '../../utils/logger.js';
import { getGuildMusicData, clearUpdateInterval } from './playerStore.js';
import {
    buildNowPlayingEmbed,
    buildPlayerButtonRows,
} from './musicEmbeds.js';

const UPDATE_INTERVAL_MS = 15 * 1000;

async function editOrSendPlayerMessage(client, guildData, channelId, embed, components) {
    const channel = client.channels.cache.get(channelId);
    if (!channel) {
        guildData.playerMessageId = null;
        guildData.playerChannelId = null;
        return;
    }

    const payload = { embeds: [embed], components };

    if (guildData.playerMessageId) {
        try {
            const msg = await channel.messages.fetch(guildData.playerMessageId);
            await msg.edit(payload);
            return;
        } catch {
            guildData.playerMessageId = null;
            guildData.playerChannelId = null;
            clearUpdateInterval(guildData);
        }
    }

    try {
        const newMsg = await channel.send(payload);
        guildData.playerMessageId = newMsg.id;
        guildData.playerChannelId = channel.id;
    } catch (error) {
        logger.error('Failed to send music player message:', error);
    }
}

export async function refreshPlayerMessage(client, guildId) {
    try {
        const player = client.riffy?.players?.get(guildId);
        if (!player?.current) {
            return;
        }

        const guildData = getGuildMusicData(guildId);
        const embed = buildNowPlayingEmbed(player.current, player, guildData);
        const components = buildPlayerButtonRows(player, guildData);
        const channelId = guildData.playerChannelId || player.textChannel;
        await editOrSendPlayerMessage(client, guildData, channelId, embed, components);
    } catch (error) {
        logger.error('Failed to refresh music player message:', error);
    }
}

function startUpdateInterval(client, guildId) {
    const guildData = getGuildMusicData(guildId);
    clearUpdateInterval(guildData);
    guildData.updateInterval = setInterval(() => {
        refreshPlayerMessage(client, guildId);
    }, UPDATE_INTERVAL_MS);
}

function trackIdentity(track) {
    const info = track?.info || {};
    return String(info.uri || `${info.title || ''}|${info.author || ''}`).toLowerCase();
}

async function continueWithSimilarTrack(client, player, guildData) {
    if (guildData.suppressContinuation || guildData.continuationInFlight || guildData.pendingImports > 0) return false;
    const last = player.current || player.previous || guildData.previousTracks.at(-1);
    const info = last?.info || {};
    const title = String(info.title || '').trim();
    const artist = String(info.author || '').trim();
    if (!title || !artist) return false;

    guildData.continuationInFlight = true;
    const recent = new Set([
        ...(guildData.previousTracks || []).map(trackIdentity),
        ...(guildData.recentTrackUris || []),
        trackIdentity(last),
    ]);
    // Deliberately use narrow artist/title-based searches. If the source cannot
    // establish a related result, stay idle rather than inserting unrelated music.
    const queries = [
        `${artist} songs similar to ${title}`,
        `${artist} related songs`,
        `${title} ${artist} similar music`,
    ];
    try {
        for (const query of queries) {
            let result;
            try { result = await resolveWithFallback(client, query, info.requester); }
            catch { continue; }
            const candidates = result?.tracks || [];
            const candidate = candidates.find((track) => {
                const candidateInfo = track?.info || {};
                const identity = trackIdentity(track);
                if (!candidateInfo.title || recent.has(identity)) return false;
                const candidateArtist = String(candidateInfo.author || '').toLowerCase();
                const sourceArtist = artist.toLowerCase();
                const sameArtist = candidateArtist && sourceArtist
                    && (candidateArtist.includes(sourceArtist) || sourceArtist.includes(candidateArtist));
                const sourceGenres = new Set([...(info.genres || []), info.genre].filter(Boolean).map(value => String(value).toLowerCase()));
                const candidateGenres = [...(candidateInfo.genres || []), candidateInfo.genre].filter(Boolean).map(value => String(value).toLowerCase());
                const sharedGenre = candidateGenres.some(genre => sourceGenres.has(genre));
                const sourceStyles = new Set([...(info.styles || []), info.style, ...(info.tags || [])].filter(Boolean).map(value => String(value).toLowerCase()));
                const candidateStyles = [...(candidateInfo.styles || []), candidateInfo.style, ...(candidateInfo.tags || [])].filter(Boolean).map(value => String(value).toLowerCase());
                const sharedStyle = candidateStyles.some(style => sourceStyles.has(style));
                const languageMatches = !info.language || !candidateInfo.language || String(info.language).toLowerCase() === String(candidateInfo.language).toLowerCase();
                return (sameArtist || sharedGenre || sharedStyle) && languageMatches;
            });
            if (!candidate) continue;
            candidate.info.requester = info.requester;
            player.queue.add(candidate);
            if (!player.playing && !player.paused && !player.current) await player.play();
            return true;
        }
    } finally {
        guildData.continuationInFlight = false;
    }
    return false;
}

export function setupPlayerHandler(client) {
    if (!client.riffy) {
        logger.warn('Riffy not initialized; music player handlers not attached.');
        return;
    }

    // Lavalink nodes often flap (reconnect -> error -> reconnect). Throttle all
    // per-node messages to one line per interval, log the first connect only,
    // and skip reconnect noise entirely since it is meaningless during flapping.
    const nodeLogState = new Map();
    const NODE_LOG_INTERVAL_MS = 5 * 60 * 1000;

    const shouldLogNodeEvent = (nodeName) => {
        const prev = nodeLogState.get(nodeName) ?? { lastLogAt: 0, hasConnected: false };
        const now = Date.now();
        if (now - prev.lastLogAt < NODE_LOG_INTERVAL_MS) {
            return false;
        }
        nodeLogState.set(nodeName, { ...prev, lastLogAt: now });
        return true;
    };

    const markNodeConnected = (nodeName) => {
        const prev = nodeLogState.get(nodeName) ?? { lastLogAt: 0, hasConnected: false };
        nodeLogState.set(nodeName, { ...prev, hasConnected: true });
    };

    client.riffy.on('nodeConnect', (node) => {
        const prev = nodeLogState.get(node.name) ?? { lastLogAt: 0, hasConnected: false };
        if (prev.hasConnected) {
            return;
        }
        markNodeConnected(node.name);
        logger.info(`Lavalink node "${node.name}" connected.`);
    });

    client.riffy.on('nodeReconnect', () => {
        // Intentionally silent — reconnect spam is not actionable during flapping.
    });

    client.riffy.on('nodeError', (node, error) => {
        if (!shouldLogNodeEvent(node.name)) {
            return;
        }
        logger.warn(`Lavalink node "${node.name}" error: ${error?.message || error}`);
    });

    client.riffy.on('nodeDisconnect', (node) => {
        if (!shouldLogNodeEvent(node.name)) {
            return;
        }
        logger.warn(`Lavalink node "${node.name}" disconnected.`);
    });

    client.riffy.on('trackStart', async (player, track) => {
        try {
            const guildData = getGuildMusicData(player.guildId);

            // Keep the Lavalink player's loop mode aligned with the stored preference.
            // Skip temporarily clears track-loop so it can advance; restore it here.
            if (guildData.loop && player.loop !== guildData.loop) {
                player.setLoop(guildData.loop);
            }

            guildData.suppressContinuation = false;
            if (player.previous) {
                guildData.previousTracks.push(player.previous);
                guildData.recentTrackUris.add(trackIdentity(player.previous));
                if (guildData.recentTrackUris.size > 40) guildData.recentTrackUris.delete(guildData.recentTrackUris.values().next().value);
                if (guildData.previousTracks.length > 20) {
                    guildData.previousTracks.shift();
                }
            }

            if (guildData.idleTimeout) {
                clearTimeout(guildData.idleTimeout);
                guildData.idleTimeout = null;
            }

            const embed = buildNowPlayingEmbed(track, player, guildData);
            const components = buildPlayerButtonRows(player, guildData);
            const channelId = guildData.playerChannelId || player.textChannel;
            await editOrSendPlayerMessage(client, guildData, channelId, embed, components);
            startUpdateInterval(client, player.guildId);
        } catch (error) {
            logger.error('Music trackStart error:', error);
        }
    });

    client.riffy.on('queueEnd', async (player) => {
        try {
            const guildData = getGuildMusicData(player.guildId);
            clearUpdateInterval(guildData);

            // Explicit /music stop and session cleanup must never invoke continuation.
            if (guildData.suppressContinuation) {
                guildData.suppressContinuation = false;
                return;
            }
            if (guildData.pendingImports > 0) return;

            const continued = await continueWithSimilarTrack(client, player, guildData);
            if (continued) return;

            if (guildData.playerMessageId && guildData.playerChannelId) {
                try {
                    const channel = client.channels.cache.get(guildData.playerChannelId);
                    if (channel) {
                        const msg = await channel.messages.fetch(guildData.playerMessageId);
                        await msg.delete();
                    }
                } catch {
                    // already deleted
                }
                guildData.playerMessageId = null;
                guildData.playerChannelId = null;
            }
            // Keep the voice connection alive while idle. Only /leave or Discord's
            // own forced disconnect should destroy the player.
        } catch (error) {
            logger.error('Music queueEnd error:', error);
        }
    });

    client.riffy.on('playerDisconnect', async (player) => {
        const guildData = getGuildMusicData(player.guildId);
        clearUpdateInterval(guildData);

        if (guildData.playerMessageId && guildData.playerChannelId) {
            try {
                const channel = client.channels.cache.get(guildData.playerChannelId);
                if (channel) {
                    const msg = await channel.messages.fetch(guildData.playerMessageId);
                    await msg.delete();
                }
            } catch {
                // already deleted
            }
        }

        guildData.playerMessageId = null;
        guildData.playerChannelId = null;
        guildData.previousTracks = [];
        guildData.recentTrackUris?.clear();
        guildData.autoPaused = false;
        if (guildData.idleTimeout) {
            clearTimeout(guildData.idleTimeout);
            guildData.idleTimeout = null;
        }
    });

    const triedFallback = new Set();

    client.riffy.on('trackError', async (player, track, payload) => {
        const reason = payload?.exception?.message || payload?.error || 'unknown error';
        logger.error(`Track error in ${player.guildId} for "${track?.info?.title}" on node ${player.node?.name}: ${reason}`);
        const guildData = getGuildMusicData(player.guildId);
        const channel = guildData.playerChannelId ? client.channels.cache.get(guildData.playerChannelId) : null;

        // YouTube often blocks Lavalink servers. Retry the same song on SoundCloud once.
        const key = `${player.guildId}:${track?.info?.identifier || track?.info?.title}`;
        if (track?.info?.title && !triedFallback.has(key) && client.riffy.resolve) {
            triedFallback.add(key);
            if (triedFallback.size > 200) triedFallback.clear();
            try {
                const res = await client.riffy.resolve({
                    query: `${track.info.title} ${track.info.author || ''}`.trim(),
                    source: 'scsearch',
                    requester: track.info.requester,
                });
                const alt = res?.tracks?.[0];
                if (alt) {
                    alt.info.requester = track.info.requester;
                    player.queue.unshift(alt);
                    channel?.send(`YouTube failed for **${track.info.title}** (${reason}). Trying SoundCloud instead...`).catch(() => null);
                    if (!player.playing) player.play();
                    return;
                }
            } catch (error) {
                logger.warn(`SoundCloud fallback failed: ${error.message}`);
            }
        }
        channel?.send(`Failed to play **${track?.info?.title || 'track'}**: ${reason}`).catch(() => null);
    });

    client.riffy.on('trackStuck', async (player, track, payload) => {
        logger.warn(`Track stuck on node ${player.node?.name} in ${player.guildId} for "${track?.info?.title}" (${payload?.thresholdMs}ms)`);
    });
}

export async function shutdownMusic(client) {
    if (!client.riffy?.players) {
        return;
    }

    for (const player of client.riffy.players.values()) {
        try {
            player.destroy();
        } catch (error) {
            logger.debug('Error destroying music player during shutdown:', error.message);
        }
    }
}
