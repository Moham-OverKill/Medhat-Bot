import { getPool } from '../storage/postgres.js';
import { sanitizeError, runInGuildContext } from '../shared.js';
import { logger, sysLog, sysError } from '../utils/logger.js';
import { recordWeeklyMessages, isWeeklySummaryActiveForGuild } from '../cron/weeklySummary.js';
import { configCache as masterConfigCache } from '../storage/config.js';
import { isActivityIgnored } from '../middleware/organize.js';
import {
  isDailyLeaderboardActive,
  departedGuildMembersCache,
  DEPARTED_MEMBER_TTL,
  markMemberDeparted
} from '../commands/leaderboard.js';

// ============================================
// TEXT CHAT: ANTI-SPAM & LENGTH SCALING CONFIGURATION
// ============================================
const MESSAGE_COOLDOWN_MS = 5000; // 5 seconds between valid messages
const MIN_MESSAGE_LENGTH = 5; // Minimum 5 characters
const COMMAND_PREFIXES = ['/', '!', '?', '.', '-', '$', '>']; // Ignore commands

/**
 * Calculate points / XP based on message length and substance
 * - 5 to 24 chars (or attachment): 1 point
 * - 25 to 59 chars: 2 points
 * - 60+ chars: 3 points
 */
export function calculateMessagePoints(content = '', hasAttachments = false, minLengthEnforced = true) {
  const len = (content || '').trim().length;
  if (len >= 60) return 3;
  if (len >= 25) return 2;
  if (!minLengthEnforced && len > 0) return 1;
  if (len >= MIN_MESSAGE_LENGTH || hasAttachments) return 1;
  return 0;
}

// In-memory cache for cooldowns (Key: `${guildId}:${userId}`, Value: timestamp)
const userMessageCooldownCache = new Map();

// In-memory cache for duplicate message checking per channel
// Key: `${guildId}:${channelId}:${userId}`, Value: { content: string, timestamp: number }
const userLastChannelContentCache = new Map();
const CONTENT_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours retention
const CACHE_CLEANUP_INTERVAL = 5 * 60 * 1000; // 5 minutes

// Periodic cleanup to prevent memory leaks
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, timestamp] of userMessageCooldownCache.entries()) {
    if (now - timestamp > MESSAGE_COOLDOWN_MS * 10) {
      userMessageCooldownCache.delete(key);
    }
  }
  for (const [key, data] of userLastChannelContentCache.entries()) {
    if (now - data.timestamp > CONTENT_CACHE_TTL_MS) {
      userLastChannelContentCache.delete(key);
    }
  }
}, CACHE_CLEANUP_INTERVAL);
if (cleanupTimer.unref) cleanupTimer.unref();

// In-memory set of actively tracking voice keys (`${guildId}:${userId}`) to bypass redundant DB checks
const activeVoiceTrackingUsers = new Set();

// In-memory queue for batching message points to PostgreSQL
// Key: `${guildId}:${userId}`, Value: { guildId, userId, username, count, messageCount, lastTime }
const pendingMessageBatch = new Map();
let isFlushingBatch = false;
const BATCH_FLUSH_INTERVAL = 15 * 1000; // 15 seconds

export async function flushMessageBatch() {
  if (pendingMessageBatch.size === 0 || isFlushingBatch) return;
  isFlushingBatch = true;

  const entriesToFlush = Array.from(pendingMessageBatch.values());
  pendingMessageBatch.clear();

  try {
    // 1. Buffer discrete message counts into weekly activity (in-memory batch)
    try {
      for (const entry of entriesToFlush) {
        recordWeeklyMessages(entry.guildId, entry.userId, entry.username, entry.messageCount || 1);
      }
    } catch (_) {}

    // 2. Bulk upsert all entries into user_activity in a single query via UNNEST
    const pool = getPool();
    const userIds = entriesToFlush.map(e => e.userId);
    const guildIds = entriesToFlush.map(e => e.guildId);
    const usernames = entriesToFlush.map(e => e.username);
    const counts = entriesToFlush.map(e => e.count);
    const lastTimes = entriesToFlush.map(e => e.lastTime);
    const lastActives = entriesToFlush.map(e => new Date(e.lastTime));

    await pool.query(
      `INSERT INTO user_activity (user_id, guild_id, username, message_count, last_message_time, last_active)
       SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::int[], $5::bigint[], $6::timestamptz[])
       ON CONFLICT (user_id, guild_id)
       DO UPDATE SET 
         message_count = COALESCE(user_activity.message_count, 0) + EXCLUDED.message_count,
         last_message_time = GREATEST(COALESCE(user_activity.last_message_time, 0), EXCLUDED.last_message_time),
         last_active = GREATEST(user_activity.last_active, EXCLUDED.last_active),
         username = COALESCE(EXCLUDED.username, user_activity.username)`,
      [userIds, guildIds, usernames, counts, lastTimes, lastActives]
    );

    // 3. Dispatch batched Battlepass XP (1 call per active user per 15s instead of on every single message)
    let dispatchedXpCount = 0;
    for (const entry of entriesToFlush) {
      if (entry.passXp && entry.passXp > 0) {
        dispatchedXpCount++;
        import('../commands/settings/pass-engine.js')
          .then(({ awardBattlepassXp }) => awardBattlepassXp(entry.guildId, entry.userId, entry.username, entry.passXp, null, entry.member))
          .catch(err => sysError('Batched Battlepass XP Award Error', err));
      }
    }
    if (dispatchedXpCount > 0) {
      logger.info('ACTIVITY', `Batched Battlepass XP dispatched for ${dispatchedXpCount} user(s)`, {
        userCount: dispatchedXpCount
      });
    }
  } catch (err) {
    // Re-queue entries on failure so no data is lost
    for (const entry of entriesToFlush) {
      const key = `${entry.guildId}:${entry.userId}`;
      const existing = pendingMessageBatch.get(key);
      if (existing) {
        existing.count += entry.count;
        existing.messageCount = (existing.messageCount || 0) + (entry.messageCount || 1);
        existing.lastTime = Math.max(existing.lastTime, entry.lastTime);
        existing.passXp = (existing.passXp || 0) + (entry.passXp || 0);
        if (entry.member && !existing.member) existing.member = entry.member;
      } else {
        pendingMessageBatch.set(key, entry);
      }
    }
    sysError('Batch Message Activity Flush Failed', err);
  } finally {
    isFlushingBatch = false;
  }
}

