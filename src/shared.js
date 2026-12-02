// Shared utility helpers for the MVP bot
import { PermissionFlagsBits, MessageFlags } from 'discord.js';
import { toSingular, toPlural, inflectByCount, toDisplayLabel, toInlineLabel } from './utils/inflection.js';
export { toDisplayLabel, toInlineLabel };

export const DANGEROUS_PERMISSIONS = [
  PermissionFlagsBits.Administrator,
  PermissionFlagsBits.ManageGuild,
  PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels,
  PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.BanMembers,
  PermissionFlagsBits.ManageWebhooks,
  PermissionFlagsBits.ManageGuildExpressions,
  PermissionFlagsBits.MentionEveryone,
  PermissionFlagsBits.ModerateMembers,
  PermissionFlagsBits.ManageMessages,
  PermissionFlagsBits.ViewAuditLog
];

/**
 * Checks whether a Discord role has any dangerous or elevated administrative permissions.
 * @param {import('discord.js').Role} role
 * @returns {boolean}
 */
export function hasAnyDangerousPermission(role) {
  if (!role || !role.permissions) return false;
  return DANGEROUS_PERMISSIONS.some(perm => role.permissions.has(perm));
}

const SNOWFLAKE_REGEX = /^(\d{17,20})$/;

/**
 * Validates whether a value is a Discord snowflake ID.
 * @param {string} value
 * @returns {boolean}
 */
export function isValidSnowflake(value) {
  if (typeof value !== 'string') return false;
  return SNOWFLAKE_REGEX.test(value.trim());
}

/**
 * Sanitizes an error object so that sensitive data is not logged in production.
 * @param {unknown} error
 * @returns {string}
 */
export function sanitizeError(error) {
  if (!error) return 'Unknown error';

  const message = error instanceof Error
    ? (error.stack || error.message)
    : typeof error === 'string'
      ? error
      : JSON.stringify(error);

  if (process.env.NODE_ENV === 'production') {
    // Only expose the message in production environments.
    return error instanceof Error
      ? (error.message || 'An error occurred')
      : 'An error occurred';
  }

  return message || 'An error occurred';
}

/**
 * Masks a snowflake so only the first few characters are visible in logs.
 * @param {string} snowflake
 * @returns {string}
 */
export function maskSnowflake(snowflake) {
  if (!isValidSnowflake(snowflake)) return '[id]';
  return `${snowflake.substring(0, 4)}…${snowflake.substring(snowflake.length - 2)}`;
}

/**
 * Formats a guild or guild ID for logging (masks in production)
 * @param {Object|string} guildOrId - Guild object or guild ID string
 * @returns {string}
 */
export function formatGuildForLog(guildOrId) {
  const isProduction = process.env.NODE_ENV === 'production';
  
  if (typeof guildOrId === 'string') {
    return isProduction ? `[Guild:${maskSnowflake(guildOrId)}]` : `[Guild:${guildOrId}]`;
  }
  
  if (!guildOrId) return '[unknown guild]';
  
  if (isProduction) {
    return `[Guild:${maskSnowflake(guildOrId.id)}]`;
  }
  
  return `${guildOrId.name} (${guildOrId.id})`;
}

/**
 * Extracts a user-friendly display name from a member or winner object
 * @param {Object} memberOrWinner - Discord member or winner data object
 * @param {string} [fallback] - Optional fallback name
 * @returns {string}
 */
export function getUserDisplayName(memberOrWinner, fallback = null) {
  if (!memberOrWinner) return fallback || 'Unknown user';
  
  // Try Discord member object paths
  if (memberOrWinner.user?.tag) return memberOrWinner.user.tag;
  if (memberOrWinner.user?.username) return memberOrWinner.user.username;
  if (memberOrWinner.displayName) return memberOrWinner.displayName;
  
  // Try winner data object paths
  if (memberOrWinner.tag) return memberOrWinner.tag;
  if (memberOrWinner.username) return memberOrWinner.username;
  
  // Try ID-based fallback
  if (memberOrWinner.userId) return `User${memberOrWinner.userId.slice(-4)}`;
  if (memberOrWinner.id) return `User${memberOrWinner.id.slice(-4)}`;
  
  return fallback || 'Unknown user';
}

/**
 * Extracts a human-readable log name (username only)
 * @param {Object} memberOrUser - Discord member or user object
 * @returns {string}
 */