// Auto flush every 15 seconds
const autoFlushTimer = setInterval(() => {
  flushMessageBatch().catch(err => sysError('Periodic Batch Flush Error', err));
}, BATCH_FLUSH_INTERVAL);
if (autoFlushTimer.unref) autoFlushTimer.unref();

// ============================================
// VOICE CHAT: STOPWATCH CONFIGURATION
// ============================================
const VOICE_POINTS_THRESHOLD_SECONDS = 60; // 1 minute = 1 point
const VOICE_POINTS_REWARD = 1; // Points per threshold
export const VOICE_TICK_INTERVAL_MS = 60000; // Check every 60 seconds

/**
 * Guild config cache to reduce disk I/O
 * Key: guildId (string)
 * Value: {config: Object, timestamp: number}
 * TTL: 5 minutes
 */
const configCache = new Map();
const CONFIG_CACHE_TTL = 5 * 60 * 1000;

export async function getCachedGuildConfig(guildId) {
  const cached = configCache.get(guildId);
  const now = Date.now();

  if (cached && now - cached.timestamp < CONFIG_CACHE_TTL) {
    return cached.config;
  }

  // Circular import avoidance: dynamically import config storage
  const { getGuildConfig } = await import('../storage/config.js');
  const config = await getGuildConfig(guildId);
  configCache.set(guildId, { config, timestamp: now });
  return config;
}

export function invalidateConfigCache(guildId) {
  if (guildId) {
    configCache.delete(guildId);
  } else {
    configCache.clear();
  }
}

/**
 * Synchronous in-memory check to evaluate whether activity tracking
 * (text messages and voice minutes) is required for a specific guild.
 *
 * Tracking is active IF AND ONLY IF at least one of the following is true:
 * 1. MVP auto-awards are enabled (config.enabled === true)
 * 2. Quests are enabled (config.quests_enabled === true || config.missions_enabled === true)
 * 3. Levels / Battle Pass is enabled (config.battlepass_enabled === true)
 * 4. Daily Activity Leaderboard is active (leaderboard_config.daily_channel_id != null)
 * 5. Weekly summary has active subscribers (weeklySummaryActiveGuilds.has(guildId))
 *
 * @param {string} guildId
 * @returns {boolean}
 */
export function isTrackingRequiredForGuild(guildId) {
  if (!guildId) return false;

  const config = masterConfigCache.get(guildId) || configCache.get(guildId)?.config;
  if (config) {
    if (config.enabled === true) return true;
    if (config.quests_enabled === true || config.missions_enabled === true) return true;
    if (config.battlepass_enabled === true) return true;
  }

  if (isDailyLeaderboardActive(guildId)) return true;
  if (isWeeklySummaryActiveForGuild(guildId)) return true;

  return false;
}

/**
 * Clear stale voice tracking data on startup
 * Prevents awarding points for time when bot was offline
 * ALSO clears is_voice_tracking to prevent ghost tracking
 */
export async function clearStaleVoiceTracking() {
  const pool = getPool();
  try {
    const result = await pool.query(`
      UPDATE user_activity 
      SET voice_valid_start = NULL,
          voice_seconds_accumulated = 0,
          is_voice_tracking = FALSE
      WHERE voice_valid_start IS NOT NULL OR is_voice_tracking = TRUE
    `);
    activeVoiceTrackingUsers.clear();
    if (result.rowCount > 0) {
      sysLog('Presence Audit', { detail: `Cleared stale voice tracking for ${result.rowCount} users` });
    }
  } catch (error) {
    sysError('Presence Audit Failed', error, { detail: 'Stale voice tracking' });
  }
}

/**
 * Get guild activity from database
 * Returns a structure compatible with legacy code: { users: Map(...) }
 */