export function getUserLogName(memberOrUser) {
    if (!memberOrUser) return 'Unknown User';
    const user = memberOrUser.user || memberOrUser;
    if (user.id) return `<@${user.id}>`;
    if (memberOrUser.userId) return `<@${memberOrUser.userId}>`;
    if (typeof memberOrUser === 'string' && /^\d{17,20}$/.test(memberOrUser.trim())) return `<@${memberOrUser.trim()}>`;
    return user.username ? `<@${user.id || user.username}>` : 'Unknown User';
}

/**
 * Safely truncates a string, ensuring surrogate pairs are not split.
 * Useful for Discord limits and preventing "Invalid string length" errors.
 * @param {string} text - The input string
 * @param {number} limit - The maximum allowed length
 * @returns {string} The truncated string
 */
export function safeTruncate(text, limit) {
  if (!text || typeof text !== 'string') return '';
  if (text.length <= limit) return text;
  
  // Use spread operator to safely isolate characters (including surrogate pairs)
  // then join the slice rather than blindly substringing which can slice bytes in half
  const chars = [...text];
  if (chars.length <= limit) return text; // If character count is within limit, array was just multi-byte logic
  
  // Account for ellipsis
  return chars.slice(0, limit - 1).join('') + '…';
}

/**
 * Helper: Sort inventory items by Discord role position (highest first)
 * Falls back to name sort for non-role items
 */
export async function sortItemsByRolePosition(items, guild) {
  if (!guild || !items || items.length === 0) return items || [];
  
  // Fetch fresh role collection from Discord API to guarantee accurate, live positions
  let roleCache = guild.roles?.cache;
  try {
    const fetched = await guild.roles.fetch();
    if (fetched) roleCache = fetched;
  } catch (_) {
    roleCache = guild.roles?.cache;
  }

  if (!roleCache) return items;

  // Map items with their role position
  const itemsWithPosition = items.map(item => {
    let position = -1; // Default for non-role items
    if (item.role_id) {
      // Handle multi-role items (take first role's position)
      const firstRoleId = item.role_id.split(/[,\s]+/)[0];
      const role = roleCache.get(firstRoleId);
      if (role) {
        position = role.position;
      }
    }
    return { ...item, _rolePosition: position };
  });

  // Sort: highest role position first, then by name for non-roles
  itemsWithPosition.sort((a, b) => {
    // Both have roles - sort by position (higher first)
    if (a._rolePosition >= 0 && b._rolePosition >= 0) {
      return b._rolePosition - a._rolePosition;
    }
    // Only one has role - role items first
    if (a._rolePosition >= 0) return -1;
    if (b._rolePosition >= 0) return 1;
    // Neither has role - sort by name
    return (a.name || '').localeCompare(b.name || '');
  });

  // Filter out items with deleted roles (ghost roles)
  return itemsWithPosition.filter(item => {
    if (!item.role_id) return true; // Keep non-role items
    const firstRoleId = item.role_id.split(/[,\s]+/)[0];
    return roleCache.get(firstRoleId) !== undefined; // Only keep if role exists
  });
}

export const RARITY_WEIGHTS = {
  mythic: 6,
  mythical: 6,
  legendary: 5,
  epic: 4,
  rare: 3,
  uncommon: 2,
  common: 1
};

export const NUMERIC_RARITY_MAP = {
  1: 'common',
  2: 'uncommon',
  3: 'rare',
  4: 'epic',
  5: 'legendary'
};

export function normalizeRarity(raw) {
  if (raw === null || raw === undefined) return 'common';
  if (typeof raw === 'number' || (!isNaN(raw) && NUMERIC_RARITY_MAP[raw])) {
    raw = NUMERIC_RARITY_MAP[raw] || raw;
  }
  return String(raw || 'common').toLowerCase();
}

/**
 * Helper: Sort items strictly by:
 * 1- Rarity (Highest first: Mythic > Legendary > Epic > Rare > Uncommon > Common)
 * 2- Quantity (Highest quantity first)
 * 3- A-Z (Alphabetical)
 * Tie-breaker: ID
 * Also filters out ghost role items if roleCache is available.
 */