export async function getGuildActivity(guildId) {
  await flushMessageBatch().catch(() => {});
  const pool = getPool();
  const users = new Map();

  try {
    const result = await pool.query(
      `SELECT user_id, username, message_count, voice_minutes, last_active 
       FROM user_activity 
       WHERE guild_id = $1`,
      [guildId]
    );

    for (const row of result.rows) {
      users.set(row.user_id, {
        userId: row.user_id,
        username: row.username,
        messages: parseInt(row.message_count || 0, 10),
        voiceMinutes: parseInt(row.voice_minutes || 0, 10),
        lastActive: row.last_active ? new Date(row.last_active) : new Date()
      });
    }
  } catch (error) {
    sysError('Activity Fetch Failed', error, { guild: guildId });
  }

  return { users };
}

/**
 * Reset guild activity in database (scores only)
 */
export async function resetGuildActivity(guildId) {
  await flushMessageBatch().catch(() => {});
  const pool = getPool();
  const now = Date.now();
  try {
    await pool.query(
      `UPDATE user_activity 
       SET message_count = 0, 
           voice_minutes = 0, 
           voice_seconds_accumulated = 0,
           voice_valid_start = CASE 
             WHEN voice_valid_start IS NOT NULL THEN $2::bigint 
             ELSE NULL 
           END
       WHERE guild_id = $1`,
      [guildId, now]
    );
    invalidateConfigCache(guildId);
  } catch (error) {
    sysError('Activity Reset Failed', error, { guild: guildId });
  }
}

/**
 * Add message point with strict anti-spam checks and batch buffering
 */
export async function addMessagePoint(guild, userId, username, messageContent = '', hasAttachments = false, channelId = null, member = null) {
  if (!guild || !userId) return false;
  if (!isTrackingRequiredForGuild(guild.id)) return false;
  const guildId = guild.id;
  const now = Date.now();
  const userKey = `${guildId}:${userId}`;
  const content = (messageContent || '').trim();

  // 1. Check if channel is ignored for activity
  if (channelId) {
    try {
      if (await isActivityIgnored(guildId, channelId)) return false;
    } catch {}
  }

  // Load guild config for anti-cheat toggles
  const config = await getCachedGuildConfig(guildId);
  const minLengthEnforced = config?.anti_cheat_text_min_length ?? false;
  const cooldownEnforced = config?.anti_cheat_text_cooldown ?? false;
  const duplicatesEnforced = config?.anti_cheat_text_no_duplicates ?? false;
  const prefixesEnforced = config?.anti_cheat_text_no_prefixes ?? false;

  // 2. Minimum length OR valid attachment & calculate length-based points
  const pointsEarned = calculateMessagePoints(content, hasAttachments, minLengthEnforced);
  if (pointsEarned <= 0) return false;

  // 3. Command prefix check (only if text content exists and rule is enabled)
  if (prefixesEnforced && content.length > 0) {
    const firstChar = content.charAt(0);
    if (COMMAND_PREFIXES.includes(firstChar)) return false;
  }

  // 4. Cooldown check (5s per user, only if rule is enabled)
  if (cooldownEnforced) {
    const lastMsgTime = userMessageCooldownCache.get(userKey);
    if (lastMsgTime && (now - lastMsgTime) < MESSAGE_COOLDOWN_MS) return false;
  }

  // 5. Channel-Specific Duplicate Content Check (anti-spam across all systems, only if rule is enabled)
  const contentLower = content.toLowerCase();
  if (contentLower.length > 0 && !hasAttachments) {
    const channelKey = channelId ? `${guildId}:${channelId}:${userId}` : `${guildId}:global:${userId}`;
    if (duplicatesEnforced) {
      const previousEntry = userLastChannelContentCache.get(channelKey);
      if (previousEntry && previousEntry.content === contentLower) {
        sysLog('Anti-Spam Duplicate Message Rejected', {
          user: userId,
          guild: guildId,
          detail: `Channel: ${channelId || 'Global'} | Text: "${contentLower.slice(0, 30)}"`
        });
        return false;
      }
    }
    userLastChannelContentCache.set(channelKey, { content: contentLower, timestamp: now });
  }

  userMessageCooldownCache.set(userKey, now);

  // 6. Buffer into pending batch (scaled by length points for activity, discrete count for weekly summary)
  let rawMsgXp = 0;
  if (config?.battlepass_enabled) {
    const parsedRate = parseInt(config?.battlepass_msg_xp ?? 1, 10);
    if (Number.isFinite(parsedRate) && parsedRate > 0) {
      rawMsgXp = Math.min(1000, parsedRate) * pointsEarned;
    }
  }

  const existingBatch = pendingMessageBatch.get(userKey);
  if (existingBatch) {
    existingBatch.count += pointsEarned;
    existingBatch.messageCount = (existingBatch.messageCount || 0) + 1;
    existingBatch.lastTime = now;
    existingBatch.username = username;
    if (rawMsgXp > 0) existingBatch.passXp = (existingBatch.passXp || 0) + rawMsgXp;
    if (member) existingBatch.member = member;
  } else {
    pendingMessageBatch.set(userKey, {
      guildId,
      userId,
      username,
      count: pointsEarned,
      messageCount: 1,
      lastTime: now,
      passXp: rawMsgXp,
      member: member || null
    });
  }

  // If batch reaches 50 items, flush proactively
  if (pendingMessageBatch.size >= 50) {
    flushMessageBatch().catch(() => {});
  }

  return true;
}