export async function sortItemsByRarity(items, guild) {
  if (!items || items.length <= 1) return items || [];

  let roleCache = guild?.roles?.cache;
  if (guild?.roles?.fetch) {
    try {
      const fetched = await guild.roles.fetch();
      if (fetched) roleCache = fetched;
    } catch (_) {
      roleCache = guild.roles?.cache;
    }
  }

  const sorted = [...items];

  // Sort: 1- Rarity, 2- Quantity, 3- A-Z, 4- ID
  sorted.sort((a, b) => {
    // 1- Rarity
    const weightA = RARITY_WEIGHTS[normalizeRarity(a.rarity)] ?? 1;
    const weightB = RARITY_WEIGHTS[normalizeRarity(b.rarity)] ?? 1;
    if (weightB !== weightA) {
      return weightB - weightA;
    }

    // 2- Quantity
    const qtyA = parseInt(a.quantity, 10) || (a.quantity !== undefined ? Number(a.quantity) : 0);
    const qtyB = parseInt(b.quantity, 10) || (b.quantity !== undefined ? Number(b.quantity) : 0);
    if (qtyB !== qtyA) {
      return qtyB - qtyA;
    }

    // 3- A-Z
    const nameA = String(a.name || '').trim();
    const nameB = String(b.name || '').trim();
    const cmp = nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true });
    if (cmp !== 0) return cmp;

    return (a.id || 0) - (b.id || 0);
  });

  if (!roleCache) return sorted;

  return sorted.filter(item => {
    if (!item.role_id) return true;
    if (item.item_type === 'loot_box' || item.loot_box_id || String(item.role_id).startsWith('LOOT_BOX_')) return true;
    const firstRoleId = item.role_id.split(/[,\s]+/)[0];
    return roleCache.get(firstRoleId) !== undefined;
  });
}

/**
 * Sorts inventory items according to user's preference
 * Modes: 'date' (default), 'az', 'rarity', 'quantity'
 *
 * @param {Array<Object>} items
 * @param {string} [sortMode='date']
 * @returns {Array<Object>}
 */
export function sortInventoryItems(items, sortMode = 'date') {
  if (!Array.isArray(items) || items.length <= 1) return items || [];
  const copy = [...items];

  switch (sortMode) {
    case 'za':
      return copy.sort((a, b) => {
        const nameA = String(a.name || '').trim();
        const nameB = String(b.name || '').trim();
        const cmp = nameB.localeCompare(nameA, undefined, { sensitivity: 'base', numeric: true });
        if (cmp !== 0) return cmp;
        return (b.id || 0) - (a.id || 0);
      });

    case 'az':
      return copy.sort((a, b) => {
        const nameA = String(a.name || '').trim();
        const nameB = String(b.name || '').trim();
        const cmp = nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true });
        if (cmp !== 0) return cmp;
        return (a.id || 0) - (b.id || 0);
      });

    case 'rarity_asc':
      return copy.sort((a, b) => {
        const weightA = RARITY_WEIGHTS[normalizeRarity(a.rarity)] ?? 1;
        const weightB = RARITY_WEIGHTS[normalizeRarity(b.rarity)] ?? 1;
        if (weightA !== weightB) return weightA - weightB; // Lowest rarity first
        const nameA = String(a.name || '').trim();
        const nameB = String(b.name || '').trim();
        const cmp = nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true });
        if (cmp !== 0) return cmp;
        return (a.id || 0) - (b.id || 0);
      });

    case 'rarity':
    case 'rarity_desc':
      return copy.sort((a, b) => {
        const weightA = RARITY_WEIGHTS[normalizeRarity(a.rarity)] ?? 1;
        const weightB = RARITY_WEIGHTS[normalizeRarity(b.rarity)] ?? 1;
        if (weightB !== weightA) return weightB - weightA; // Highest rarity first
        const nameA = String(a.name || '').trim();
        const nameB = String(b.name || '').trim();
        const cmp = nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true });
        if (cmp !== 0) return cmp;
        return (a.id || 0) - (b.id || 0);
      });

    case 'quantity_asc':
      return copy.sort((a, b) => {
        const qtyA = parseInt(a.quantity, 10) || 1;
        const qtyB = parseInt(b.quantity, 10) || 1;
        if (qtyA !== qtyB) return qtyA - qtyB; // Lowest quantity first
        const nameA = String(a.name || '').trim();
        const nameB = String(b.name || '').trim();
        const cmp = nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true });
        if (cmp !== 0) return cmp;
        return (a.id || 0) - (b.id || 0);
      });

    case 'quantity':
    case 'quantity_desc':
      return copy.sort((a, b) => {
        const qtyA = parseInt(a.quantity, 10) || 1;
        const qtyB = parseInt(b.quantity, 10) || 1;
        if (qtyB !== qtyA) return qtyB - qtyA; // Highest quantity first
        const nameA = String(a.name || '').trim();
        const nameB = String(b.name || '').trim();
        const cmp = nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true });
        if (cmp !== 0) return cmp;
        return (a.id || 0) - (b.id || 0);
      });

    case 'date_asc':
      return copy.sort((a, b) => {
        const dateA = new Date(a.updated_at || a.purchased_at || a.created_at || 0).getTime();
        const dateB = new Date(b.updated_at || b.purchased_at || b.created_at || 0).getTime();
        if (dateA !== dateB) return dateA - dateB; // Oldest first
        return (a.id || 0) - (b.id || 0);
      });

    case 'date':
    case 'date_desc':
    default:
      return copy.sort((a, b) => {
        const dateA = new Date(a.updated_at || a.purchased_at || a.created_at || 0).getTime();
        const dateB = new Date(b.updated_at || b.purchased_at || b.created_at || 0).getTime();
        if (dateB !== dateA) return dateB - dateA; // Most recently updated first
        return (b.id || 0) - (a.id || 0);
      });
  }
}