/**
 * Get top active users for MVP selection
 */
export async function getTopActiveUsers(guildId, limit = 1, guildObj = null) {
  await flushMessageBatch().catch(() => {});
  const pool = getPool();
  const users = [];
  const hasMemberCache = Boolean(guildObj && guildObj.members && guildObj.members.cache);

  try {
    const fetchLimit = hasMemberCache ? Math.max(limit * 3, 20) : limit;
    const result = await pool.query(
      `SELECT 
         user_id, 
         username, 
         message_count, 
         voice_minutes, 
         (COALESCE(message_count, 0) + COALESCE(voice_minutes, 0)) AS score,
         last_active 
       FROM user_activity 
       WHERE guild_id = $1 
         AND (COALESCE(message_count, 0) + COALESCE(voice_minutes, 0)) > 0
       ORDER BY score DESC, last_active DESC
       LIMIT $2`,
      [guildId, fetchLimit]
    );

    if (hasMemberCache && result.rows.length > 0) {
      // Warm up member cache targeted only for candidate top active users
      // Skip members already in cache or confirmed departed within TTL
      const now = Date.now();
      const missingUids = result.rows
        .map(r => r.user_id)
        .filter(uid => {
          if (!uid || guildObj.members.cache.has(uid)) return false;
          const departedAt = departedGuildMembersCache.get(`${guildId}:${uid}`);
          if (departedAt && (now - departedAt) < DEPARTED_MEMBER_TTL) return false;
          return true;
        });
      if (missingUids.length > 0) {
        await guildObj.members.fetch({ user: missingUids }).catch(() => null);
        for (const uid of missingUids) {
          if (!guildObj.members.cache.has(uid)) {
            markMemberDeparted(guildId, uid);
          }
        }
      }
    }

    for (const row of result.rows) {
      if (users.length >= limit) break;

      if (hasMemberCache) {
        // Fast in-memory lookup from warm cache
        const member = guildObj.members.cache.get(row.user_id);
        if (!member) {
          markMemberDeparted(guildId, row.user_id);
          // User left the server — zero out daily activity points so they don't clog leaderboard slots, but preserve battlepass_xp
          await pool.query('UPDATE user_activity SET message_count = 0, voice_minutes = 0 WHERE guild_id = $1 AND user_id = $2', [guildId, row.user_id]).catch(() => {});
          continue;
        }
        if (member.user?.bot) continue;
      }

      users.push({
        userId: row.user_id,
        username: row.username,
        messages: parseInt(row.message_count || 0, 10),
        voiceMinutes: parseInt(row.voice_minutes || 0, 10),
        score: parseInt(row.score || 0, 10),
        lastActive: row.last_active ? new Date(row.last_active) : new Date()
      });
    }
  } catch (error) {
    sysError('Activity Fetch Failed', error, { guild: guildId, detail: 'Top users' });
  }

  return users;
}

/**
 * Stop all voice tracking for a guild
 */
export async function stopAllVoiceTracking(guildId) {
  const pool = getPool();
  try {
    await flushAllVoiceTime(guildId);
    await pool.query(
      `UPDATE user_activity 
       SET is_voice_tracking = FALSE,
           voice_valid_start = NULL
       WHERE guild_id = $1`,
      [guildId]
    );
  } catch (error) {
    sysError('Activity Update Failed', error, { guild: guildId, detail: 'Stop all voice tracking' });
  }
}

// ============================================
// VOICE CHAT: EVENT-BASED STOPWATCH SYSTEM
// ============================================

/**
 * Count active human participants in a voice channel.
 * Requires members to be non-bot, unmuted (neither self nor server muted),
 * and undeafened (neither self nor server deafened).
 */
export function countActiveVoiceHumans(channel) {
  if (!channel || !channel.members) return 0;
  const memberList = typeof channel.members.values === 'function'
    ? Array.from(channel.members.values())
    : (Array.isArray(channel.members) ? channel.members : []);

  let count = 0;
  for (const m of memberList) {
    if (!m || m.user?.bot) continue;
    const voice = m.voice;
    if (voice?.selfMute || voice?.serverMute || voice?.selfDeaf || voice?.serverDeaf) continue;
    count++;
  }
  return count;
}

export function isVoiceStateValid(voiceState, config = null) {
  if (!voiceState || !voiceState.channel) return false;

  const noMute = config ? (config.anti_cheat_voice_no_mute ?? false) : false;
  if (noMute && (voiceState.selfMute || voiceState.serverMute)) return false;

  const noDeafen = config ? (config.anti_cheat_voice_no_deafen ?? false) : false;
  if (noDeafen && (voiceState.selfDeaf || voiceState.serverDeaf)) return false;

  const noAfk = config ? (config.anti_cheat_voice_no_afk_channel ?? false) : false;
  if (noAfk && voiceState.guild?.afkChannelId && voiceState.channel.id === voiceState.guild.afkChannelId) return false;

  const minHumans = config ? (config.anti_cheat_voice_min_humans ?? false) : false;
  if (minHumans) {
    if (countActiveVoiceHumans(voiceState.channel) < 2) return false;
  }

  return true;
}

export async function handleVoiceStateChange(guild, oldState, newState) {
  if (!guild) return;
  if (!isTrackingRequiredForGuild(guild.id)) return;
  const member = newState?.member || oldState?.member;
  if (!member || member.user.bot) return;

  const config = await getCachedGuildConfig(guild.id);
  const userId = member.id;
  const username = member.user.username;
  const wasValid = isVoiceStateValid(oldState, config);
  const isNowValid = isVoiceStateValid(newState, config);

  logger.debug('VOICE', `Voice transition: User ${username} (${userId})`, {
    userId,
    guildId: guild.id,
    oldChannel: oldState?.channel?.name || oldState?.channelId || 'none',
    newChannel: newState?.channel?.name || newState?.channelId || 'none',
    isNowValid,
    wasValid
  });

  // Track voice call/session joined toward weekly activity summary
  if (!oldState?.channelId && newState?.channelId) {
    import('../cron/weeklySummary.js')
      .then(({ recordWeeklyVoiceCallJoined }) => recordWeeklyVoiceCallJoined(guild.id, userId, username))
      .catch(() => {});
  }

  if (!wasValid && isNowValid) {
    await startVoiceTracking(guild, userId, username);
  } else if (wasValid && !isNowValid) {
    await pauseVoiceTracking(guild, userId, username, oldState);
  }

  const affectedChannels = new Set();
  if (oldState?.channel) affectedChannels.add(oldState.channel);
  if (newState?.channel) affectedChannels.add(newState.channel);

  for (const channel of affectedChannels) {
    await reevaluateOtherUsersInChannel(guild, channel, userId, config);
  }
}

async function reevaluateOtherUsersInChannel(guild, channel, excludeUserId, config = null) {
  if (!channel) return;
  if (!config) config = await getCachedGuildConfig(guild.id);

  const minHumans = config?.anti_cheat_voice_min_humans ?? false;
  const noMute = config?.anti_cheat_voice_no_mute ?? false;
  const noDeafen = config?.anti_cheat_voice_no_deafen ?? false;
  const noAfk = config?.anti_cheat_voice_no_afk_channel ?? false;

  const humanMembers = channel.members.filter(m => !m.user.bot && m.id !== excludeUserId);
  const activeHumans = countActiveVoiceHumans(channel);
  const hasEnoughPeople = !minHumans || activeHumans >= 2;
  const isAfkChannel = Boolean(guild.afkChannelId && channel.id === guild.afkChannelId);

  for (const [memberId, member] of humanMembers) {
    const voiceState = member.voice;
    const username = member.user.username;

    const shouldBeTracking = hasEnoughPeople &&
      (!noAfk || !isAfkChannel) &&
      (!noMute || (!voiceState.selfMute && !voiceState.serverMute)) &&
      (!noDeafen || (!voiceState.selfDeaf && !voiceState.serverDeaf));

    const pool = getPool();
    const result = await pool.query(
      `SELECT voice_valid_start FROM user_activity WHERE guild_id = $1 AND user_id = $2`,
      [guild.id, memberId]
    );

    const isCurrentlyTracking = result.rows.length > 0 &&
      result.rows[0].voice_valid_start !== null &&
      parseInt(result.rows[0].voice_valid_start) > 0;

    if (shouldBeTracking && !isCurrentlyTracking) {
      await startVoiceTracking(guild, memberId, username);
    } else if (!shouldBeTracking && isCurrentlyTracking) {
      await pauseVoiceTracking(guild, memberId, username, voiceState);
    }
  }
}

async function startVoiceTracking(guild, userId, username) {
  if (!guild || !userId) return;
  const guildId = guild.id;
  const userKey = `${guildId}:${userId}`;
  if (activeVoiceTrackingUsers.has(userKey)) return;
  const now = Date.now();

  try {
    const pool = getPool();
    const check = await pool.query(
      `SELECT voice_valid_start FROM user_activity WHERE guild_id = $1 AND user_id = $2`,
      [guildId, userId]
    );

    const alreadyTracking = check.rows.length > 0 &&
      check.rows[0].voice_valid_start !== null &&
      parseInt(check.rows[0].voice_valid_start) > 0;

    if (alreadyTracking) {
      activeVoiceTrackingUsers.add(userKey);
      return;
    }

    await pool.query(
      `INSERT INTO user_activity (user_id, guild_id, username, voice_valid_start, last_active)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, guild_id)
       DO UPDATE SET 
         voice_valid_start = $4,
         last_active = $5,
         username = $3`,
      [userId, guildId, username, now, new Date(now)]
    );
    activeVoiceTrackingUsers.add(userKey);
  } catch (error) {
    sysError('Activity Update Failed', error, { user: userId, guild: guildId, detail: 'Start voice tracking' });
  }
}