/**
 * Standardized inventory line formatting for both User and Admin views.
 * Ensures perfectly aligned emojis and mentions.
 * @param {Object} item - Synthesized inventory item
 * @returns {string} - Formatted string (e.g. "✅ @Premium")
 */
export function formatInventoryItemLine(item) {
  const firstRoleId = item.role_id ? item.role_id.split(/[,\s]+/)[0] : null;
  const nameDisplay = firstRoleId ? `<@&${firstRoleId}>` : `**${item.name}**`;
  
  const isAdminIdentified = item.source === 'SYNC';
  const isTemp = !!(item.expires_at || 
                  (item.duration_seconds && item.duration_seconds > 0) || 
                  (item.duration_hours && item.duration_hours > 0));
  
  let statusEmoji = '⬜';
  if (isAdminIdentified) {
    statusEmoji = '🛡️';
  } else {
    statusEmoji = item.is_active ? '✅' : '⬜';
  }

  const rarityEmoji = getItemRarityEmoji(item);
  const qty = parseInt(item.quantity) || 1;
  const qtyBadge = !isAdminIdentified ? ` \`x${qty}\`` : '';

  return `${statusEmoji} ${rarityEmoji} ${nameDisplay}${qtyBadge}`;
}

/**
 * Parses an ISO timestamp string to milliseconds
 * @param {string} value - ISO timestamp string
 * @returns {number|null} - Milliseconds since epoch, or null if invalid
 */
export function parseIsoTimestamp(value) {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

const ECONOMY_CEILING = 700000000000;

/**
 * Standardized economy amount validation
 * Ensures values are positive integers within BigInt safe range (PostgreSQL BIGINT limit).
 * Enforces a hard ceiling of 700,000,000,000 as per project sanity check rules.
 * @param {any} value - The input to validate
 * @param {boolean} allowZero - Whether $0 is allowed
 * @returns {boolean}
 */
export function isValidEconomyAmount(value, allowZero = false) {
  const num = parseInt(value, 10);
  if (isNaN(num)) return false;
  
  // Enforce project sanity check ceiling (700B)
  if (num > ECONOMY_CEILING) return false;
  
  if (allowZero) return num >= 0;
  return num > 0;
}

import { AsyncLocalStorage } from 'async_hooks';

export const guildContext = new AsyncLocalStorage();

export function runInGuildContext(guildId, callback) {
  if (!guildId) return callback();
  return guildContext.run({ guildId }, callback);
}

let emojiResolver = null;
export function registerEmojiResolver(resolver) {
  emojiResolver = resolver;
}

let nameResolver = null;
export function registerNameResolver(resolver) {
  nameResolver = resolver;
}

export const DEFAULT_COIN_NAME = 'Coins';
export const DEFAULT_COIN_EMOJI = '🪙';

export function singularizeCurrencyName(name) {
  const clean = typeof name === 'string' ? name.trim() : '';
  return toDisplayLabel(toSingular(clean || DEFAULT_COIN_NAME, DEFAULT_COIN_NAME)) || 'Coin';
}

export function pluralizeCurrencyName(name) {
  const clean = typeof name === 'string' ? name.trim() : '';
  return clean ? (toDisplayLabel(toPlural(clean, DEFAULT_COIN_NAME)) || DEFAULT_COIN_NAME) : DEFAULT_COIN_NAME;
}

export function formatCurrencyUnit(count, name) {
  const clean = typeof name === 'string' ? name.trim() : '';
  return toDisplayLabel(inflectByCount(count, clean || DEFAULT_COIN_NAME, DEFAULT_COIN_NAME)) || DEFAULT_COIN_NAME;
}

class DynamicCoinName {
  toString() {
    const store = guildContext.getStore();
    const guildId = store?.guildId;
    if (guildId && nameResolver) {
      const customName = nameResolver(guildId);
      if (customName) return pluralizeCurrencyName(customName);
    }
    return DEFAULT_COIN_NAME;
  }

  forGuild(guildId) {
    if (guildId && nameResolver) {
      const customName = nameResolver(guildId);
      if (customName) return pluralizeCurrencyName(customName);
    }
    return DEFAULT_COIN_NAME;
  }

  [Symbol.toPrimitive](hint) {
    return this.toString();
  }
}

export const COIN_NAME = new DynamicCoinName();

class DynamicCoinEmoji {
  /**
   * Resolve for the current async guild context (used via template literal / string coercion)
   */
  toString() {
    const store = guildContext.getStore();
    const guildId = store?.guildId;
    if (guildId && emojiResolver) {
      const customEmoji = emojiResolver(guildId);
      if (customEmoji) return customEmoji;
    }
    return DEFAULT_COIN_EMOJI;
  }

  /**
   * Resolve for an explicit guildId (used outside of async context, e.g. in settings/pass.js)
   */
  forGuild(guildId) {
    if (guildId && emojiResolver) {
      const customEmoji = emojiResolver(guildId);
      if (customEmoji) return customEmoji;
    }
    return DEFAULT_COIN_EMOJI;
  }

  [Symbol.toPrimitive](hint) {
    return this.toString();
  }
}

export const COIN_EMOJI = new DynamicCoinEmoji();
export const EMOJI_INCREASE = '<:increase:1561015241981169715>';
export const EMOJI_DECREASE = '<:decrease:1561015251028287629>';

/**
 * Centralized helper to get currency name for a guild.
 * @param {string} [guildId]
 * @param {{ raw?: boolean }} [options]
 * @returns {Promise<string>}
 */
export async function getCurrencyName(guildId, { raw = false } = {}) {
  if (!guildId) return DEFAULT_COIN_NAME;
  if (nameResolver) {
    const customName = nameResolver(guildId);
    if (customName) return raw ? String(customName).trim() : pluralizeCurrencyName(customName);
  }
  try {
    const { getGuildConfig } = await import('./storage/config.js');
    const config = await getGuildConfig(guildId);
    const resolved = config?.coin_name?.trim();
    if (!resolved) return DEFAULT_COIN_NAME;
    return raw ? resolved : pluralizeCurrencyName(resolved);
  } catch (_) {
    return DEFAULT_COIN_NAME;
  }
}

/**
 * Centralized helper to get currency emoji for a guild.
 * @param {string} [guildId]
 * @returns {Promise<string>}
 */
export async function getCurrencyEmoji(guildId) {
  if (!guildId) return DEFAULT_COIN_EMOJI;
  if (emojiResolver) {
    const customEmoji = emojiResolver(guildId);
    if (customEmoji) return customEmoji;
  }
  try {
    const { getGuildConfig } = await import('./storage/config.js');
    const config = await getGuildConfig(guildId);
    return config?.coin_emoji || DEFAULT_COIN_EMOJI;
  } catch (_) {
    return DEFAULT_COIN_EMOJI;
  }
}


/**
 * Strips emojis, markdown, and extra whitespace for clean console logging.
 * @param {string} text - The text to clean
 * @returns {string} cleaned text
 */
export function stripLog(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/<a?:\w+:\d+>/g, '') // Remove Discord custom emojis
    .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F1E6}-\u{1F1FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2300}-\u{23FF}]/gu, '') // Remove standard emojis
    .replace(/\*\*/g, '') // Remove bold markdown
    .replace(/`/g, '') // Remove code markdown
    .replace(/\n/g, ' ') // Flatten newlines
    .replace(/\s+/g, ' ') // Collapse multiple spaces
    .trim();
}
/**
 * Standardized sleep helper
 * @param {number} ms
 * @returns {Promise<void>}
 */
export const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Executes a promise with a timeout
 */
export function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${label} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    })
  ]);
}

/**
 * Determines if a Discord API error should be retried
 */
export function shouldRetry(error) {
  if (!error) return false;
  const status = error.status ?? error.httpStatus ?? error.code;
  if (status === 429) return true;
  if (typeof status === 'number' && status >= 500) return true;
  const message = String(error.message ?? '').toLowerCase();
  if (message.includes('rate limit')) return true;
  if (message.includes('server error')) return true;
  if (message.includes('timed out') || message.includes('timeout')) return true;
  if (message.includes('ecconn') || message.includes('socket hang up')) return true;
  return false;
}

/**
 * Executes a promise factory with retries and timeout
 */
export async function executeWithRetry(promiseFactory, { label, timeoutMs = 15000, maxAttempts = 2 } = {}) {
  let attempt = 1;
  const backoffBase = 1500;
  
  while (attempt <= maxAttempts) {
    try {
      return await withTimeout(promiseFactory(), timeoutMs, label);
    } catch (error) {
      if (attempt >= maxAttempts || !shouldRetry(error)) {
        throw error;
      }
      // Use dynamic backoff
      await sleep(backoffBase * attempt);
    }
    attempt += 1;
  }
  throw new Error(`${label} failed after ${maxAttempts} attempts`);
}

/**
 * Item Rarity Definitions
 */
export const RARITY_EMOJIS = {
  common: '<:Common:1540257440971366400>',
  uncommon: '<:Uncommon:1540257439629312010>',
  rare: '<:Rare:1540257438274428928>',
  epic: '<:Epic:1540257436890566666>',
  legendary: '<:Legendary:1540257435560841236>'
};

/**
 * Get the rarity emoji for an item
 * @param {Object|string} item - Shop item object or rarity string
 * @returns {string} - Emoji corresponding to the item's rarity
 */
export function getItemRarityEmoji(item) {
  if (!item) return RARITY_EMOJIS.common;
  const raw = typeof item === 'string' ? item : item.rarity;
  const rarity = normalizeRarity(raw);
  return RARITY_EMOJIS[rarity] || RARITY_EMOJIS.common;
}

export const RARITY_DISPLAY = {
  common: '<:Common:1540257440971366400> Common',
  uncommon: '<:Uncommon:1540257439629312010> Uncommon',
  rare: '<:Rare:1540257438274428928> Rare',
  epic: '<:Epic:1540257436890566666> Epic',
  legendary: '<:Legendary:1540257435560841236> Legendary'
};

export const RARITY_COLORS = {
  common: '#95A5A6',
  uncommon: '#2ECC71',
  rare: '#3498DB',
  epic: '#9B59B6',
  legendary: '#F1C40F'
};

/**
 * Resolves the correct embed color for a shop item.
 * Priority:
 *   1. item.color (custom hex set in Appearance modal)
 *   2. RARITY_COLORS[item.rarity] (rarity-based fallback)
 *   3. RARITY_COLORS.common (default)
 * @param {Object|null} item - A shop_items row
 * @returns {string} A hex color string (with leading #)
 */
export function getItemEmbedColor(item) {
  if (item && item.color && /^#?[0-9A-Fa-f]{6}$/.test(item.color.trim())) {
    const hex = item.color.trim();
    return hex.startsWith('#') ? hex : `#${hex}`;
  }
  const rarity = normalizeRarity(item?.rarity);
  return RARITY_COLORS[rarity] || RARITY_COLORS.common;
}