async function pauseVoiceTracking(guild, userId, username, voiceState = null) {
  if (!guild || !userId) return;
  const guildId = guild.id;
  activeVoiceTrackingUsers.delete(`${guildId}:${userId}`);
  const now = Date.now();

  try {
    const pool = getPool();
    const result = await pool.query(
      `SELECT voice_valid_start 
       FROM user_activity 
       WHERE guild_id = $1 AND user_id = $2`,
      [guildId, userId]
    );

    if (result.rows.length === 0) return;

    const row = result.rows[0];
    const validStart = row.voice_valid_start ? parseInt(row.voice_valid_start) : null;
    if (!validStart || validStart <= 0) return;

    const elapsedMs = Math.max(0, now - validStart);
    const elapsedSeconds = Math.floor(elapsedMs / 1000);
    const pointsToAward = Math.max(0, Math.floor(elapsedSeconds / VOICE_POINTS_THRESHOLD_SECONDS)) * VOICE_POINTS_REWARD;

    // ATOMIC UPDATE: Award any completed full minutes, wipe uncompleted seconds to 0, and clear voice_valid_start
    await pool.query(
      `UPDATE user_activity 
       SET voice_valid_start = NULL,
           voice_seconds_accumulated = 0,
           voice_minutes = voice_minutes + $3,
           last_active = $4
       WHERE guild_id = $1 AND user_id = $2`,
      [guildId, userId, pointsToAward, new Date(now)]
    );

    // Battlepass XP hook for voice points — reads voice XP rate from guild config (default: 1)
    if (pointsToAward > 0) {
      sysLog('Voice Session Completed', {
        tag: 'VOICE',
        user: userId,
        guild: guildId,
        detail: `Elapsed: ${Math.round(elapsedSeconds / 60)}m | Minutes Credited: ${pointsToAward}`
      });

      // Record toward weekly activity summary
      import('../cron/weeklySummary.js')
        .then(({ recordWeeklyVoice }) => recordWeeklyVoice(guildId, userId, username, pointsToAward))
        .catch(() => {});

      import('../storage/config.js')
        .then(({ getGuildConfig }) => getGuildConfig(guildId))
        .then(cfg => {
          const rawVoiceXp = parseInt(cfg?.battlepass_voice_xp ?? 1, 10);
          const voiceXpRate = Number.isFinite(rawVoiceXp) && rawVoiceXp > 0 ? Math.min(1000, rawVoiceXp) : 0;
          if (voiceXpRate <= 0) return;
          const totalVoiceXp = pointsToAward * voiceXpRate;
          const voiceMember = voiceState?.member || guild.members.cache.get(userId);
          return import('../commands/settings/pass-engine.js')
            .then(({ awardBattlepassXp }) => awardBattlepassXp(guildId, userId, username, totalVoiceXp, null, voiceMember));
        })
        .catch(err => {
          import('../utils/logger.js').then(({ sysError }) => sysError('Battlepass Voice XP Hook Error', err));
        });
    }

    // NEW: Sync with Quest Engine
    if (pointsToAward > 0) {
      try {
        const { checkVoiceQuest } = await import('./index.js');
        const voiceChannelId = voiceState?.channel?.id || voiceState?.channelId;
        if (voiceChannelId) {
          await checkVoiceQuest(guildId, userId, voiceChannelId, pointsToAward, voiceState);
        }
      } catch {
        // Silent fail
      }
    }
  } catch (error) {
    sysError('Activity Update Failed', error, { user: userId, guild: guildId, detail: 'Pause voice tracking' });
  }
}

export async function voicePointsTick(client) {
  if (!client) return;

  // Flush pending message batch to keep activity in sync
  await flushMessageBatch().catch(() => {});

  // 0. FAST IN-MEMORY IDLE PRE-CHECK:
  // If zero non-bot users are connected to voice channels across all cached guilds,
  // AND there are no active voice tracking sessions in memory, bypass channel sweeps and DB queries.
  let hasVoiceUsers = false;
  for (const guild of client.guilds.cache.values()) {
    if (guild.voiceStates?.cache?.some?.(vs => vs.channelId && !vs.member?.user?.bot)) {
      hasVoiceUsers = true;
      break;
    }
  }

  if (!hasVoiceUsers && activeVoiceTrackingUsers.size === 0) {
    return;
  }

  const pool = getPool();
  const now = Date.now();

  try {
    // 1. SELF-HEALING SWEEP: Scan voice channels to resume valid users who were paused
    for (const [guildId, guild] of client.guilds.cache) {
      if (!isTrackingRequiredForGuild(guildId)) continue;
      const config = await getCachedGuildConfig(guildId);
      const minHumans = config?.anti_cheat_voice_min_humans ?? false;
      const voiceChannels = guild.channels.cache.filter(c => c.isVoiceBased?.() || c.type === 2 || c.type === 13);
      for (const [channelId, channel] of voiceChannels) {
        if (await isActivityIgnored(guildId, channelId)) continue;
        const activeHumans = countActiveVoiceHumans(channel);
        if (!minHumans || activeHumans >= 2) {
          const humanMembers = channel.members?.filter(m => !m.user.bot);
          if (humanMembers) {
            for (const [memberId, member] of humanMembers) {
              if (isVoiceStateValid(member.voice, config)) {
                await startVoiceTracking(guild, memberId, member.user.username);
              }
            }
          }
        }
      }
    }

    // 2. Query all actively tracking users and process point accrual
    const result = await pool.query(
      `SELECT guild_id, user_id, username, voice_valid_start, voice_seconds_accumulated
       FROM user_activity 
       WHERE voice_valid_start IS NOT NULL`
    );

    activeVoiceTrackingUsers.clear();
    for (const r of result.rows) {
      activeVoiceTrackingUsers.add(`${r.guild_id}:${r.user_id}`);
    }

    for (const row of result.rows) {
      await runInGuildContext(row.guild_id, async () => {
        if (!isTrackingRequiredForGuild(row.guild_id)) {
          await stopTrackingUser(pool, row.guild_id, row.user_id, null, 'tracking disabled');
          return;
        }
        const validStart = parseInt(row.voice_valid_start);
        if (!validStart || validStart <= 0) return;

        const guild = client.guilds.cache.get(row.guild_id);
        if (!guild) {
          await stopTrackingUser(pool, row.guild_id, row.user_id, null, 'guild not found');
          return;
        }

        // Fast in-memory voice presence pre-check from guild voiceStates cache
        const voiceState = guild.voiceStates.cache.get(row.user_id);
        if (!voiceState || !voiceState.channelId) {
          await pauseVoiceTracking(guild, row.user_id, row.username, voiceState || null);
          return;
        }

        let member = voiceState.member || guild.members.cache.get(row.user_id);
        if (!member) {
          const departedAt = departedGuildMembersCache.get(`${row.guild_id}:${row.user_id}`);
          if (departedAt && (Date.now() - departedAt) < DEPARTED_MEMBER_TTL) {
            await stopTrackingUser(pool, row.guild_id, row.user_id, guild, 'not in server');
            return;
          }
          try {
            member = await guild.members.fetch(row.user_id);
          } catch (e) {
            markMemberDeparted(row.guild_id, row.user_id);
            await stopTrackingUser(pool, row.guild_id, row.user_id, guild, 'not in server');
            return;
          }
        }

        const voiceChannel = voiceState.channel || guild.channels.cache.get(voiceState.channelId);
        if (!voiceChannel) {
          await pauseVoiceTracking(guild, row.user_id, row.username, voiceState);
          return;
        }

        if (await isActivityIgnored(row.guild_id, voiceState.channelId)) {
          await pauseVoiceTracking(guild, row.user_id, row.username, voiceState);
          return;
        }

        const config = await getCachedGuildConfig(row.guild_id);
        const noMute = config?.anti_cheat_voice_no_mute ?? false;
        const noDeafen = config?.anti_cheat_voice_no_deafen ?? false;
        const noAfk = config?.anti_cheat_voice_no_afk_channel ?? false;
        const minHumans = config?.anti_cheat_voice_min_humans ?? false;

        if (noMute && (voiceState.selfMute || voiceState.serverMute)) {
          const reason = (voiceState.serverDeaf || voiceState.selfDeaf) ? 'Deafened' : 'Muted';
          sysLog('Voice Points Withheld', {
            tag: 'VOICE',
            user: row.user_id,
            guild: row.guild_id,
            detail: `Reason: ${reason}`
          });
          await pauseVoiceTracking(guild, row.user_id, row.username, voiceState);
          return;
        }

        if (noDeafen && (voiceState.selfDeaf || voiceState.serverDeaf)) {
          sysLog('Voice Points Withheld', {
            tag: 'VOICE',
            user: row.user_id,
            guild: row.guild_id,
            detail: 'Reason: Deafened'
          });
          await pauseVoiceTracking(guild, row.user_id, row.username, voiceState);
          return;
        }

        if (noAfk && guild.afkChannelId && voiceChannel.id === guild.afkChannelId) {
          await pauseVoiceTracking(guild, row.user_id, row.username, voiceState);
          return;
        }

        if (minHumans) {
          if (countActiveVoiceHumans(voiceChannel) < 2) {
            await pauseVoiceTracking(guild, row.user_id, row.username, voiceState);
            return;
          }
        }

        // ========== VALIDATION PASSED - AWARD POINTS ==========
        const elapsedMs = Math.max(0, now - validStart);
        const elapsedSeconds = Math.floor(elapsedMs / 1000);

        if (elapsedSeconds >= VOICE_POINTS_THRESHOLD_SECONDS) {
          const completedMinutes = Math.floor(elapsedSeconds / VOICE_POINTS_THRESHOLD_SECONDS);
          const pointsToAward = Math.max(0, completedMinutes * VOICE_POINTS_REWARD);
          const newValidStart = validStart + (completedMinutes * VOICE_POINTS_THRESHOLD_SECONDS * 1000);

          // ATOMIC UPDATE: Consume completed minutes and advance voice_valid_start seamlessly
          // We use a WHERE clause on voice_valid_start to ensure we only update if it hasn't changed
          const updateResult = await pool.query(
            `UPDATE user_activity 
             SET voice_valid_start = $3,
                 voice_seconds_accumulated = 0,
                 voice_minutes = voice_minutes + $4,
                 last_active = $5
             WHERE guild_id = $1 AND user_id = $2 AND voice_valid_start = $6`,
            [row.guild_id, row.user_id, newValidStart, pointsToAward, new Date(now), row.voice_valid_start]
          );

          if (updateResult.rowCount === 0) {
            sysLog('Activity Sync Notice', { user: row.user_id, guild: row.guild_id, detail: 'Atomic update skipped: state changed' });
            return;
          }

          // Record toward weekly activity summary
          if (pointsToAward > 0) {
            import('../cron/weeklySummary.js')
              .then(({ recordWeeklyVoice }) => recordWeeklyVoice(row.guild_id, row.user_id, row.username, pointsToAward))
              .catch(() => {});
          }

          // Battlepass XP hook for voice tick
          import('../storage/config.js')
            .then(({ getGuildConfig }) => getGuildConfig(row.guild_id))
            .then(cfg => {
              const rawVoiceXp = parseInt(cfg?.battlepass_voice_xp ?? 1, 10);
              const voiceXpRate = Number.isFinite(rawVoiceXp) && rawVoiceXp > 0 ? Math.min(1000, rawVoiceXp) : 0;
              if (voiceXpRate <= 0) return;
              const totalVoiceXp = pointsToAward * voiceXpRate;
              return import('../commands/settings/pass-engine.js')
                .then(({ awardBattlepassXp }) => awardBattlepassXp(row.guild_id, row.user_id, row.username, totalVoiceXp, null, member));
            })
            .catch(err => {
              import('../utils/logger.js').then(({ sysError }) => sysError('Battlepass Voice Tick XP Hook Error', err));
            });

          try {
            const { checkVoiceQuest } = await import('./index.js');
            const voiceChannelId = voiceState?.channel?.id;
            if (voiceChannelId) {
              await checkVoiceQuest(row.guild_id, row.user_id, voiceChannelId, pointsToAward, voiceState);
            }
          } catch (e) {
            // Silent fail
          }
        }
      });
    }
  } catch (error) {
    sysError('Activity Heart-Beat Failed', error, { detail: 'Voice points tick' });
  }
}