export const RARITY_OPTIONS = [
  { label: 'Common',    value: 'common',    emoji: RARITY_EMOJIS.common },
  { label: 'Uncommon',  value: 'uncommon',  emoji: RARITY_EMOJIS.uncommon },
  { label: 'Rare',      value: 'rare',      emoji: RARITY_EMOJIS.rare },
  { label: 'Epic',      value: 'epic',      emoji: RARITY_EMOJIS.epic },
  { label: 'Legendary', value: 'legendary', emoji: RARITY_EMOJIS.legendary }
];

/**
 * Resolves an emoji string or ID into a safe format for Discord Buttons and Select Menus.
 * Validates custom emojis against the bot's accessible emoji cache to prevent COMPONENT_INVALID_EMOJI crashes.
 * @param {string|Object} emojiInput
 * @param {Object} [clientOrGuild] - Discord Client or Guild instance
 * @param {string} [fallback] - Safe fallback emoji (default: '🎁')
 * @returns {string|Object|undefined} Safe emoji for components
 */
export function resolveComponentEmoji(emojiInput, clientOrGuild = null, fallback = '🎁') {
  if (!emojiInput) return fallback;
  if (typeof emojiInput === 'object') {
    return emojiInput;
  }

  const str = String(emojiInput).trim();
  if (!str) return fallback;

  // 1. Formatted Custom Emoji: <:name:id> or <a:name:id>
  const customMatch = str.match(/^<(a)?:([a-zA-Z0-9_]+):(\d{17,20})>?$/);
  if (customMatch) {
    const id = customMatch[3];
    const name = customMatch[2];
    const animated = customMatch[1] === 'a';
    const found = clientOrGuild?.emojis?.cache?.get(id) || clientOrGuild?.client?.emojis?.cache?.get(id);
    if (found) {
      return { id: found.id, name: found.name, animated: Boolean(found.animated) };
    }
    return { id, name, animated };
  }

  // 2. Pure Snowflake ID: 123456789012345678
  if (/^\d{17,20}$/.test(str)) {
    const found = clientOrGuild?.emojis?.cache?.get(str) || clientOrGuild?.client?.emojis?.cache?.get(str);
    if (found) {
      return { id: found.id, name: found.name, animated: Boolean(found.animated) };
    }
    return fallback;
  }

  // 3. Standard Unicode Emoji
  const emojiRegex = /^(\p{Extended_Pictographic}|\p{Emoji_Presentation}|\p{Emoji}\uFE0F|\u200D|\p{Emoji_Modifier})+$/u;
  if (emojiRegex.test(str)) {
    return str;
  }

  return fallback;
}