async function stopTrackingUser(pool, guildId, userId, guild, reason) {
  activeVoiceTrackingUsers.delete(`${guildId}:${userId}`);
  try {
    await pool.query(
      `UPDATE user_activity 
       SET voice_valid_start = NULL, is_voice_tracking = FALSE
       WHERE guild_id = $1 AND user_id = $2`,
      [guildId, userId]
    );
  } catch (e) {}
}

export async function syncVoicePresence(guild) {
  if (!guild) return;
  try {
    const config = await getCachedGuildConfig(guild.id);
    const minHumans = config?.anti_cheat_voice_min_humans ?? false;
    const channels = guild.channels.cache.filter(c => c.isVoiceBased());
    for (const [id, channel] of channels) {
      const activeHumans = countActiveVoiceHumans(channel);
      if (!minHumans || activeHumans >= 2) {
        const humanMembers = channel.members.filter(m => !m.user.bot);
        for (const [memberId, member] of humanMembers) {
          if (isVoiceStateValid(member.voice, config)) {
            await startVoiceTracking(guild, memberId, member.user.username);
          }
        }
      }
    }
  } catch (error) {
    sysError('Presence Audit Failed', error, { guild: guild.id, detail: 'Initial voice sync' });
  }
}

export async function flushAllVoiceTime(guildId) {
  const pool = getPool();
  const now = Date.now();

  try {
    const result = await pool.query(
      `SELECT user_id, username, voice_valid_start 
       FROM user_activity 
       WHERE guild_id = $1 AND voice_valid_start IS NOT NULL`,
      [guildId]
    );

    for (const row of result.rows) {
      const validStart = parseInt(row.voice_valid_start);
      if (!validStart || validStart <= 0) continue;

      const elapsedMs = Math.max(0, now - validStart);
      const elapsedSeconds = Math.floor(elapsedMs / 1000);
      const pointsToAward = Math.max(0, Math.floor(elapsedSeconds / VOICE_POINTS_THRESHOLD_SECONDS)) * VOICE_POINTS_REWARD;

      // ATOMIC UPDATE: Consume valid time, reset buffer to 0, and clear voice_valid_start
      await pool.query(
        `UPDATE user_activity 
         SET voice_valid_start = NULL,
             voice_seconds_accumulated = 0,
             voice_minutes = voice_minutes + $3
         WHERE guild_id = $1 AND user_id = $2`,
        [guildId, row.user_id, pointsToAward]
      );

      // Record toward weekly activity summary
      if (pointsToAward > 0) {
        import('../cron/weeklySummary.js')
          .then(({ recordWeeklyVoice }) => recordWeeklyVoice(guildId, row.user_id, row.username, pointsToAward))
          .catch(() => {});
      }
    }
  } catch (error) {
    sysError('Activity Flush Failed', error, { guild: guildId, detail: 'Flush all voice time' });
  }
}