/**
 * Safely format an emoji for Discord Select Menu options
 * @param {string|Object} emojiInput
 * @param {Object} [clientOrGuild]
 * @param {string} [fallback]
 * @returns {string|Object|undefined}
 */
export function parseSelectEmoji(emojiInput, clientOrGuild = null, fallback = '🎁') {
  return resolveComponentEmoji(emojiInput, clientOrGuild, fallback);
}

/**
 * Safely set an emoji on a ButtonBuilder without risking interaction crashes.
 * @param {ButtonBuilder} button
 * @param {string|Object} emojiInput
 * @param {Object} [clientOrGuild]
 * @param {string} [fallback]
 * @returns {ButtonBuilder}
 */
export function safeSetButtonEmoji(button, emojiInput, clientOrGuild = null, fallback = null) {
  if (!button || !emojiInput) return button;
  try {
    const resolved = resolveComponentEmoji(emojiInput, clientOrGuild, fallback);
    if (resolved) {
      button.setEmoji(resolved);
    }
  } catch (_) {
    if (fallback) {
      try { button.setEmoji(fallback); } catch (__) {}
    }
  }
  return button;
}

/**
 * Safely defers a component interaction update (deferUpdate).
 * Ensures interaction.deferred is properly marked true even if Discord API returns 40060 (already acknowledged).
 * Returns true if the interaction is acknowledged and ready for subsequent updates.
 * Returns false if the interaction token has expired (10062) or cannot be acknowledged.
 *
 * @param {import('discord.js').Interaction} interaction
 * @returns {Promise<boolean>}
 */
export async function safeDeferUpdate(interaction) {
  if (!interaction) return false;
  if (interaction.deferred || interaction.replied) return true;
  try {
    await interaction.deferUpdate();
    return true;
  } catch (err) {
    const code = err?.code;
    const msg = err?.message || '';
    if (code === 40060 || msg.includes('already been acknowledged')) {
      interaction.deferred = true;
      return true;
    }
    if (code === 10062 || msg.includes('Unknown interaction')) {
      return false;
    }
    return false;
  }
}

/**
 * Safely defers an interaction reply (deferReply).
 * Ensures interaction.deferred is properly marked true even if Discord API returns 40060 (already acknowledged).
 * Returns true if the interaction is acknowledged and ready for subsequent responses.
 * Returns false if the interaction token has expired (10062) or cannot be acknowledged.
 *
 * @param {import('discord.js').Interaction} interaction
 * @param {object} [options]
 * @returns {Promise<boolean>}
 */
export async function safeDeferReply(interaction, options = {}) {
  if (!interaction) return false;
  if (interaction.deferred || interaction.replied) return true;
  try {
    await interaction.deferReply(options);
    return true;
  } catch (err) {
    const code = err?.code;
    const msg = err?.message || '';
    if (code === 40060 || msg.includes('already been acknowledged')) {
      interaction.deferred = true;
      return true;
    }
    if (code === 10062 || msg.includes('Unknown interaction')) {
      return false;
    }
    return false;
  }
}

/**
 * Formats a clean modal helper description showing the current image filename or 'Current: None'.
 * @param {string|null|undefined} url
 * @returns {string}
 */
export function formatCurrentImageDescription(url) {
  if (!url || typeof url !== 'string' || !url.trim()) return 'Current: None';
  try {
    const cleanUrl = url.trim().split('?')[0];
    const pathname = new URL(cleanUrl).pathname;
    let filename = decodeURIComponent(pathname.split('/').pop() || '').trim();
    if (!filename) return 'Current: Configured';
    if (filename.length > 35) {
      const ext = filename.includes('.') ? '.' + filename.split('.').pop() : '';
      filename = filename.slice(0, 30) + '...' + ext;
    }
    return `Current: ${filename}`;
  } catch {
    return 'Current: Configured';
  }
}

/**
 * Determines if the root Back button should be disabled (unclickable).
 * Disabled when an interaction originates from the public Admin Hub shortcuts (admin_hub_*),
 * or when an existing interaction message already has a disabled Back button.
 * @param {import("discord.js").Interaction} interaction
 * @returns {boolean}
 */
export function isBackDisabled(interaction) {
  if (!interaction) return false;
  if (interaction.customId && typeof interaction.customId === "string") {
    if (interaction.customId.startsWith("admin_hub_")) {
      return true;
    }
  }
  const components = interaction.message?.components;
  if (Array.isArray(components)) {
    for (const row of components) {
      if (Array.isArray(row.components)) {
        for (const comp of row.components) {
          if ((comp.customId === "settings_back" || comp.customId === "settings_home" || (typeof comp.customId === "string" && comp.customId.startsWith("settings_back"))) && comp.disabled) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

/**
 * Wraps interaction acknowledgment methods with defensive safety guards.
 * Prevents DiscordAPIError 40060 (already acknowledged) and 10062 (unknown interaction).
 * Seamlessly routes reply() to editReply() or followUp() if the interaction was already acknowledged
 * by an emergency timeout watchdog or prior deferral.
 * @param {import('discord.js').Interaction} interaction
 */
export function wrapInteractionSafety(interaction) {
  if (!interaction || interaction._resilienceWrapped) return;
  interaction._resilienceWrapped = true;

  if (typeof interaction.reply === 'function') {
    const originalReply = interaction.reply.bind(interaction);
    interaction.reply = async function(options) {
      if (interaction.deferred || interaction.replied) {
        try {
          if (interaction.ephemeral) {
            return await interaction.editReply(options);
          }
          return await interaction.followUp(options);
        } catch (err) {
          if (err?.code === 10062 || err?.code === 40060) return null;
          throw err;
        }
      }
      try {
        return await originalReply(options);
      } catch (err) {
        if (err?.code === 40060) {
          if (interaction.ephemeral) {
            return await interaction.editReply(options).catch(() => null);
          }
          return await interaction.followUp(options).catch(() => null);
        }
        if (err?.code === 10062) return null;
        throw err;
      }
    };
  }

  if (typeof interaction.deferReply === 'function') {
    const originalDeferReply = interaction.deferReply.bind(interaction);
    interaction.deferReply = async function(options) {
      if (interaction.deferred || interaction.replied) return;
      try {
        return await originalDeferReply(options);
      } catch (err) {
        if (err?.code === 40060) {
          interaction.deferred = true;
          return;
        }
        if (err?.code === 10062) return;
        throw err;
      }
    };
  }

  if (typeof interaction.deferUpdate === 'function') {
    const originalDeferUpdate = interaction.deferUpdate.bind(interaction);
    interaction.deferUpdate = async function(options) {
      if (interaction.deferred || interaction.replied) return;
      try {
        return await originalDeferUpdate(options);
      } catch (err) {
        if (err?.code === 40060) {
          interaction.deferred = true;
          return;
        }
        if (err?.code === 10062) return;
        throw err;
      }
    };
  }

  if (typeof interaction.update === 'function') {
    const originalUpdate = interaction.update.bind(interaction);
    interaction.update = async function(options) {
      if (interaction.deferred || interaction.replied) {
        try {
          return await interaction.editReply(options);
        } catch (err) {
          if (err?.code === 10062 || err?.code === 40060) return null;
          throw err;
        }
      }
      try {
        return await originalUpdate(options);
      } catch (err) {
        if (err?.code === 40060) {
          return await interaction.editReply(options).catch(() => null);
        }
        if (err?.code === 10062) return null;
        throw err;
      }
    };
  }
}
