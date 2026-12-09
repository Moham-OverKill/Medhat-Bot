import { query, getPool } from '../storage/postgres.js';
export { query };
import { sanitizeError, COIN_EMOJI, getUserLogName, hasAnyDangerousPermission } from '../shared.js';
import { updateBalance } from './service.js';
// D-04 FIX: Removed unused imports (logAudit, createRefund, getBoosterLossPolicy)
import { isMemberBooster } from '../commands/colors.js';
import { logServerEvent, logSystemError, sendLog, sendBulkLog, sysLog, sysWarn, sysError } from '../utils/logger.js';
import { cleanImageUrl } from '../utils/embed-sanitizer.js';

/**
 * Get the display image for a shop item.
 * Returns the item's default_image_url if set, otherwise null.
 * Use this everywhere an item image is needed so fallback logic is centralised.
 * @param {object|null} item - A shop_items row
 * @returns {string|null}
 */
export function getItemImage(item) {
  const raw = item?.resolved_image_url || item?.default_image_url || item?.lootbox_image_url || item?.image_url || null;
  return cleanImageUrl(raw);
}

/**
 * Validate that a role ID is not already linked to another shop item
 * @param {string} guildId - The guild ID
 * @param {string} roleId - The role ID to check
 * @param {number|null} currentItemId - If editing, exclude this item from the check
 * @returns {Promise<{valid: boolean, existingItem: object|null}>}
 */
export async function validateRoleUniqueness(guildId, roleId, currentItemId = null) {
  try {
    let queryStr = `SELECT id, name FROM shop_items WHERE guild_id = $1 AND role_id = $2`;
    const params = [guildId, roleId];

    if (currentItemId) {
      queryStr += ` AND id != $3`;
      params.push(currentItemId);
    }

    const result = await query(queryStr, params);

    if (result.rows.length > 0) {
      return { valid: false, existingItem: result.rows[0] };
    }
    return { valid: true, existingItem: null };
  } catch (error) {
    sysError('Role Uniqueness Check Failed', error, { guild: guildId });
    return { valid: false, existingItem: null };
  }
}

// In-memory write-through cache for shop categories and item catalogs
const shopCache = new Map();
const SHOP_CACHE_TTL_MS = 60 * 1000; // 60 seconds

/**
 * Invalidate cached shop categories and items for a specific guild (or all guilds if null).
 * @param {string|null} [guildId]
 */
export function invalidateShopCache(guildId = null) {
  if (!guildId) {
    shopCache.clear();
    return;
  }
  const strGuildId = String(guildId);
  shopCache.delete(`categories:${strGuildId}`);
  const prefix = `items:${strGuildId}:`;
  for (const key of shopCache.keys()) {
    if (key.startsWith(prefix)) {
      shopCache.delete(key);
    }
  }
}

/**
 * Get all shop categories for a guild
 */
export async function getShopCategories(guildId) {
  if (!guildId) return [];
  const cacheKey = `categories:${guildId}`;
  const cached = shopCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.data.map(c => ({ ...c }));
  }

  try {
    const result = await query(
      `SELECT * FROM shop_categories 
       WHERE guild_id = $1
       ORDER BY display_order, name ASC`,
      [guildId]
    );

    shopCache.set(cacheKey, {
      data: result.rows,
      expiresAt: Date.now() + SHOP_CACHE_TTL_MS
    });

    return result.rows.map(c => ({ ...c }));
  } catch (error) {
    logSystemError(`Failed to get shop categories for guild ${guildId}: ${sanitizeError(error)}`);
    return [];
  }
}

/**
 * Get all active shop items for a guild
 */
export async function getShopItems(guildId, categoryId = null, sortBy = 'price', includeInactive = false, excludeLocked = false) {
  if (!guildId) return [];
  const cacheKey = `items:${guildId}:${categoryId}:${sortBy}:${includeInactive}:${excludeLocked}`;
  const cached = shopCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.data.map(i => ({ ...i }));
  }

  try {
    let sql = `SELECT si.*, sc.name as category_name 
               FROM shop_items si
               LEFT JOIN shop_categories sc ON si.category_id = sc.id
               WHERE si.guild_id = $1`;
    const params = [guildId];

    if (!includeInactive) {
      sql += ' AND si.is_active = true';
    }

    if (excludeLocked) {
      sql += ' AND (si.is_tradable IS TRUE OR si.is_tradable IS NULL)';
    }

    if (categoryId !== null) {
      if (categoryId === 'null' || categoryId === 'none' || categoryId === 'uncategorized') {
        sql += ' AND si.category_id IS NULL';
      } else {
        params.push(categoryId);
        sql += ` AND si.category_id = $${params.length}`;
      }
    }

    if (sortBy === 'name') {
      sql += ' ORDER BY si.name ASC';
    } else {
      sql += ' ORDER BY si.price ASC NULLS LAST';
    }

    const result = await query(sql, params);

    shopCache.set(cacheKey, {
      data: result.rows,
      expiresAt: Date.now() + SHOP_CACHE_TTL_MS
    });

    return result.rows.map(i => ({ ...i }));
  } catch (error) {
    logSystemError(`Failed to get shop items for guild ${guildId}: ${sanitizeError(error)}`);
    return [];
  }
}

/**
 * Get items eligible for loot boxes / chests / random drops.
 * STRICT RULE: Locked items (is_tradable = false) are NEVER included in loot boxes.
 *
 * @param {string} guildId - Discord Guild ID
 * @returns {Promise<Array>} Array of active, unlocked shop items eligible for loot boxes
 */
export async function getLootBoxPool(guildId) {
  return getShopItems(guildId, null, 'price', false, true);
}

/**
 * Get a specific shop item
 */
export async function getShopItem(itemId, guildId = null) {
  try {
    const numId = parseInt(itemId, 10);
    if (isNaN(numId)) return null;

    let result;
    if (guildId) {
      result = await query(
        `SELECT si.*, 
                COALESCE(si.default_image_url, lb.image_url, lb.opened_image_url) as resolved_image_url,
                lb.image_url as lootbox_image_url,
                lb.opened_image_url as lootbox_opened_image_url
         FROM shop_items si
         LEFT JOIN loot_boxes lb ON (
           si.loot_box_id = lb.id 
           OR si.role_id = 'LOOT_BOX_' || lb.id::text 
           OR (si.item_type = 'loot_box' AND LOWER(si.name) = LOWER(lb.name) AND si.guild_id = lb.guild_id)
         )
         WHERE si.id = $1 AND si.guild_id = $2`,
        [numId, String(guildId)]
      );
    } else {
      result = await query(
        `SELECT si.*, 
                COALESCE(si.default_image_url, lb.image_url, lb.opened_image_url) as resolved_image_url,
                lb.image_url as lootbox_image_url,
                lb.opened_image_url as lootbox_opened_image_url
         FROM shop_items si
         LEFT JOIN loot_boxes lb ON (
           si.loot_box_id = lb.id 
           OR si.role_id = 'LOOT_BOX_' || lb.id::text 
           OR (si.item_type = 'loot_box' AND LOWER(si.name) = LOWER(lb.name))
         )
         WHERE si.id = $1`,
        [numId]
      );
    }

    return result.rows[0] || null;
  } catch (error) {
    logSystemError(`Failed to get shop item: ${sanitizeError(error)}`);
    return null;
  }
}

/**
 * Calculate dynamic pack price based on partial ownership
 */
export async function calculatePackPrice(userId, guildId, itemId) {
  const item = await getShopItem(itemId, guildId);
  if (!item) return null;

  // Default return for non-packs or empty packs
  const defaultResult = {
    finalPrice: item.price,
    originalPrice: item.price,
    discount: 0,
    ownedCount: 0,
    totalCount: 0,
    isOwnedAll: false,
    item
  };

  if (!item.is_pack || !item.contents || !Array.isArray(item.contents) || item.contents.length === 0) {
    return defaultResult;
  }

  // It is a pack
  const contentIds = item.contents;
  const totalCount = contentIds.length;

  // Get user inventory to check ownership
  try {
    const ownedResult = await query(
      `SELECT shop_item_id FROM user_inventory 
             WHERE user_id = $1 AND guild_id = $2 AND shop_item_id = ANY($3)`,
      [userId, guildId, contentIds]
    );

    // Unique owned items
    const ownedIds = new Set(ownedResult.rows.map(r => r.shop_item_id));
    const ownedCount = ownedIds.size;

    // Calculate per-item value
    const perItemValue = Math.floor(item.price / totalCount);
    const discount = perItemValue * ownedCount;
    let finalPrice = item.price - discount;
    if (finalPrice < 0) finalPrice = 0;

    return {
      finalPrice,
      originalPrice: item.price,
      discount,
      ownedCount,
      totalCount,
      isOwnedAll: ownedCount === totalCount,
      item
    };
  } catch (error) {
    sysError('Pack Price Calculation Failed', error, { user: userId, guild: guildId });
    return defaultResult;
  }
}

/**
 * Add a new shop category
 */
export async function addShopCategory(guildId, name, displayOrder = 0, categoryType = 0) {
  try {
    const result = await query(
      `INSERT INTO shop_categories (guild_id, name, display_order, category_type)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [guildId, name, displayOrder, categoryType]
    );
    invalidateShopCache(guildId);
    return result.rows[0];
  } catch (error) {
    logSystemError(`Failed to add shop category: ${sanitizeError(error)}`);
    throw error;
  }
}

/**
 * Update a shop category
 */
export async function updateShopCategory(categoryId, updates, guildId = null) {
  try {
    const allowedFields = ['name', 'display_order', 'category_type'];
    const setClauses = [];
    const values = [];
    let paramIndex = 1;

    for (const [key, value] of Object.entries(updates)) {
      if (allowedFields.includes(key)) {
        setClauses.push(`${key} = $${paramIndex}`);
        values.push(value);
        paramIndex++;
      }
    }

    if (setClauses.length === 0) return null;

    values.push(categoryId);
    let whereClause = `WHERE id = $${paramIndex}`;
    if (guildId) {
      paramIndex++;
      whereClause += ` AND guild_id = $${paramIndex}`;
      values.push(String(guildId));
    }

    const result = await query(
      `UPDATE shop_categories SET ${setClauses.join(', ')} ${whereClause} RETURNING *`,
      values
    );
    invalidateShopCache(guildId || result.rows[0]?.guild_id);
    return result.rows[0] || null;
  } catch (error) {
    logSystemError(`Failed to update shop category: ${sanitizeError(error)}`);
    throw error;
  }
}

/**
 * Detach all items from a category (Make them standalone)
 */
export async function detachItemsFromCategory(categoryId, guildId = null) {
  try {
    const numId = parseInt(categoryId, 10);
    if (isNaN(numId)) return { success: false, count: 0 };
    let sql = 'UPDATE shop_items SET category_id = NULL WHERE category_id = $1';
    const params = [numId];
    if (guildId) {
      sql += ' AND guild_id = $2';
      params.push(String(guildId));
    }
    const result = await query(sql, params);
    invalidateShopCache(guildId);
    return { success: true, count: result.rowCount };
  } catch (error) {
    logSystemError(`Failed to detach items from category ${categoryId}: ${sanitizeError(error)}`);
    return { success: false, count: 0 };
  }
}

/**
 * Delete a shop category
 */
export async function deleteShopCategory(categoryId, guildId = null) {
  try {
    const numId = parseInt(categoryId, 10);
    if (isNaN(numId)) {
      logSystemError(`Failed to delete shop category: Invalid categoryId ${categoryId}`);
      return false;
    }
    let sql = 'DELETE FROM shop_categories WHERE id = $1';
    const params = [numId];
    if (guildId) {
      sql += ' AND guild_id = $2';
      params.push(String(guildId));
    }
    const result = await query(sql, params);
    invalidateShopCache(guildId);
    return result.rowCount > 0;
  } catch (error) {
    logSystemError(`Failed to delete shop category: ${sanitizeError(error)}`);
    return false;
  }
}

/**
 * Get usage count of an item in Packs
 */
export async function getItemUsageCount(itemId, guildId = null) {
  try {
    let sql = "SELECT contents FROM shop_items WHERE (item_type = 'pack' OR is_pack = true)";
    const params = [];
    if (guildId) {
      sql += ' AND guild_id = $1';
      params.push(String(guildId));
    }
    const result = await query(sql, params);

    let packCount = 0;
    const idToCheck = parseInt(itemId);

    for (const row of result.rows) {
      let contents = row.contents;
      if (typeof contents === 'string') {
        try { contents = JSON.parse(contents); } catch (e) { contents = []; }
      }
      if (Array.isArray(contents) && contents.includes(idToCheck)) {
        packCount++;
      }
    }
    return packCount;
  } catch (error) {
    sysError('Item Usage Count Failed', error);
    return 0;
  }
}

/**
 * Add a new item to the shop
 */
export async function addShopItem(guildId, categoryId, roleId, name, description, price, durationSeconds = null, stock = null, itemType = 'role', contents = [], requiredItems = [], defaultImageUrl = null, rarity = 'common', isTradable = true, isActive = true, color = null) {
  try {
    // Map itemType to is_pack
    const isPack = itemType === 'pack';
    // contents should be JSON stringified if passed as array, or handled by pg driver if JSONB
    const contentsJson = JSON.stringify(contents || []);

    const result = await query(
      `INSERT INTO shop_items (guild_id, category_id, role_id, name, description, price, duration_seconds, stock, item_type, is_pack, contents, required_items, is_active, default_image_url, rarity, is_tradable, color)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       RETURNING *`,
      [guildId, categoryId, roleId, name, description, price ?? null, durationSeconds, stock, itemType, isPack, contentsJson, JSON.stringify(requiredItems || []), isActive, defaultImageUrl || null, rarity, isTradable, color || null]
    );

    invalidateShopCache(guildId);
    return result.rows[0];
  } catch (error) {
    logSystemError(`Failed to add shop item for guild ${guildId}: ${sanitizeError(error)}`);
    throw error;
  }
}

/**
 * Update a shop item
 */
export async function updateShopItem(itemId, updates, guildId = null) {
  try {
    const numId = parseInt(itemId, 10);
    if (isNaN(numId)) throw new Error(`Invalid item ID: ${itemId}`);

    const allowedFields = ['name', 'description', 'price', 'duration_seconds', 'stock', 'is_active', 'role_id', 'category_id', 'item_type', 'is_pack', 'contents', 'required_items', 'default_image_url', 'rarity', 'is_tradable', 'color'];
    const setClauses = [];
    const values = [];
    let paramIndex = 1;

    for (const [key, value] of Object.entries(updates)) {
      if (allowedFields.includes(key)) {
        setClauses.push(`${key} = $${paramIndex}`);
        // Handle JSON serialization for arrays/objects
        if ((key === 'contents' || key === 'required_items') && typeof value === 'object') {
          values.push(JSON.stringify(value));
        } else {
          values.push(value);
        }
        paramIndex++;
      }
    }

    if (setClauses.length === 0) {
      sysError('Update Shop Item Rejected', 'No valid fields to update', { detail: `Item: ${itemId}` });
      throw new Error('No valid fields to update');
    }

    setClauses.push(`updated_at = NOW()`);
    values.push(numId);

    let whereClause = `WHERE id = $${paramIndex}`;
    if (guildId) {
      paramIndex++;
      whereClause += ` AND guild_id = $${paramIndex}`;
      values.push(String(guildId));
    }

    const result = await query(
      `UPDATE shop_items SET ${setClauses.join(', ')} ${whereClause} RETURNING *`,
      values
    );

    invalidateShopCache(guildId || result.rows[0]?.guild_id);
    return result.rows[0];
  } catch (error) {
    logSystemError(`Failed to update shop item ${itemId}: ${sanitizeError(error)}`);
    throw error;
  }
}

/**
 * Delete a shop item and remove from all user inventories and pack contents
 */
export async function deleteShopItem(itemId, guildId = null) {
  try {
    const numId = parseInt(itemId, 10);
    if (isNaN(numId)) return false;

    if (!guildId) {
      sysError('Shop Item Deletion Blocked', 'Refusing to delete shop item without guildId scoping', { detail: `ItemID: ${numId}` });
      return false;
    }

    const gId = String(guildId);

    // 1. Purge from Level / Battlepass Rewards (Multi-rewards and single reward)
    try {
      await query('DELETE FROM battlepass_rewards WHERE shop_item_id = $1 AND guild_id = $2', [numId, gId]);
      await query('UPDATE battlepass_config SET reward_item_id = NULL WHERE reward_item_id = $1 AND guild_id = $2', [numId, gId]);
    } catch (e) {
      logSystemError(`Failed to clean level rewards for deleted item ${numId}: ${sanitizeError(e)}`);
    }

    // 2. Purge from Loot Boxes / Chests
    try {
      await query(
        `DELETE FROM loot_box_items lbi
         USING loot_boxes lb
         WHERE lbi.loot_box_id = lb.id AND lbi.shop_item_id = $1 AND lb.guild_id = $2`,
        [numId, gId]
      );
    } catch (e) {
      logSystemError(`Failed to clean loot boxes for deleted item ${numId}: ${sanitizeError(e)}`);
    }

    // 3. Purge from Pack Contents
    try {
      const packsResult = await query(
        `SELECT id, contents FROM shop_items WHERE guild_id = $1 AND item_type = 'pack' AND contents IS NOT NULL`,
        [gId]
      );
      for (const pack of packsResult.rows) {
        let contents = pack.contents;
        if (typeof contents === 'string') {
          try { contents = JSON.parse(contents); } catch (_) { contents = []; }
        }
        if (!Array.isArray(contents)) continue;
        const filtered = contents.filter(id => id !== numId);
        if (filtered.length !== contents.length) {
          await query(`UPDATE shop_items SET contents = $1 WHERE id = $2`, [JSON.stringify(filtered), pack.id]);
        }
      }
    } catch (e) {
      logSystemError(`Failed to clean packs for deleted item ${numId}: ${sanitizeError(e)}`);
    }

    // 4. Scrub from other items' prerequisites
    try {
      await scrubPrerequisiteFromGuild(gId, numId);
    } catch (e) {
      logSystemError(`Failed to scrub prerequisites for deleted item ${numId}: ${sanitizeError(e)}`);
    }

    // 5. Cancel pending trades involving this item
    try {
      const pendingTrades = await query(
        `SELECT id, sender_items, target_items FROM trades WHERE guild_id = $1 AND status = 'pending'`,
        [gId]
      );
      for (const trade of pendingTrades.rows) {
        let sItems = trade.sender_items;
        let tItems = trade.target_items;
        if (typeof sItems === 'string') { try { sItems = JSON.parse(sItems); } catch (_) { sItems = []; } }
        if (typeof tItems === 'string') { try { tItems = JSON.parse(tItems); } catch (_) { tItems = []; } }
        const hasItem = (Array.isArray(sItems) && sItems.some(i => i.id === numId || i.itemId === numId)) ||
                        (Array.isArray(tItems) && tItems.some(i => i.id === numId || i.itemId === numId));
        if (hasItem) {
          await query(`UPDATE trades SET status = 'cancelled', updated_at = NOW() WHERE id = $1`, [trade.id]);
        }
      }
    } catch (e) {
      logSystemError(`Failed to cancel trades for deleted item ${numId}: ${sanitizeError(e)}`);
    }

    // 6. Purge dropped items in chat
    try {
      await query('DELETE FROM dropped_items WHERE shop_item_id = $1 AND guild_id = $2', [numId, gId]);
    } catch (_) {}

    // 7. Cleanup associated shop posts and drop claims
    try {
      const postRes = await query('SELECT message_id FROM shop_posts WHERE item_id = $1 AND guild_id = $2', [numId, gId]);
      if (postRes.rows.length > 0) {
        const msgIds = postRes.rows.map(r => r.message_id);
        await query('DELETE FROM shop_drop_claims WHERE message_id = ANY($1)', [msgIds]);
        await query('DELETE FROM shop_posts WHERE item_id = $1 AND guild_id = $2', [numId, gId]);
      }
    } catch (_) {}

    // 8. Delete from user_inventory and shop_items
    await query('DELETE FROM user_inventory WHERE shop_item_id = $1 AND guild_id = $2', [numId, gId]);
    await query('DELETE FROM shop_items WHERE id = $1 AND guild_id = $2', [numId, gId]);

    invalidateShopCache(guildId);
    sysLog('Shop Item Deleted', { detail: `ItemID: ${numId}`, guild: gId });
    return true;
  } catch (error) {
    logSystemError(`Failed to delete shop item: ${sanitizeError(error)}`);
    return false;
  }
}

/**
 * Helper: Check if a member meets all Required Items prerequisites.
 * Integers = Must own the item in shop_inventory.
 * "booster:X" = Must currently have the Discord booster role X.
 */
export async function checkPrerequisites(member, guildId, requiredItems, client = null) {
  if (!requiredItems || !Array.isArray(requiredItems) || requiredItems.length === 0) {
    return { met: true, missingItemIds: [], missingBooster: false, missingMvp: false };
  }

  const pool = client || getPool();
  const userId = member.user.id;
  const missingItemIds = [];
  let missingBooster = false;
  let missingMvp = false;

  for (const req of requiredItems) {
    // 1. Canonical REQUIRE_BOOSTER sentinel (new format)
    if (req === 'REQUIRE_BOOSTER') {
      // Check premiumSince (native booster status) or the guild booster role
      const boosterRoleId = member.guild?.roles?.premiumSubscriberRole?.id;
      const hasBoosterRole = boosterRoleId && (
        member.roles?.cache?.has
          ? member.roles.cache.has(boosterRoleId)
          : (Array.isArray(member._roles)
              ? member._roles.includes(boosterRoleId)
              : (Array.isArray(member.roles) ? member.roles.includes(boosterRoleId) : false))
      );
      const isBooster = (member.premiumSince !== null && member.premiumSince !== undefined) || hasBoosterRole;
      if (!isBooster) {
        missingBooster = true;
      }
      continue;
    }

    // 1a. Legacy booster format: "booster:<roleId>"
    if (typeof req === 'string' && req.startsWith('booster:')) {
      const roleId = req.split(':')[1];
      const hasRole = member.roles?.cache?.has
        ? member.roles.cache.has(roleId)
        : (Array.isArray(member._roles)
            ? member._roles.includes(roleId)
            : (Array.isArray(member.roles) ? member.roles.includes(roleId) : false));
      if (!hasRole) {
        missingBooster = true;
      }
      continue;
    }

    // 2. Canonical REQUIRE_MVP sentinel (new format)
    if (req === 'REQUIRE_MVP') {
      try {
        const { isUserMvp } = await import('../mvp/mvpCache.js');
        if (!isUserMvp(guildId, member.user.id)) {
          missingMvp = true;
        }
      } catch (error) {
        sysError('MVP Prereq Check Failed', error, { user: member.user.id, guild: guildId });
        missingMvp = true;
      }
      continue;
    }

    // 2a. Legacy MVP format: "mvp:<roleId>"
    if (typeof req === 'string' && req.startsWith('mvp:')) {
      const reqRoleId = req.split(':')[1];
      
      try {
        const { getGuildConfig } = await import('../storage/config.js');
        const config = await getGuildConfig(guildId);
        
        // Failsafe Auto-Unlinking: If the MVP requirement on the item doesn't match the current
        // guild setting, the admin changed/deleted the MVP role. Bypass the requirement.
        if (!config || config.mvpRoleId !== reqRoleId) {
          continue; 
        }

        // Use the in-memory KotH cache for an O(1) real-time check
        const { isUserMvp } = await import('../mvp/mvpCache.js');
        if (!isUserMvp(guildId, userId)) {
          missingMvp = true;
        }
      } catch (error) {
        sysError('MVP Prereq Check Failed', error, { user: userId, guild: guildId });
        missingMvp = true; 
      }
      continue;
    }

  // 3. Standard Item Check (Active for Timed Items, Inventory Ownership for Permanent)
  if (Number.isInteger(req)) {
    // SELF-HEALING: Verify item still exists in shop_items and check its duration configuration
    const reqItemRes = await pool.query(
      'SELECT id, name, duration_seconds, duration_hours FROM shop_items WHERE id = $1',
      [req]
    );
    if (reqItemRes.rowCount === 0) {
      sysLog('Self-Healing Prereq', { guild: guildId, detail: `Ghost prerequisite detected: Item ${req} no longer exists. Skipping.` });
      continue;
    }

    const reqItem = reqItemRes.rows[0];
    const isTimed = Boolean(
      (reqItem.duration_seconds && reqItem.duration_seconds > 0) ||
      (reqItem.duration_hours && reqItem.duration_hours > 0)
    );

    if (isTimed) {
      // Structural Fix: Timed prerequisite items MUST be currently active and unexpired
      const activeRes = await pool.query(
        `SELECT id FROM user_inventory
         WHERE user_id = $1 AND guild_id = $2 AND shop_item_id = $3
           AND is_active = true
           AND expires_at IS NOT NULL
           AND expires_at > NOW()`,
        [userId, guildId, req]
      );
      if (activeRes.rowCount === 0) {
        missingItemIds.push(req);
      }
    } else {
      // Permanent items require standard inventory ownership
      const res = await pool.query(
        'SELECT id FROM user_inventory WHERE user_id = $1 AND guild_id = $2 AND shop_item_id = $3',
        [userId, guildId, req]
      );
      if (res.rowCount === 0) {
        missingItemIds.push(req);
      }
    }
    continue;
  }
  }

  const met = missingItemIds.length === 0 && !missingBooster && !missingMvp;
  return { met, missingItemIds, missingBooster, missingMvp };
}

/**
 * Helper: Format comprehensive prerequisite error messages
 */
export async function formatPrerequisiteError(prereqs, guildId) {
  const { missingItemIds = [], missingBooster = false, missingMvp = false } = prereqs || {};
  const reqs = [];

  if (missingMvp) reqs.push('Server MVP');
  if (missingBooster) reqs.push('Server Booster');

  if (missingItemIds.length > 0) {
    const itemNamesRes = await query(
      'SELECT name FROM shop_items WHERE id = ANY($1)',
      [missingItemIds]
    );
    const names = itemNamesRes.rows
      .filter(r => r && r.name)
      .map(r => `**${r.name}**`);

    if (names.length > 0) {
      reqs.push(names.join(' & '));
    }
  }

  if (reqs.length === 0) return 'None';
  return reqs.join(' & ');
}

/**
 * Self-Healing: Removes a specific item ID from the required_items JSONB array
 * of all shop items in a guild. Used when an item is deleted or deactivated.
 */
export async function scrubPrerequisiteFromGuild(guildId, itemId) {
  try {
    const itemIntId = typeof itemId === 'string' ? parseInt(itemId, 10) : itemId;
    if (!Number.isInteger(itemIntId)) return 0;

    // Compare as JSONB directly so non-numeric string entries (e.g. REQUIRE_BOOSTER) are preserved safely
    const res = await query(
      `UPDATE shop_items 
       SET required_items = (
         SELECT COALESCE(jsonb_agg(elem), '[]'::jsonb)
         FROM jsonb_array_elements(required_items) elem
         WHERE elem != to_jsonb($1::int)
           AND elem != to_jsonb(($1::int)::text)
       )
       WHERE guild_id = $2 
         AND jsonb_typeof(required_items) = 'array'
         AND (
           required_items @> jsonb_build_array($1::int)
           OR required_items @> jsonb_build_array(($1::int)::text)
         )`,
      [itemIntId, guildId]
    );

    if (res.rowCount > 0) {
      sysLog('Self-Healing Scrub', { guild: guildId, detail: `Scrubbed item ${itemIntId} from ${res.rowCount} prerequisite lists` });
    }
    return res.rowCount;
  } catch (error) {
    sysError('Self-Healing Scrub Failed', error, { guild: guildId, detail: `ItemID: ${itemId}` });
    return 0;
  }
}

/**
 * Strict Dependency Sweep:
 * Checks ALL active items for a user and uneclips anything that no longer meets prerequisites.
 * Triggered after drops, trades, or losing booster status.
 */
export async function runDependencySweep(userId, guildId, member, client = null) {
  const pool = client || getPool();
  const unequippedNames = [];

  try {
    // 1. Fetch all currently active items
    const activeItems = await pool.query(
      `SELECT ui.id, si.id as shop_item_id, si.name, si.role_id, si.required_items 
       FROM user_inventory ui
       JOIN shop_items si ON ui.shop_item_id = si.id
       WHERE ui.user_id = $1 AND ui.guild_id = $2 AND ui.is_active = true`,
      [userId, guildId]
    );

    if (activeItems.rows.length === 0) return [];

    // 2. Re-verify each active item
    for (const item of activeItems.rows) {
      const prereqs = await checkPrerequisites(member, guildId, item.required_items, pool);
      
      if (!prereqs.met) {
        // Requirement lost -> Unequip
        await pool.query('UPDATE user_inventory SET is_active = false WHERE id = $1', [item.id]);

        if (item.role_id) {
          const roles = item.role_id.split(/[,\s]+/);
          for (const rid of roles) {
            try { await member.roles.remove(rid, 'Requirement no longer met (Dependency Sweep)'); } catch (e) { }
          }
        }
        unequippedNames.push(item.name);
        sysLog('Dependency Unequip', { user: userId, guild: guildId, detail: `Item: ${item.shop_item_id} (${item.name}) due to lost prereqs` });
      }
    }

    // 3. Log Results
    if (unequippedNames.length > 0) {
      sendLog(member.guild, 'inventory', 'orange', '⛓️ Dependency Cascade', 
        `<@${member.user.id}> had items unequipped because requirements were no longer met:\n` +
        `• Items: ${unequippedNames.map(n => `**${n}**`).join(', ')}`
      );
    }

    return unequippedNames;
  } catch (error) {
    sysError('Dependency Sweep Failed', error, { user: userId, guild: guildId });
    return [];
  }
}


/**
 * Cleans up inventory for a user who has left the server.
 * Called from the guildMemberRemove event handler.
 * Marks all their active inventory records as inactive (does NOT delete them —
 * historical records are preserved for admin auditing).
 *
 * @param {string} userId  - The departed user's ID
 * @param {string} guildId - The guild they left
 */
export async function cleanupDepartedMember(userId, guildId) {
  try {
    await query(
      `UPDATE user_inventory SET is_active = false
       WHERE user_id = $1 AND guild_id = $2 AND is_active = true`,
      [userId, guildId]
    );
    sysLog('Member Leave Cleanup', { user: userId, guild: guildId, detail: 'Inventory deactivated on member leave' });
  } catch (error) {
    sysError('Member Leave Cleanup Failed', error, { user: userId, guild: guildId });
  }
}

/**
 * Startup reconciliation: fetches all current guild members and deactivates
 * inventory records for users who left while the bot was offline.
 * Runs once per guild on bot ready — safe to call in background.
 *
 * @param {Guild} guild - The Discord.js Guild object
 */
export async function reconcileGuildInventory(guild) {
  try {
    // 1. Find only user_ids that actually have active inventory records in this guild
    const result = await query(
      `SELECT DISTINCT user_id FROM user_inventory
       WHERE guild_id = $1 AND is_active = true`,
      [guild.id]
    );

    if (!result.rows || result.rows.length === 0) return;

    const activeUserIds = result.rows.map(r => r.user_id);
    const departed = [];

    // 2. Check each active inventory holder without requesting a full-guild member chunk (Opcode 8)
    for (const userId of activeUserIds) {
      if (guild.members.cache.has(userId)) continue;
      try {
        const member = await guild.members.fetch(userId).catch(() => null);
        if (!member) {
          departed.push(userId);
        }
      } catch (err) {
        if (err.code === 10007 || err.status === 404) {
          departed.push(userId);
        }
      }
    }

    if (departed.length === 0) return;

    // 3. Deactivate inventory for all departed users in one query
    await query(
      `UPDATE user_inventory SET is_active = false
       WHERE guild_id = $1 AND user_id = ANY($2::text[]) AND is_active = true`,
      [guild.id, departed]
    );

    sysLog('Startup Inventory Reconciliation', {
      guild: guild.id,
      detail: `Deactivated inventory for ${departed.length} users who left while offline`
    });
  } catch (error) {
    sysError('Startup Inventory Reconciliation Failed', error, { guild: guild.id });
  }
}



/**
 * Purchase an item from the shop
 * @param {string} userId - The buyer's user ID

 * @param {string} guildId - The guild ID
 * @param {number} itemId - The shop item ID
 * @param {object} member - The Discord member object
 * @param {object} options - Optional settings
 * @param {boolean} options.skipBalanceDeduction - If true, skip balance check/deduction (used when * @param {Object} options - Additional options including seller information and payout
 */
export async function purchaseItem(userId, guildId, itemId, member, options = {}) {
  const { sellerId = '0', payoutAmount = 0, skipBalanceDeduction = false, overridePrice = null, quantity = 1, messageId = null, claimLimit = null } = options;
  // qty is the validated integer quantity the user wants to buy (always >= 1)
  const qty = Math.max(1, Math.floor(Number(quantity) || 1));
  const pool = getPool();
  const client = await pool.connect();
  let transactionId = null;

  try {
    await client.query('BEGIN');

    // ========== EVENT-DRIVEN PURGE (Lazy Evaluation) ==========
    await purgeUserInventory(userId, guildId, member);

    // ========== STEP 1: Validate Shop Item ==========
    // FOR UPDATE locks this row until transaction commits - prevents race condition on stock
    const itemResult = await client.query(
      `SELECT si.* 
       FROM shop_items si
       WHERE si.id = $1 AND si.guild_id = $2
       FOR UPDATE`,
      [itemId, guildId]
    );

    if (itemResult.rows.length === 0) {
      await client.query('ROLLBACK');
      sysLog('Purchase Attempt Failed', { user: userId, guild: guildId, detail: `ItemID: ${itemId} | Reason: Item not found` });
      return { success: false, error: 'Item not found' };
    }

    const item = itemResult.rows[0];

    // Define effectivePrice (Check for admin override from button first)
    const rawPrice = (overridePrice !== null && overridePrice !== undefined) ? overridePrice : item.price;

    // ========== NULL-PRICE GUARD ==========
    // Use effectivePrice for the safety check. Hard-block if no global or button price exists.
    if (rawPrice === null || rawPrice === undefined) {
      await client.query('ROLLBACK');
      sysLog('Purchase Blocked', { user: userId, guild: guildId, detail: `Item: ${item.name} | Reason: Price not set` });
      return { success: false, error: 'This item does not have a price set yet. Contact an admin.' };
    }

    let effectivePrice = parseInt(rawPrice, 10);
    if (isNaN(effectivePrice) || effectivePrice < 0) {
      await client.query('ROLLBACK');
      sysLog('Purchase Blocked', { user: userId, guild: guildId, detail: `Item: ${item.name} | Reason: Invalid price (${rawPrice})` });
      return { success: false, error: 'This item has an invalid price configured. Contact an admin.' };
    }

    // ========== PREREQUISITE CHECK (Informational Only) ==========
    // We NO LONGER block purchases based on prerequisites.
    // Why? Because all items are added as UNEQUIPPED/DEACTIVATED.
    // Requirements are strictly enforced when the user tries to ACTIVATE/EQUIP the item in their inventory.
    // This allows users to buy packs or "stock up" on items they plan to use later.
    // However, we still log a warning if they don't meet them yet.
    const audit = await checkPrerequisites(member, guildId, item.required_items, client);
    if (!audit.met) {
      const errorMsg = await formatPrerequisiteError(audit, guildId);
      sysLog('Purchase Prereq Warning', { user: userId, guild: guildId, detail: `Item: ${item.name} | Missing: ${errorMsg}` });
    }

    // Check if item is active
    if (!item.is_active) {
      await client.query('ROLLBACK');
      sysLog('Purchase Attempt Failed', { user: userId, guild: guildId, detail: `Item: ${item.name} | Reason: Inactive` });
      return { success: false, error: 'This item is no longer available' };
    }

    // Check stock: Post-level stock takes precedence over catalog stock when purchase is from a tracked post
    let postRow = null;
    if (messageId) {
      const postRes = await client.query(
        `SELECT current_stock, max_stock, post_mode, claim_limit_per_user FROM shop_posts WHERE message_id = $1 FOR UPDATE`,
        [messageId]
      );
      if (postRes.rows.length > 0) {
        postRow = postRes.rows[0];
      }
    }

    // ========== ATOMIC DROP / CLAIM LIMIT GUARD ==========
    const effectiveClaimLimit = claimLimit !== null && claimLimit !== undefined
      ? parseInt(claimLimit, 10)
      : (postRow?.claim_limit_per_user !== null && postRow?.claim_limit_per_user !== undefined ? parseInt(postRow.claim_limit_per_user, 10) : null);

    if (effectiveClaimLimit && effectiveClaimLimit > 0 && messageId) {
      const claimCheckRes = await client.query(
        `SELECT claim_count FROM shop_drop_claims WHERE message_id = $1 AND user_id = $2 FOR UPDATE`,
        [messageId, userId]
      );
      const currentClaims = parseInt(claimCheckRes.rows[0]?.claim_count || 0, 10);
      if (currentClaims + qty > effectiveClaimLimit) {
        await client.query('ROLLBACK');
        const remaining = Math.max(0, effectiveClaimLimit - currentClaims);
        sysLog('Purchase Blocked: Claim Limit', { user: userId, guild: guildId, detail: `Message: ${messageId} | Claimed: ${currentClaims} | Limit: ${effectiveClaimLimit}` });
        return {
          success: false,
          error: currentClaims >= effectiveClaimLimit
            ? `You have reached your claim limit (${effectiveClaimLimit}) for this item.`
            : `You can only claim up to ${remaining} more of this item (Limit: ${effectiveClaimLimit}).`
        };
      }
    }

    const hasPostStock = Boolean(postRow && postRow.current_stock !== undefined && postRow.current_stock !== null);
    const isPostUnlimited = Boolean(postRow && postRow.current_stock === null);

    if (hasPostStock) {
      if (postRow.current_stock < qty) {
        await client.query('ROLLBACK');
        sysLog('Purchase Attempt Failed', { user: userId, guild: guildId, detail: `Item: ${item.name} | Reason: Post out of stock (need ${qty}, have ${postRow.current_stock})` });
        return { success: false, error: postRow.current_stock <= 0 ? 'Item out of stock' : `Only ${postRow.current_stock} left in stock.` };
      }
    } else if (!isPostUnlimited && item.stock !== null && item.stock < qty) {
      await client.query('ROLLBACK');
      sysLog('Purchase Attempt Failed', { user: userId, guild: guildId, detail: `Item: ${item.name} | Reason: Out of stock (need ${qty}, have ${item.stock})` });
      return { success: false, error: item.stock <= 0 ? 'Item out of stock' : `Only ${item.stock} left in stock.` };
    }

    // Capture initial balances for logging (BEFORE update)
    const buyerBalRes = await client.query('SELECT balance FROM user_balances WHERE user_id = $1 AND guild_id = $2', [userId, guildId]);
    const buyerBefore = parseInt(buyerBalRes.rows[0]?.balance || 0);

    let sellerBefore = 0;
    let sellerMember = null;
    if (sellerId !== '0') {
        const sellerBalRes = await client.query('SELECT balance FROM user_balances WHERE user_id = $1 AND guild_id = $2', [sellerId, guildId]);
        sellerBefore = parseInt(sellerBalRes.rows[0]?.balance || 0);
        sellerMember = await member.guild.members.fetch(sellerId).catch(() => null);
    }

    // Define effectivePrice (Check for admin override first)

    // Define checkRoleSafety helper
    const botMember = member.guild?.members?.me || await member.guild?.members?.fetchMe?.().catch(() => null);
    const botHighest = botMember?.roles?.highest;
    const checkRoleSafety = (rId) => {
      if (!rId) return true;
      const role = member.guild?.roles?.cache?.get(rId);
      if (!role) return true; // Role might be deleted, we'll just ignore it later or fail? 
      // If role exists but we can't manage it:
      if (botHighest && role.comparePositionTo(botHighest) >= 0) {
        return false;
      }
      return true;
    };

    // Check for Temporary Item Logic
    const isTemp = (item.duration_seconds && item.duration_seconds > 0) || (item.duration_hours && item.duration_hours > 0);
    const isLocked = item.is_tradable === false;

    // ========== LOCKED ITEM RULES ==========
    // Locked items operate the old way: max 1 copy per user, no bulk purchase.
    if (isLocked) {
      // Lock user's inventory rows to prevent concurrent spam purchases (no aggregate with FOR UPDATE!)
      const lockedCheck = await client.query(
        `SELECT id, COALESCE(quantity, 1) as quantity
         FROM user_inventory
         WHERE user_id = $1 AND guild_id = $2 AND shop_item_id = $3
         FOR UPDATE`,
        [userId, guildId, itemId]
      );
      const lockedTotal = lockedCheck.rows.reduce((sum, r) => sum + (parseInt(r.quantity) || 1), 0);
      if (lockedTotal >= 1) {
        await client.query('ROLLBACK');
        sysLog('Purchase Attempt Failed', { user: userId, guild: guildId, detail: `Item: ${item.name} | Reason: Locked item already owned (qty: ${lockedTotal})` });
        return { success: false, error: 'You already own that item.' };
      }
    }

    // ========== TEMP ITEM CHECK ==========
    // Temporary items can be stacked (multiple inactive copies in inventory).
    // We no longer block buying if an inactive temp exists — the user can buy more and stack durations.
    if (isTemp) {
      const activeTemp = await client.query(
        `SELECT id, expires_at FROM user_inventory 
         WHERE user_id = $1 AND guild_id = $2 AND shop_item_id = $3 AND is_active = true AND expires_at > NOW()`,
        [userId, guildId, itemId]
      );
      // If already active, only block if also Locked (Locked+Temp = strict 1 copy)
      if (activeTemp.rows.length > 0 && isLocked) {
        await client.query('ROLLBACK');
        sysLog('Purchase Attempt Failed', { user: userId, guild: guildId, detail: `Item: ${item.name} | Reason: Locked temporary item already active` });
        return { success: false, error: 'Wait for the item to expire before buying it again.' };
      }
    }

    // Track pack info for later use
    let packInfo = null;

    if (item.item_type === 'pack' && item.contents && Array.isArray(item.contents) && item.contents.length > 0) {
      // PACK LOGIC: Allow partial purchases - only add missing items
      const contentIds = item.contents;

      // Check what the user already owns
      const ownedResult = await client.query(
        `SELECT shop_item_id FROM user_inventory 
             WHERE user_id = $1 AND guild_id = $2 AND shop_item_id = ANY($3)`,
        [userId, guildId, contentIds]
      );

      const ownedIds = new Set(ownedResult.rows.map(r => r.shop_item_id));
      const ownedCount = ownedIds.size;
      const totalCount = contentIds.length;

      // Only block if user owns ALL items in the pack
      if (ownedCount >= totalCount) {
        await client.query('ROLLBACK');
        sysLog('Purchase Attempt Failed', { user: userId, guild: guildId, detail: `Pack: ${item.name} | Reason: All contents already owned` });
        return { success: false, error: 'You already have that pack.' };
      }

      // Calculate missing items
      const missingIds = contentIds.filter(id => !ownedIds.has(id));

      // Store pack info for later (to add only missing items)
      packInfo = {
        missingIds: missingIds,
        ownedCount: ownedCount,
        totalCount: totalCount,
        newCount: missingIds.length
      };

      // Full price (or override) - no discount for partial ownership
      effectivePrice = (overridePrice !== null && overridePrice !== undefined) ? Number(overridePrice) : item.price;

      // Check roles of MISSING contents for safety (only check what we're adding)
      const contentItemsRes = await client.query(
        `SELECT role_id FROM shop_items WHERE id = ANY($1) AND guild_id = $2`,
        [missingIds, guildId]
      );

      for (const cItem of contentItemsRes.rows) {
        if (cItem.role_id && !checkRoleSafety(cItem.role_id)) {
          await client.query('ROLLBACK');
          sysLog('Purchase Attempt Failed', { user: userId, guild: guildId, detail: `Pack: ${item.name} | Reason: Hierarchy restriction on content role ${cItem.role_id}` });
          return { success: false, error: 'Some roles in this pack is higher than my role. Please contact an admin.' };
        }
      }

    }

    // ========== STEP 3: Verify User Balance (Lock Wallet) ==========
    // Total cost is effectivePrice * qty for unlocked bulk purchases.
    // Locked items always use qty=1 (enforced above).
    const safeEffectivePrice = Math.max(0, parseInt(effectivePrice, 10) || 0);
    const safeQty = isLocked ? 1 : Math.max(1, parseInt(qty, 10) || 1);
    const totalCost = safeEffectivePrice * safeQty;

    let currentBalance = 0;
    if (!skipBalanceDeduction) {
      let balanceResult = await client.query(
        'SELECT balance FROM user_balances WHERE user_id = $1 AND guild_id = $2 FOR UPDATE',
        [userId, guildId]
      );

      if (balanceResult.rows.length === 0) {
        balanceResult = await client.query(
          `INSERT INTO user_balances (user_id, guild_id, balance) VALUES ($1, $2, 0)
           ON CONFLICT (user_id, guild_id) DO UPDATE SET updated_at = NOW()
           RETURNING balance`,
          [userId, guildId]
        );
      }

      currentBalance = parseInt(balanceResult.rows[0]?.balance || 0, 10);

      if (currentBalance < totalCost) {
        await client.query('ROLLBACK');
        sysLog('Purchase Attempt Failed', { user: userId, guild: guildId, detail: `Item: ${item.name} | Reason: Insufficient funds (Bal: ${currentBalance}, Req: ${totalCost})` });
        sendLog(member.guild, 'shop', 'red', '❌ Purchase Failed', `${getUserLogName(member)} tried to buy **${safeQty > 1 ? `${safeQty}x ` : ''}${item.name}** but has insufficient funds.\n• Required: **${totalCost.toLocaleString()}** ${COIN_EMOJI}\n• Balance: **${currentBalance.toLocaleString()}** ${COIN_EMOJI}`);
        return { success: false, error: 'Insufficient balance' };
      }
    }

    // ========== STEP 4: Handle Inventory & Contents (Add FIRST) ==========

    // Define helper to add item to inventory using UPSERT quantity stacking.
    // For packs and locked items, always inserts a new row (no stacking).
    // For unlocked items, increments quantity on an existing inactive row, or inserts new.
    const addToInventory = async (targetItem, purchaseSource = 'shop', addQty = 1) => {
      const isActive = false;
      const expiresAt = null;
      const targetIsLocked = targetItem.is_tradable === false;

      // Packs and locked items: always insert a new row (no quantity stacking)
      if (targetIsLocked || targetItem.item_type === 'pack') {
        const res = await client.query(
          `INSERT INTO user_inventory (
              user_id, guild_id, shop_item_id, role_id, expires_at,
              purchase_source, is_active, source, quantity
            )
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'SHOP', 1)
             RETURNING *`,
          [userId, guildId, targetItem.id, targetItem.role_id, expiresAt, purchaseSource, isActive]
        );
        return { inventoryItem: res.rows[0], isActive };
      }

      // Unlocked items: UPSERT — increment quantity on the existing inactive row (no active/expires_at row)
      // INSERT ... ON CONFLICT is not suitable here since there's no unique constraint on (user_id, shop_item_id).
      // Instead, SELECT the existing inactive row first, then UPDATE or INSERT.
      const existing = await client.query(
        `SELECT id FROM user_inventory
         WHERE user_id = $1 AND guild_id = $2 AND shop_item_id = $3
           AND expires_at IS NULL
         ORDER BY is_active DESC LIMIT 1`,
        [userId, guildId, targetItem.id]
      );

      if (existing.rows.length > 0) {
        // Increment existing inactive stack
        const res = await client.query(
          `UPDATE user_inventory
           SET quantity = COALESCE(quantity, 1) + $1, purchase_source = $2, purchased_at = NOW()
           WHERE id = $3
           RETURNING *`,
          [addQty, purchaseSource, existing.rows[0].id]
        );
        return { inventoryItem: res.rows[0], isActive: false };
      }

      // No existing inactive row — insert new
      const res = await client.query(
        `INSERT INTO user_inventory (
            user_id, guild_id, shop_item_id, role_id, expires_at,
            purchase_source, is_active, source, quantity
          )
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'SHOP', $8)
           RETURNING *`,
        [userId, guildId, targetItem.id, targetItem.role_id, expiresAt, purchaseSource, isActive, addQty]
      );
      return { inventoryItem: res.rows[0], isActive };
    };

    // Add Main Item — pass the full requested qty (locked always uses 1 enforced above)
    const { inventoryItem: mainInvItem, isActive: mainActive } = await addToInventory(item, 'shop', isLocked ? 1 : qty);

    // Handle Pack Contents — grant ALL bundled items (quantity stacking applies per item)
    // Locked items inside a pack still obey the 1-copy rule.
    if (packInfo && packInfo.missingIds.length > 0) {
      const contentItemsRes = await client.query(
        `SELECT * FROM shop_items WHERE id = ANY($1) AND guild_id = $2`,
        [packInfo.missingIds, guildId]
      );

      let skippedCount = 0;
      for (const contentItem of contentItemsRes.rows) {
        // Validate role exists before adding (skip ghost items)
        if (contentItem.role_id) {
          const firstRoleId = contentItem.role_id.split(/[,\s]+/)[0];
          const roleExists = member.guild.roles.cache.has(firstRoleId);
          if (!roleExists) {
            sysLog('Pack Sync Notice', { user: userId, guild: guildId, detail: `Skipping ghost item "${contentItem.name}" in pack ${item.name}` });
            skippedCount++;
            continue;
          }
        }
        // If content item is Locked, check if user already owns 1 copy before adding
        if (contentItem.is_tradable === false) {
          const lockCheck = await client.query(
            `SELECT COALESCE(SUM(COALESCE(quantity, 1)), 0) as total FROM user_inventory
             WHERE user_id = $1 AND guild_id = $2 AND shop_item_id = $3`,
            [userId, guildId, contentItem.id]
          );
          if (parseInt(lockCheck.rows[0]?.total || 0) >= 1) {
            sysLog('Pack Locked Skip', { user: userId, guild: guildId, detail: `Skipping locked item "${contentItem.name}" — already owned` });
            skippedCount++;
            continue;
          }
        }
        await addToInventory(contentItem, 'pack', 1);
      }
      if (skippedCount > 0) {
        packInfo.skippedCount = skippedCount;
      }
    } else if (!packInfo && item.contents && Array.isArray(item.contents) && item.contents.length > 0) {
      // Non-pack item with contents (fallback)
      const contentIds = item.contents;
      const contentItemsRes = await client.query(
        `SELECT * FROM shop_items WHERE id = ANY($1) AND guild_id = $2`,
        [contentIds, guildId]
      );

      for (const contentItem of contentItemsRes.rows) {
        if (contentItem.role_id) {
          const firstRoleId = contentItem.role_id.split(/[,\s]+/)[0];
          if (!member.guild.roles.cache.has(firstRoleId)) {
            sysLog('Pack Sync Notice', { user: userId, guild: guildId, detail: `Skipping ghost item "${contentItem.name}" in content chain` });
            continue;
          }
        }
        await addToInventory(contentItem, 'pack', 1);
      }
    }

    // ========== STEP 5: Deduct Coins (Charge SECOND) ==========
    let newBalance = currentBalance;

    if (!skipBalanceDeduction) {
      if (totalCost > 0) {
        const deductRes = await client.query(
          `UPDATE user_balances 
           SET balance = balance - $1, total_spent = total_spent + $1, updated_at = NOW()
           WHERE user_id = $2 AND guild_id = $3 AND balance >= $1
           RETURNING balance`,
          [totalCost, userId, guildId]
        );

        if (deductRes.rowCount === 0) {
          await client.query('ROLLBACK');
          sysWarn('Balance Underflow Prevented', {
            user: userId,
            guild: guildId,
            item: item.name,
            amount: totalCost,
            detail: `Purchase of ${qty}x ${item.name} aborted: insufficient balance`
          });
          return { success: false, error: 'Transaction rejected: Insufficient balance.' };
        }

        newBalance = parseInt(deductRes.rows[0].balance, 10);
      } else {
        const balResult = await client.query(
          'SELECT balance FROM user_balances WHERE user_id = $1 AND guild_id = $2',
          [userId, guildId]
        );
        newBalance = parseInt(balResult.rows[0]?.balance || 0, 10);
      }

      const itemLabel = qty > 1 ? `${qty}x ${item.name}` : item.name;
      await client.query(
        `INSERT INTO transactions (user_id, guild_id, amount, balance_after, type, description, reference_id)
         VALUES ($1, $2, $3, $4, 'purchase', $5, $6)`,
        [userId, guildId, -totalCost, newBalance, `Purchased ${itemLabel}`, itemId.toString()]
      );
    } else {
      const balResult = await client.query(
        'SELECT balance FROM user_balances WHERE user_id = $1 AND guild_id = $2',
        [userId, guildId]
      );
      newBalance = parseInt(balResult.rows[0]?.balance || 0, 10);
    }

    // Update stock — decrement post-level stock if post-tracked, otherwise catalog item stock
    if (hasPostStock) {
      await client.query(
        'UPDATE shop_posts SET current_stock = current_stock - $1, updated_at = NOW() WHERE message_id = $2',
        [qty, messageId]
      );
    } else if (!isPostUnlimited && item.stock !== null) {
      const effectiveQty = isLocked ? 1 : qty;
      await client.query(
        'UPDATE shop_items SET stock = stock - $1, updated_at = NOW() WHERE id = $2',
        [effectiveQty, itemId]
      );
    }

    // ========== STEP 5.5: Seller Payout (ATOMIC) ==========
    const isSelfPurchase = sellerId !== '0' && sellerId === userId;
    const hasSeller = sellerId !== '0' && !isSelfPurchase;
    const safePayout = Math.max(0, parseInt(payoutAmount, 10) || 0);
    
    if (hasSeller && safePayout > 0) {
      // 1. Give coins to seller (Canonical user_id, guild_id column and conflict order)
      const sellerRes = await client.query(
        `INSERT INTO user_balances (user_id, guild_id, balance, total_earned)
         VALUES ($1, $2, $3, $3)
         ON CONFLICT (user_id, guild_id) 
         DO UPDATE SET 
            balance = user_balances.balance + $3, 
            total_earned = user_balances.total_earned + $3, 
            updated_at = NOW()
         RETURNING balance`,
        [sellerId, guildId, safePayout]
      );

      const sellerAfterBal = parseInt(sellerRes.rows[0]?.balance || (sellerBefore + safePayout), 10);

      // 2. Log to seller's transaction history
      await client.query(
        `INSERT INTO transactions (user_id, guild_id, amount, balance_after, type, description, reference_id, created_at)
         VALUES ($1, $2, $3, $4, 'sale', $5, $6, NOW())`,
        [sellerId, guildId, safePayout, sellerAfterBal, `<@${userId}> bought **${item.name}**`, `sale_${itemId}_${userId}`]
      );
      
      sysLog('Seller Payout Executed', { user: sellerId, guild: guildId, detail: `Amount: ${safePayout} | Item: ${item.name} | From: ${userId}` });
    }

    // ========== STEP 5.6: Atomic Drop Claim Increment ==========
    if (effectiveClaimLimit && effectiveClaimLimit > 0 && messageId) {
      await client.query(
        `INSERT INTO shop_drop_claims (message_id, guild_id, user_id, claim_count, last_claimed_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (message_id, user_id)
         DO UPDATE SET claim_count = shop_drop_claims.claim_count + $4, last_claimed_at = NOW()`,
        [messageId, guildId, userId, isLocked ? 1 : qty]
      );
    }

    await client.query('COMMIT');

    // ========== STEP 6: Grant Roles (ONLY for Temporary Items) ==========
    // - Temp items: Auto-equipped (is_active=true), role granted immediately
    // - Permanent items: NOT auto-equipped (is_active=false), NO role granted
    //   User must go to inventory and click "Equip" manually to get the role

    if (mainActive && item.role_id) {
      // Only grant role for TEMPORARY items (auto-equipped)
      const roles = item.role_id.split(/[,\s]+/);
      for (const rid of roles) {
        try {
          const roleObj = member.guild?.roles?.cache?.get(rid);
          if (roleObj && hasAnyDangerousPermission(roleObj)) {
            sysWarn('Dangerous Role Grant Blocked', { user: userId, guild: guildId, role: rid, item: item.name, detail: 'Attempted to grant role with dangerous permissions via item purchase' });
            continue;
          }
          await member.roles.add(rid);
          sysLog('Role Granted', { user: userId, guild: guildId, detail: `RoleID: ${rid} | Reason: TEMP Item ${item.name}` });
        } catch (e) {
          sysError('Role Grant Failed', e, { user: userId, guild: guildId, detail: `RoleID: ${rid} | Item: ${item.name}` });
        }
      }
    }
    // Permanent items: No role granted here - user must equip from inventory

    // ========== DISCORD LOGS (Dual Receipt) ==========
    const buyerLogName = getUserLogName(member);
    const buyerAfter = buyerBefore - totalCost;
    const itemLabel = (isLocked ? 1 : qty) > 1 ? `${qty}x ${item.name}` : item.name;
    const lockedTag = isLocked ? ' (Locked)' : '';

    sysLog('Purchase Success', { 
      user: userId, 
      guild: guildId, 
      detail: `Item: ${itemLabel}${lockedTag} | Paid: ${totalCost} | New Bal: ${newBalance}` 
    });

    // 1. Buyer Log [Discord]
    sendLog(member.guild, 'shop', 'green', '🛒 Item Purchased', 
      `**User:** ${buyerLogName}\n` +
      `**Item:** \`${itemLabel}\`${lockedTag ? ` \`${lockedTag.trim()}\`` : ''}\n` +
      `**Price:** \`${totalCost.toLocaleString()}\` ${COIN_EMOJI}\n` +
      `**Balance:** \`${buyerBefore.toLocaleString()}\` ➡️ \`${buyerAfter.toLocaleString()}\``
    );

    // 2. Seller Log (Dual Receipt)
    if (hasSeller && payoutAmount > 0) {
      const sellerMember = await member.guild.members.fetch(sellerId).catch(() => null);
      const sellerLogName = sellerMember ? getUserLogName(sellerMember) : `Unknown (${sellerId})`;
      const sellerAfter = sellerBefore + payoutAmount;

      sendLog(member.guild, 'shop', 'green', '💰 Item Sold (Payout)', 
        `**User:** ${sellerLogName}\n` +
        `**Item:** \`${itemLabel}\` (Sold)\n` +
        `**Payout:** \`${payoutAmount.toLocaleString()}\` ${COIN_EMOJI}\n` +
        `**Balance:** \`${sellerBefore.toLocaleString()}\` ➡️ \`${sellerAfter.toLocaleString()}\``
      );
    }

    invalidateShopCache(guildId);

    return {
      success: true,
      newBalance,
      item,
      quantity: isLocked ? 1 : qty,
      pricePaid: totalCost,
      packInfo: packInfo,
      inventoryId: mainInvItem?.id || null
    };

  } catch (error) {
    await client.query('ROLLBACK');
    sysError('Purchase Critical Failure', error, { user: userId, guild: guildId, detail: `ItemID: ${itemId}` });
    return { success: false, error: 'Purchase failed due to an error.' };
  } finally {
    client.release();
  }
}


/**
 * Drop an item from inventory (Multiplayer System)
 */
export async function dropItem(userId, guildId, invId, member, dropQty = 1) {
  const pool = getPool();
  const client = await pool.connect();

  // Validate drop quantity
  const qty = Math.max(1, Math.floor(Number(dropQty) || 1));

  try {
    await client.query('BEGIN');

    // 1. Fetch and lock the inventory row
    const invRes = await client.query(
      `SELECT ui.*, si.name, si.role_id, si.is_tradable 
       FROM user_inventory ui
       JOIN shop_items si ON ui.shop_item_id = si.id
       WHERE ui.id = $1 AND ui.user_id = $2 AND ui.guild_id = $3
       FOR UPDATE`,
      [invId, userId, guildId]
    );

    if (invRes.rows.length === 0) {
      await client.query('ROLLBACK');
      throw new Error('Item not found in inventory');
    }

    const item = invRes.rows[0];
    const currentQty = parseInt(item.quantity) || 1;

    if (item.is_tradable === false) {
      await client.query('ROLLBACK');
      throw new Error('This item is locked and cannot be dropped');
    }

    // 1. Fetch all unactivated copies for this shop_item_id
    const unactRes = await client.query(
      `SELECT ui.*, si.name, si.role_id, si.is_tradable 
       FROM user_inventory ui
       JOIN shop_items si ON ui.shop_item_id = si.id
       WHERE ui.user_id = $1 AND ui.guild_id = $2 AND ui.shop_item_id = $3
         AND (ui.expires_at IS NULL OR ui.expires_at <= NOW())
       ORDER BY ui.id ASC
       FOR UPDATE`,
      [userId, guildId, item.shop_item_id]
    );

    const availableToDrop = unactRes.rows.reduce((sum, r) => sum + (parseInt(r.quantity, 10) || 1), 0);

    if (availableToDrop <= 0 || qty > availableToDrop) {
      await client.query('ROLLBACK');
      if (availableToDrop <= 0) {
        throw new Error('An active running temporary item cannot be dropped.');
      } else {
        throw new Error(`You can only drop up to ${availableToDrop} unactivated cop${availableToDrop === 1 ? 'y' : 'ies'} of this item.`);
      }
    }

    // 2. Role removal — only strip role if the user's total remaining quantity across ALL rows hits 0
    //    (they may have another active copy we should not strip)
    const totalRemainingRes = await client.query(
      `SELECT COALESCE(SUM(COALESCE(quantity, 1)), 0) - $1 as remaining
       FROM user_inventory
       WHERE user_id = $2 AND guild_id = $3 AND shop_item_id = $4`,
      [qty, userId, guildId, item.shop_item_id]
    );
    const totalRemaining = parseInt(totalRemainingRes.rows[0]?.remaining || 0);
    const shouldRemoveRole = totalRemaining <= 0;

    if (shouldRemoveRole && item.role_id) {
      const rIds = item.role_id.split(/[,\s]+/);
      const botMember = member.guild?.members?.me || await member.guild?.members?.fetchMe?.().catch(() => null);
      const botHighest = botMember?.roles?.highest;

      for (const rId of rIds) {
        const role = member.guild?.roles?.cache?.get(rId);
        if (role) {
          if (botHighest && role.comparePositionTo(botHighest) >= 0) {
            await client.query('ROLLBACK');
            throw new Error(`❌ Failed to drop item: I cannot remove the role "${role.name}" due to hierarchy permissions.`);
          }
          try {
            await member.roles.remove(role);
          } catch (err) {
            await client.query('ROLLBACK');
            sysError('Drop Role Removal Failed', err, { user: userId, guild: guildId, detail: `RoleID: ${role.id}` });
            throw new Error(`❌ Failed to drop item: Internal error removing your role.`);
          }
        }
      }
    }

    // 3. Decrement or delete across unactivated inventory rows
    let needed = qty;
    for (const r of unactRes.rows) {
      if (needed <= 0) break;
      const rQty = parseInt(r.quantity, 10) || 1;
      if (rQty <= needed) {
        await client.query('DELETE FROM user_inventory WHERE id = $1', [r.id]);
        needed -= rQty;
      } else {
        await client.query(
          'UPDATE user_inventory SET quantity = quantity - $1 WHERE id = $2',
          [needed, r.id]
        );
        needed = 0;
        break;
      }
    }

    // 5. Create Drop Record with quantity
    const dropRes = await client.query(
      `INSERT INTO dropped_items (guild_id, dropper_id, shop_item_id, status, quantity)
       VALUES ($1, $2, $3, 'available', $4)
       RETURNING id`,
      [guildId, userId, item.shop_item_id, qty]
    );

    // 6. Dependency Sweep
    await runDependencySweep(userId, guildId, member, client);

    await client.query('COMMIT');

    const itemLabel = qty > 1 ? `${qty}x ${item.name}` : item.name;
    sysLog('Item Dropped', { user: userId, guild: guildId, detail: `Item: ${itemLabel} | DropID: ${dropRes.rows[0].id} | Remaining: ${totalRemaining}` });

    return { 
      success: true, 
      item: item,
      quantity: qty,
      dropId: dropRes.rows[0].id,
      roleRemoved: shouldRemoveRole
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Claim a dropped item
 */
export async function claimItem(claimerId, guildId, dropId, member) {
  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // ========== EVENT-DRIVEN PURGE (Lazy Evaluation) ==========
    await purgeUserInventory(claimerId, guildId, member);

    // 1. Atomic Lock on Drop
    const dropRes = await client.query(
      `SELECT d.*, si.name, si.role_id 
       FROM dropped_items d
       JOIN shop_items si ON d.shop_item_id = si.id
       WHERE d.id = $1 AND d.status = 'available'
       FOR UPDATE`,
      [dropId]
    );

    if (dropRes.rows.length === 0) {
      await client.query('ROLLBACK');
      // Check if it exists but is expired
      const existsRes = await client.query('SELECT created_at FROM dropped_items WHERE id = $1', [dropId]);
      if (existsRes.rows.length > 0) {
          const created = new Date(existsRes.rows[0].created_at);
          if (Date.now() - created.getTime() > 24 * 60 * 60 * 1000) {
              throw new Error('This item drop has expired.');
          }
      }
      throw new Error('This item has already been claimed.');
    }

    const drop = dropRes.rows[0];
    const claimedQty = parseInt(drop.quantity) || 1;

    // 2. Rules Verification
    // [Self-Claiming Enabled]: Droppers can now claim their own items.
    // NOTE: We no longer block claiming if the user already owns copies — quantity stacking is allowed.
    // Locked items dropped before being locked are still claimable (legacy grace).

    // 3. Join Date Gate (anti-cheat)
    const guildConfigRes = await client.query('SELECT config FROM guild_configs WHERE guild_id = $1', [guildId]);
    const config = guildConfigRes.rows[0]?.config || {};
    const joinGateEnabled = config.anti_cheat_join_date_gate ?? false;
    
    if (joinGateEnabled && member?.joinedAt) {
      const daysInServer = (Date.now() - member.joinedAt.getTime()) / (1000 * 60 * 60 * 24);
      if (daysInServer < 7) {
        await client.query('ROLLBACK');
        throw new Error('You must be a member of the server for at least 7 days to claim dropped items.');
      }
    }

    // 4. Acquisition — UPSERT into claimer's inventory stack
    const existingClaim = await client.query(
      `SELECT id FROM user_inventory
       WHERE user_id = $1 AND guild_id = $2 AND shop_item_id = $3
         AND expires_at IS NULL
       ORDER BY is_active DESC LIMIT 1`,
      [claimerId, guildId, drop.shop_item_id]
    );

    if (existingClaim.rows.length > 0) {
      await client.query(
        'UPDATE user_inventory SET quantity = COALESCE(quantity, 1) + $1 WHERE id = $2',
        [claimedQty, existingClaim.rows[0].id]
      );
    } else {
      await client.query(
        `INSERT INTO user_inventory (user_id, guild_id, shop_item_id, role_id, is_active, source, purchase_source, quantity)
         VALUES ($1, $2, $3, $4, false, 'DROP', 'drop', $5)`,
        [claimerId, guildId, drop.shop_item_id, drop.role_id, claimedQty]
      );
    }

    // 5. Finalize Drop record
    await client.query(
      "UPDATE dropped_items SET status = 'claimed', claimer_id = $1 WHERE id = $2",
      [claimerId, dropId]
    );

    await client.query('COMMIT');

    const itemLabel = claimedQty > 1 ? `${claimedQty}x ${drop.name}` : drop.name;
    sysLog('Item Claimed', { user: claimerId, guild: guildId, detail: `Item: ${itemLabel} | From Drop: ${dropId}` });

    return { 
      success: true, 
      item: drop,
      quantity: claimedQty,
      dropped_at: drop.created_at
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Get user's active inventory items (filters out deleted/ghost items)
 */
export async function getUserInventory(userId, guildId) {
  try {
    // Use INNER JOIN to only return items that still exist in shop_items
    // This prevents "ghost" items from deleted shop entries
    const result = await query(
      `SELECT i.*, s.name, s.description, s.item_type, s.is_pack, s.role_id, s.category_id, s.price, s.is_tradable, COALESCE(s.rarity, 'common') as rarity, s.loot_box_id, s.duration_hours, s.duration_seconds, s.default_image_url, COALESCE(s.default_image_url, lb.image_url) as image_url
       FROM user_inventory i
       INNER JOIN shop_items s ON i.shop_item_id = s.id
       LEFT JOIN loot_boxes lb ON s.loot_box_id = lb.id
       WHERE i.user_id = $1 AND i.guild_id = $2
       ORDER BY i.purchased_at DESC`,
      [userId, guildId]
    );

    const consolidated = [];
    const itemMap = new Map();

    for (const row of result.rows) {
      if (!row.shop_item_id) {
        consolidated.push({
          ...row,
          quantity: Math.max(1, parseInt(row.quantity, 10) || 1)
        });
        continue;
      }
      const key = `${row.shop_item_id}`;
      const rowQty = Math.max(1, parseInt(row.quantity, 10) || 1);
      const isRowUnact = (!row.expires_at || new Date(row.expires_at) <= new Date());

      if (!itemMap.has(key)) {
        const itemObj = {
          ...row,
          total_quantity: rowQty,
          unactivated_quantity: isRowUnact ? rowQty : 0,
          quantity: rowQty
        };
        itemMap.set(key, itemObj);
        consolidated.push(itemObj);
      } else {
        const primary = itemMap.get(key);
        primary.quantity += rowQty;
        primary.total_quantity += rowQty;
        if (isRowUnact) {
          primary.unactivated_quantity += rowQty;
        }
        // For trading (which uses getUserInventory), prioritize the unactivated row if present
        const isPrimaryUnact = (!primary.expires_at || new Date(primary.expires_at) <= new Date());
        if (isRowUnact && !isPrimaryUnact) {
          primary.id = row.id;
          primary.expires_at = row.expires_at;
          primary.is_active = row.is_active;
        }
      }
    }

    // Final pass for trading: If this temporary item has unactivated copies,
    // expose the unactivated copy's ID, null expires_at, and unactivated quantity.
    for (const item of consolidated) {
      if (item.shop_item_id) {
        const isTemp = Boolean(
          item.expires_at ||
          (item.duration_seconds && item.duration_seconds > 0) ||
          (item.duration_hours && item.duration_hours > 0)
        );
        if (isTemp) {
          if (item.unactivated_quantity > 0) {
            item.quantity = item.unactivated_quantity;
            item.expires_at = null;
            item.is_active = false;
          } else {
            item.quantity = item.total_quantity;
          }
        } else {
          item.quantity = item.total_quantity;
        }
      }
    }

    return consolidated;
  } catch (error) {
    logSystemError(`Failed to get user inventory for user ${userId} in guild ${guildId}: ${sanitizeError(error)}`);
    return [];
  }
}

// D-02 FIX: Removed dead function syncInventoryRoleState (superseded by syncInventoryWithDiscord)

/**
 * SYNC: The "Source of Truth" Inventory Manager
 * - DB user_inventory is the master registry.
 * - Discord Roles are the "Active View".
 * RULE: We NO LONGER delete items if a role is missing from Discord. 
 * Instead, we use the DB to re-apply roles if is_active is true.
 */
export async function syncInventoryWithDiscord(userId, guildId, member) {
  if (!member) {
    try {
      return await getUserInventory(userId, guildId);
    } catch (_) {
      return [];
    }
  }
  try {
    // ONE-TIME CLEANUP: Purge legacy 'SYNC' items once to fix existing ghosts
    // Admin-granted items are now synthesized live at the view layer.
    await query(`DELETE FROM user_inventory WHERE source = 'SYNC' AND guild_id = $1`, [guildId]);

    // Self-heal any broken chest inventory rows with missing shop_item_id
    await query(`
      UPDATE user_inventory ui
      SET shop_item_id = si.id,
          role_id = si.role_id,
          source = 'LEVEL',
          purchase_source = 'level'
      FROM shop_items si
      WHERE ui.user_id = $1 AND ui.guild_id = $2
        AND ui.shop_item_id IS NULL
        AND (
          (ui.role_id LIKE 'CHEST_%' AND si.loot_box_id = NULLIF(SUBSTRING(ui.role_id FROM 7), '')::INTEGER)
          OR (ui.role_id LIKE 'LOOT_BOX_%' AND si.loot_box_id = NULLIF(SUBSTRING(ui.role_id FROM 10), '')::INTEGER)
        )
        AND si.guild_id = ui.guild_id
    `, [userId, guildId]).catch(() => {});

    // Proactively self-heal any missing milestone rewards for reached levels on inventory view
    try {
      const { reconcileMissingLevelRewards } = await import('../commands/settings/pass-engine.js');
      await reconcileMissingLevelRewards(guildId, userId);
    } catch (err) {
      sysError('reconcileMissingLevelRewards invocation error', err, { guildId, userId });
    }

    // Self-heal active temporary items missing timers
    await query(`
      UPDATE user_inventory ui
      SET expires_at = NOW() + (
          (COALESCE(si.duration_seconds, 0) + (COALESCE(si.duration_hours, 0) * 3600)) || ' seconds'
        )::INTERVAL
      FROM shop_items si
      WHERE ui.user_id = $1 AND ui.guild_id = $2
        AND ui.shop_item_id = si.id
        AND ui.is_active = true
        AND ui.expires_at IS NULL
        AND (COALESCE(si.duration_seconds, 0) + (COALESCE(si.duration_hours, 0) * 3600)) > 0
    `, [userId, guildId]).catch(() => {});

    // Purge ghost/orphaned user_inventory rows whose shop_item_id no longer exists
    await query(`
      DELETE FROM user_inventory
      WHERE user_id = $1 AND guild_id = $2
        AND (shop_item_id IS NULL OR shop_item_id NOT IN (SELECT id FROM shop_items WHERE guild_id = $2))
        AND (role_id NOT LIKE 'CHEST_%' AND role_id NOT LIKE 'LOOT_BOX_%' OR role_id IS NULL)
    `, [userId, guildId]).catch(() => {});

    // ========== EVENT-DRIVEN PURGE (Lazy Evaluation) ==========
    await purgeUserInventory(userId, guildId, member).catch(() => 0);

    const inventory = await query(
      `SELECT ui.*, si.name, si.role_id, si.price, si.item_type, si.is_pack, si.category_id, si.required_items, si.default_image_url, si.is_tradable, si.rarity, si.loot_box_id, si.duration_hours, si.duration_seconds
       FROM user_inventory ui
       INNER JOIN shop_items si ON ui.shop_item_id = si.id
       WHERE ui.user_id = $1 AND ui.guild_id = $2`,
      [userId, guildId]
    );

    const botMember = member.guild?.members?.me || await member.guild?.members?.fetchMe?.().catch(() => null);
    const botHighest = botMember?.roles?.highest;

    // Rule Verification: Ensure roles match the 'is_active' state in DB
    // Re-fetch member to get latest role cache from Discord (avoids race conditions)
    const freshMember = (member.guild && typeof member.guild.members?.fetch === 'function')
      ? await member.guild.members.fetch(userId).catch(() => member)
      : member;

    for (const invItem of inventory.rows) {
      if (!invItem.role_id || invItem.item_type === 'pack' || invItem.is_pack) continue;
      const firstRoleId = invItem.role_id.split(/[,\s]+/)[0];
      const role = freshMember.guild?.roles?.cache?.get(firstRoleId);
      if (!role) continue;

      const hasRole = freshMember.roles?.cache?.has
        ? freshMember.roles.cache.has(firstRoleId)
        : (Array.isArray(freshMember._roles)
            ? freshMember._roles.includes(firstRoleId)
            : (Array.isArray(freshMember.roles) ? freshMember.roles.includes(firstRoleId) : false));
      const shouldHaveRole = invItem.is_active === true;

      // Only perform role movement if bot is high enough
      if (botHighest && role.comparePositionTo(botHighest) < 0) {
        if (shouldHaveRole && !hasRole) {
          // Admin likely removed the role manually - respect it and unequip in DB
          await query(`UPDATE user_inventory SET is_active = false WHERE id = $1`, [invItem.id]);
          invItem.is_active = false;
        } else if (!shouldHaveRole && hasRole) {
          // User has role but DB says unequipped (likely admin granted)
          // NEVER auto-equip unactivated temporary items (expires_at IS NULL).
          // Starting a timer on an unactivated copy must only be triggered explicitly by user activation.
          const isTempItem = Boolean(
            invItem.expires_at ||
            (invItem.duration_seconds && parseInt(invItem.duration_seconds, 10) > 0) ||
            (invItem.duration_hours && parseInt(invItem.duration_hours, 10) > 0)
          );
          if (!isTempItem || invItem.expires_at) {
            await query(`UPDATE user_inventory SET is_active = true WHERE id = $1`, [invItem.id]);
            invItem.is_active = true;
          }
        }
      }
    }

    // Final Domino Sweep (Ensures manual role removals/admin changes respect dependencies)
    await runDependencySweep(userId, guildId, freshMember).catch(() => []);

    // Auto-heal / deduplicate any accidental duplicate active running timer rows for temporary items
    const activeRunningMap = new Map();
    const duplicateRunningRowsToDelete = [];

    for (const row of inventory.rows) {
      if (!row.shop_item_id || !row.expires_at) continue;
      const isRunning = new Date(row.expires_at) > new Date();
      if (!isRunning) continue;

      const key = `${row.shop_item_id}`;
      if (!activeRunningMap.has(key)) {
        activeRunningMap.set(key, row);
      } else {
        const primaryRow = activeRunningMap.get(key);
        primaryRow.quantity = (parseInt(primaryRow.quantity, 10) || 1) + (parseInt(row.quantity, 10) || 1);
        // Keep the latest expiration timestamp
        if (new Date(row.expires_at) > new Date(primaryRow.expires_at)) {
          primaryRow.expires_at = row.expires_at;
        }
        if (!primaryRow.is_active && row.is_active) {
          primaryRow.is_active = true;
        }
        duplicateRunningRowsToDelete.push(row.id);
      }
    }

    if (duplicateRunningRowsToDelete.length > 0) {
      for (const delId of duplicateRunningRowsToDelete) {
        await query(`DELETE FROM user_inventory WHERE id = $1`, [delId]);
      }
      for (const primaryRow of activeRunningMap.values()) {
        await query(
          `UPDATE user_inventory SET quantity = $1, expires_at = $2, is_active = $3 WHERE id = $4`,
          [primaryRow.quantity, primaryRow.expires_at, primaryRow.is_active, primaryRow.id]
        );
      }
      sysLog('Self-Healing: Deduplicated Running Timers', {
        user: userId,
        guild: guildId,
        detail: `Purged ${duplicateRunningRowsToDelete.length} duplicate running timer row(s)`
      });
    }

    // Auto-consolidate any duplicate permanent/unactivated item rows for the user in DB
    const permanentItemMap = new Map();
    const rowsToDelete = [];

    for (const row of inventory.rows) {
      if (duplicateRunningRowsToDelete.includes(row.id)) continue;
      if (row.expires_at !== null || !row.shop_item_id) {
        continue;
      }
      const key = `${row.shop_item_id}`;
      if (!permanentItemMap.has(key)) {
        permanentItemMap.set(key, row);
      } else {
        const primaryRow = permanentItemMap.get(key);
        primaryRow.quantity = (parseInt(primaryRow.quantity) || 1) + (parseInt(row.quantity) || 1);
        if (!primaryRow.is_active && row.is_active) {
          primaryRow.is_active = true;
        }
        rowsToDelete.push(row.id);
      }
    }

    if (rowsToDelete.length > 0) {
      for (const delId of rowsToDelete) {
        await query(`DELETE FROM user_inventory WHERE id = $1`, [delId]);
      }
      for (const primaryRow of permanentItemMap.values()) {
        await query(`UPDATE user_inventory SET quantity = $1, is_active = $2 WHERE id = $3`, [primaryRow.quantity, primaryRow.is_active, primaryRow.id]);
      }
    }

    // Build final consolidated array for view layer (unified single entry per shop_item_id)
    const consolidatedMap = new Map();
    const consolidatedRows = [];

    for (const row of inventory.rows) {
      if (rowsToDelete.includes(row.id) || duplicateRunningRowsToDelete.includes(row.id)) continue;

      if (!row.shop_item_id) {
        consolidatedRows.push({
          ...row,
          quantity: Math.max(1, parseInt(row.quantity, 10) || 1)
        });
        continue;
      }

      const key = `${row.shop_item_id}`;
      const rowQty = Math.max(1, parseInt(row.quantity, 10) || 1);

      if (!consolidatedMap.has(key)) {
        const itemObj = {
          ...row,
          quantity: rowQty
        };
        consolidatedMap.set(key, itemObj);
        consolidatedRows.push(itemObj);
      } else {
        const primary = consolidatedMap.get(key);
        primary.quantity += rowQty;
        if (new Date(row.updated_at || row.purchased_at || 0) > new Date(primary.updated_at || primary.purchased_at || 0)) {
          primary.updated_at = row.updated_at;
          primary.purchased_at = row.purchased_at;
        }
        // Prioritize active running timer row as primary representation
        const isRowActive = row.is_active === true;
        const isPrimaryActive = primary.is_active === true;
        const isRowRunning = Boolean(row.expires_at && new Date(row.expires_at) > new Date());
        const isPrimaryRunning = Boolean(primary.expires_at && new Date(primary.expires_at) > new Date());

        if ((isRowActive || isRowRunning) && (!isPrimaryActive && !isPrimaryRunning)) {
          primary.id = row.id;
          primary.expires_at = row.expires_at;
          primary.is_active = row.is_active;
        } else if (isRowActive && !isPrimaryActive) {
          primary.id = row.id;
          primary.expires_at = row.expires_at;
          primary.is_active = row.is_active;
        } else if (!primary.expires_at && row.expires_at) {
          primary.id = row.id;
          primary.expires_at = row.expires_at;
          primary.is_active = row.is_active;
        }
      }
    }

    return consolidatedRows;
  } catch (error) {
    sysError('Inventory Sync Error', error, { user: userId, guild: guildId });
    try {
      return await getUserInventory(userId, guildId);
    } catch (_) {
      return [];
    }
  }
}

/**
 * Unified Helper: Fetch DB inventory and synthesize live Admin-Granted items (State C)
 * Ensures consistency between Main Menu counts, Category Lists, and Item Management.
 */
export async function getSynthesizedInventory(userId, guildId, member = null) {
  // 1. Fetch DB Items (Owned/Purchased) with resilient fallback
  let dbInventory = [];
  try {
    if (member) {
      dbInventory = await syncInventoryWithDiscord(userId, guildId, member);
    }
  } catch (syncErr) {
    sysError('getSynthesizedInventory Sync Failure', syncErr, { user: userId, guild: guildId });
  }

  // Resilient fallback: ensure database items are never omitted if sync yielded empty
  if (!dbInventory || dbInventory.length === 0) {
    try {
      dbInventory = await getUserInventory(userId, guildId);
    } catch (dbErr) {
      sysError('getSynthesizedInventory DB Fallback Failure', dbErr, { user: userId, guild: guildId });
      dbInventory = [];
    }
  }

  const dbShopIds = new Set(dbInventory.map(i => i.shop_item_id));

  // 2. Fetch Shop Items to check for live Role-based items (Admin Granted)
  let adminItems = [];
  if (member) {
    try {
      const allShopItems = await getShopItems(guildId, null, 'name', false);
      for (const shopItem of allShopItems) {
        if (!shopItem.role_id) continue;
        const firstRoleId = shopItem.role_id.split(/[,\s]+/)[0];

        const hasRole = member.roles?.cache?.has
          ? member.roles.cache.has(firstRoleId)
          : (Array.isArray(member._roles)
              ? member._roles.includes(firstRoleId)
              : (Array.isArray(member.roles) ? member.roles.includes(firstRoleId) : false));

        // State C: User has the role in Discord but doesn't own it in the DB
        if (hasRole && !dbShopIds.has(shopItem.id)) {
          adminItems.push({
            ...shopItem,
            id: `admin_${shopItem.id}`, // Virtual ID for State Anchoring
            shop_item_id: shopItem.id,
            source: 'SYNC',
            is_active: true, // Always active for roles
            price: 0,
            purchased_at: new Date(),
            updated_at: new Date()
          });
        }
      }
    } catch (adminErr) {
      sysError('getSynthesizedInventory Admin Items Failure', adminErr, { user: userId, guild: guildId });
    }
  }

  // Final Merged List
  return [...dbInventory, ...adminItems];
}

// D-03 FIX: Removed dead function cleanupOrphanedInventory (never called from any module)

/**
 * Clean up "Ghost Items" - shop items whose Discord roles have been deleted from the server.
 * This function only READS the role cache to check existence, it NEVER deletes actual Discord roles.
 * 
 * @param {Guild} guild - The Discord guild object
 * @returns {Promise<{itemsRemoved: number, inventoryRemoved: number}>} Cleanup stats
 */
export async function cleanupGhostItems(guild) {
  if (!guild) return { itemsRemoved: 0, inventoryRemoved: 0 };

  try {
    // Get all shop items with roles for this guild
    const shopItemsResult = await query(
      `SELECT id, name, role_id FROM shop_items 
       WHERE guild_id = $1 AND role_id IS NOT NULL`,
      [guild.id]
    );

    const ghostItemIds = [];
    const ghostItemNames = [];

    for (const item of shopItemsResult.rows) {
      // Extract first role ID (items can have comma-separated roles)
      const firstRoleId = item.role_id.split(/[,\s]+/)[0];

      // Check if this role exists in the guild (READ ONLY - never delete roles)
      const roleExists = guild.roles.cache.has(firstRoleId);

      if (!roleExists) {
        ghostItemIds.push(item.id);
        ghostItemNames.push(item.name);
      }
    }

    if (ghostItemIds.length === 0) {
      return { itemsRemoved: 0, inventoryRemoved: 0, packsUpdated: 0 };
    }

    // 1. Remove ghost items from pack contents arrays
    const packsResult = await query(
      `SELECT id, contents FROM shop_items WHERE guild_id = $1 AND item_type = 'pack' AND contents IS NOT NULL`,
      [guild.id]
    );
    let packsUpdated = 0;
    for (const pack of packsResult.rows) {
      let contents = pack.contents;
      if (typeof contents === 'string') {
        try { contents = JSON.parse(contents); } catch (e) { contents = []; }
      }
      if (!Array.isArray(contents)) continue;
      const filtered = contents.filter(id => !ghostItemIds.includes(id));
      if (filtered.length !== contents.length) {
        await query(`UPDATE shop_items SET contents = $1 WHERE id = $2`, [JSON.stringify(filtered), pack.id]);
        packsUpdated++;
      }
    }

    // 2. Delete from user_inventory
    const inventoryResult = await query(
      `DELETE FROM user_inventory WHERE shop_item_id = ANY($1)`,
      [ghostItemIds]
    );

    // 3. Delete from shop_items
    const shopResult = await query(
      `DELETE FROM shop_items WHERE id = ANY($1)`,
      [ghostItemIds]
    );

    // Log removal in God-Mode console
    if (shopResult.rowCount > 0) {
      sysLog('Ghost Cleanup Executed', { guild: guild.id, detail: `Removed ${shopResult.rowCount} items, ${inventoryResult.rowCount} inventory entries, updated ${packsUpdated} packs. Items: ${ghostItemNames.join(', ')}` });
    }

    invalidateShopCache(guild.id);

    return {
      itemsRemoved: shopResult.rowCount,
      inventoryRemoved: inventoryResult.rowCount,
      packsUpdated
    };

  } catch (error) {
    logSystemError(`Failed to cleanup ghost items for guild ${guild.id}: ${sanitizeError(error)}`);
    return { itemsRemoved: 0, inventoryRemoved: 0 };
  }
}

/**
 * Clean up ghost items for a specific deleted role
 * Called from roleDelete event handler
 * 
 * @param {string} guildId - The guild ID
 * @param {string} roleId - The deleted role ID
 * @returns {Promise<{itemsRemoved: number, inventoryRemoved: number}>}
 */
export async function cleanupDeletedRole(guildId, roleId) {
  try {
    // Find shop items that use this role
    const shopItemsResult = await query(
      `SELECT id, name FROM shop_items 
       WHERE guild_id = $1 AND role_id LIKE $2`,
      [guildId, `%${roleId}%`]
    );

    if (shopItemsResult.rows.length === 0) {
      return { itemsRemoved: 0, inventoryRemoved: 0, packsUpdated: 0 };
    }

    const itemIds = shopItemsResult.rows.map(r => r.id);
    const itemNames = shopItemsResult.rows.map(r => r.name);

    // 1. Remove deleted items from pack contents arrays
    const packsResult = await query(
      `SELECT id, contents FROM shop_items WHERE guild_id = $1 AND item_type = 'pack' AND contents IS NOT NULL`,
      [guildId]
    );
    let packsUpdated = 0;
    for (const pack of packsResult.rows) {
      let contents = pack.contents;
      if (typeof contents === 'string') {
        try { contents = JSON.parse(contents); } catch (e) { contents = []; }
      }
      if (!Array.isArray(contents)) continue;
      const filtered = contents.filter(id => !itemIds.includes(id));
      if (filtered.length !== contents.length) {
        await query(`UPDATE shop_items SET contents = $1 WHERE id = $2`, [JSON.stringify(filtered), pack.id]);
        packsUpdated++;
      }
    }

    // 2. Deactivate in user_inventory (Soft delete to preserve logs)
    const inventoryResult = await query(
      `UPDATE user_inventory SET is_active = false WHERE shop_item_id = ANY($1)`,
      [itemIds]
    );

    // 3. Deactivate in shop_items
    const shopResult = await query(
      `UPDATE shop_items SET is_active = false, updated_at = NOW() WHERE id = ANY($1)`,
      [itemIds]
    );

    // 4. Scrub from other items' prerequisites
    for (const itemId of itemIds) {
      await scrubPrerequisiteFromGuild(guildId, itemId);
    }

    // 5. Purge from Level Rewards & Loot Boxes for deactivated items
    try {
      await query('DELETE FROM battlepass_rewards WHERE shop_item_id = ANY($1)', [itemIds]);
      await query('DELETE FROM loot_box_items WHERE shop_item_id = ANY($1)', [itemIds]);
    } catch (_) {}

    // 6. Cleanup associated shop posts
    try {
      const postRes = await query('SELECT message_id FROM shop_posts WHERE item_id = ANY($1) AND guild_id = $2', [itemIds, guildId]);
      if (postRes.rows.length > 0) {
        const msgIds = postRes.rows.map(r => r.message_id);
        await query('DELETE FROM shop_drop_claims WHERE message_id = ANY($1)', [msgIds]);
        await query('DELETE FROM shop_posts WHERE item_id = ANY($1) AND guild_id = $2', [itemIds, guildId]);
      }
    } catch (_) {}

    sysLog('Role Deletion Purge', { guild: guildId, detail: `RoleID: ${roleId} | Purged: ${shopResult.rowCount} items | Reason: Role deleted` });

    // Discord Log (Bulk)
    if (shopResult.rowCount > 0) {
      sendBulkLog(
        { id: guildId, name: 'Server', iconURL: () => null }, // Minimal guild object for logger
        'audit', 
        'red', 
        'Role Deleted Cleanup', 
        `**Role ID:** \`${roleId}\`\n` +
        `**Action:** Purged **${shopResult.rowCount}** shop items and **${inventoryResult.rowCount}** user inventory entries.\n` +
        `**Items Removed:** ${itemNames.map(n => `\`${n}\``).join(', ')}`
      );
    }

    invalidateShopCache(guildId);

    return {
      itemsRemoved: shopResult.rowCount,
      inventoryRemoved: inventoryResult.rowCount,
      packsUpdated
    };

  } catch (error) {
    logSystemError(`Failed to cleanup deleted role ${roleId}: ${sanitizeError(error)}`);
    return { itemsRemoved: 0, inventoryRemoved: 0 };
  }
}

/**
 * Activate or Deactivate an item
 * - Activate: Add Discord role, set is_active=true
 * - Deactivate: Remove Discord role, set is_active=false (item stays in inventory)
 * - Checks expiry before allowing activation
 */
export async function toggleEquipItem(userId, guildId, inventoryId, member, options = {}) {
  const pool = getPool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Get item details including source and category type
    const result = await client.query(
      `SELECT i.*, s.role_id as source_roles, s.category_id, s.name, s.item_type, s.required_items, s.duration_hours, s.duration_seconds, sc.category_type
       FROM user_inventory i
       JOIN shop_items s ON i.shop_item_id = s.id
       LEFT JOIN shop_categories sc ON s.category_id = sc.id
       WHERE i.id = $1 AND i.user_id = $2`,
      [inventoryId, userId]
    );


    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return { success: false, error: 'Item not found in inventory' };
    }

    const item = result.rows[0];

    // If caller specified equipOnly and item is already active, return cleanly as a no-op
    if (options.equipOnly && item.is_active) {
      await client.query('COMMIT');
      return { success: true, is_active: true, name: item.name, action: 'already_equipped' };
    }

    const newStatus = options.equipOnly ? true : !item.is_active; // Equip-only or Toggle
    
    // ========== NEW: Prerequisite Check for Equip ==========
    if (newStatus) {
      const prereqs = await checkPrerequisites(member, guildId, item.required_items, client);
      if (!prereqs.met) {
        await client.query('ROLLBACK');
        const errorMsg = await formatPrerequisiteError(prereqs, guildId);
        return { success: false, error: errorMsg, unmetRequirements: true };
      }
    }

    const roles = item.source_roles ? item.source_roles.split(/[,\s]+/) : [];

    // ========== CONSUMABLE TIMER LOGIC ==========
    // Check if this is a temporary item
    const durationSeconds = parseInt(item.duration_seconds, 10) || ((parseInt(item.duration_hours, 10) || 0) * 3600);
    const isTemp = Boolean(item.expires_at || (durationSeconds && durationSeconds > 0));

    if (newStatus && isTemp) {
      // Trying to ACTIVATE a temporary item
      // ANTI-STACKING CHECK: User cannot activate multiple copies of the same temporary item concurrently
      // ONLY enforce when activating an UNACTIVATED item (!item.expires_at).
      // If item.expires_at is already set and > NOW(), this is a RE-ACTIVATION of an existing running timer, not a new copy.
      if (!item.expires_at) {
        const activeRunningRes = await client.query(
          `SELECT id, expires_at FROM user_inventory
           WHERE user_id = $1 AND guild_id = $2 AND shop_item_id = $3
             AND id != $4
             AND expires_at IS NOT NULL
             AND expires_at > NOW()`,
          [userId, guildId, item.shop_item_id, inventoryId]
        );

        if (activeRunningRes.rows.length > 0) {
          await client.query('ROLLBACK');
          return {
            success: false,
            error: `You already have an active copy of **${item.name}** running.`
          };
        }
      }

      if (!item.expires_at) {
        // FIRST ACTIVATION: Start the timer now
        const expiresAt = new Date(Date.now() + durationSeconds * 1000);
        const currentQty = parseInt(item.quantity) || 1;

        if (currentQty > 1) {
          // Split active copy from the unactivated stack
          await client.query(
            `UPDATE user_inventory SET quantity = quantity - 1 WHERE id = $1`,
            [inventoryId]
          );

          const newActiveRes = await client.query(
            `INSERT INTO user_inventory (
               user_id, guild_id, shop_item_id, role_id, expires_at,
               purchase_source, is_active, source, quantity
             )
             VALUES ($1, $2, $3, $4, $5, $6, true, $7, 1)
             RETURNING id`,
            [userId, guildId, item.shop_item_id, item.role_id, expiresAt, item.purchase_source || 'shop', item.source || 'SHOP']
          );
          inventoryId = newActiveRes.rows[0].id;
        } else {
          await client.query('UPDATE user_inventory SET expires_at = $1, is_active = true WHERE id = $2', [expiresAt, inventoryId]);
        }

        sysLog('Timer Started', { user: userId, guild: guildId, detail: `Consumable: ${item.name} | Duration: ${durationSeconds}s` });
      } else {
        // RE-ACTIVATION (Timer already running)
        // Check if actually expired
        const expiresAt = new Date(item.expires_at);
        if (expiresAt < new Date()) {
          // Item has expired since last interaction - decrement quantity or purge if 1 left
          const currentQty = parseInt(item.quantity) || 1;
          if (currentQty > 1) {
            await client.query('UPDATE user_inventory SET quantity = quantity - 1, expires_at = NULL, is_active = false WHERE id = $1', [inventoryId]);
          } else {
            await client.query('DELETE FROM user_inventory WHERE id = $1', [inventoryId]);
          }
          // Clean roles just in case
          if (item.source_roles) {
             const rIds = item.source_roles.split(/[,\s]+/);
             for (const rId of rIds) {
               try { await member.roles.remove(rId, 'Item Expired'); } catch (e) {}
             }
          }
          await client.query('COMMIT');
          return { 
            success: false, 
            error: 'This temporary item has expired and has been removed.' 
          };
        }
      }
    }

    // Unstoppable Timer Rule: If newStatus is false (UNEQUIP), 
    // we remove the roles but LEAVE expires_at alone. The clock keeps ticking.

    // Check if SYNC item (admin-granted) - these can't be toggled by user
    if (item.source === 'SYNC') {
      await client.query('ROLLBACK');
      return { success: false, error: 'Admin-granted items cannot be manually activated/deactivated.' };
    }

    // === CLEAN SLATE LOGIC (ONLY FOR SWAP/SINGLE CATEGORIES) ===
    // If the category is set to 'Single' (category_type = 1), we unequip everything else first.
    if (item.category_id && item.category_type === 1 && newStatus) {
      // Get ALL active items in this category (excluding the clicked one)
      // ADMIN IMMUNITY: We explicitly exclude 'SYNC' items so Admin-granted roles stay active
      const allCategoryItems = await client.query(
        `SELECT i.id, s.role_id, i.expires_at
             FROM user_inventory i
             JOIN shop_items s ON i.shop_item_id = s.id
             WHERE i.user_id = $1 AND i.guild_id = $2 
             AND s.category_id = $3 AND i.is_active = true
             AND i.id != $4
             AND i.source != 'SYNC'`,
        [userId, guildId, item.category_id, inventoryId]
      );

      // If equipOnly (auto-equip), prevent killing an active running temporary item timer in this category slot
      if (options.equipOnly) {
        const activeTemp = allCategoryItems.rows.find(ci => ci.expires_at && new Date(ci.expires_at) > new Date());
        if (activeTemp) {
          await client.query('ROLLBACK');
          return {
            success: false,
            error: 'Active temporary item countdown in this category slot prevented auto-activation.',
            categoryCollision: true
          };
        }
      }

      // Wipe others belonging to the same category
      for (const catItem of allCategoryItems.rows) {
        await client.query('UPDATE user_inventory SET is_active = false WHERE id = $1', [catItem.id]);

        if (catItem.role_id) {
          const catRoles = catItem.role_id.split(/[,\s]+/);
          for (const rid of catRoles) {
            try { await member.roles.remove(rid, 'Automatic unequip due to category swap'); } catch (e) { }
          }
        }
      }
    }


    // === APPLY ACTION ===
    if (newStatus) {
      // Validate roles and hierarchy defense before state mutation
      if (roles.length > 0 && member?.guild) {
        const botMember = member.guild.members?.me || await member.guild.members?.fetch(member.client.user.id).catch(() => null);

        for (const rid of roles) {
          let roleObj = member.guild.roles?.cache?.get(rid);
          if (!roleObj) {
            roleObj = await member.guild.roles?.fetch(rid).catch(() => null);
          }
          if (!roleObj) {
            await client.query('ROLLBACK');
            sysWarn('Equip Role Missing', { user: userId, guild: guildId, role: rid, item: item.name });
            return {
              success: false,
              error: 'The server role associated with this item no longer exists in Discord.'
            };
          }

          if (botMember && roleObj.position >= botMember.roles.highest.position) {
            await client.query('ROLLBACK');
            sysWarn('Equip Role Hierarchy Blocked', {
              user: userId,
              guild: guildId,
              role: rid,
              rolePos: roleObj.position,
              botPos: botMember.roles.highest.position
            });
            return {
              success: false,
              error: 'Cannot assign this role: the bot role is positioned lower than this role in Server Settings → Roles.'
            };
          }

          if (hasAnyDangerousPermission(roleObj)) {
            await client.query('ROLLBACK');
            sysWarn('Dangerous Role Equip Blocked', { user: member.id, guild: member.guild?.id, role: rid, item: item.name, detail: 'Attempted to equip role with dangerous permissions' });
            return {
              success: false,
              error: 'This role contains dangerous permissions (e.g. Administrator) and cannot be equipped.'
            };
          }
        }
      }

      // User clicked ACTIVATE -> After validation & wipe, add this item's role
      for (const rid of roles) {
        try {
          await member.roles.add(rid, `Equipped item: ${item.name}`);
        } catch (addErr) {
          if (addErr.code === 50013 || addErr.code === 10011) {
            await client.query('ROLLBACK');
            sysError('Equip Role Add Failed', addErr, { user: userId, guild: guildId, role: rid });
            return {
              success: false,
              error: addErr.code === 50013
                ? 'Bot is missing permissions to assign this role. Please ensure the bot role is placed above this role in Server Settings.'
                : 'The server role associated with this item no longer exists in Discord.'
            };
          }
          sysWarn('Role Add Notice on Equip', { user: userId, guild: guildId, role: rid, error: addErr.message });
        }
      }
      await client.query('UPDATE user_inventory SET is_active = true WHERE id = $1', [inventoryId]);
    } else {
      // User clicked DEACTIVATE
      // REMOVE ROLES: Always remove roles for the specific item being deactivated
      for (const rid of roles) {
        try { await member.roles.remove(rid, `Unequipped item: ${item.name}`); } catch (e) { }
      }
      await client.query('UPDATE user_inventory SET is_active = false WHERE id = $1', [inventoryId]);
    }


    await client.query('COMMIT');

    // LOGGING
    const action = newStatus ? 'Equipped' : 'Unequipped';
    
    // God-Mode System Log (Audit)
    sysLog(`Item ${action}`, { user: userId, guild: guildId, detail: `Item: ${item.name} | InventoryID: ${inventoryId}` });
    
    sendLog(member.guild, 'inventory', 'blue', `🎒 Item ${action}`, `<@${userId}> ${action.toLowerCase()} **${item.name}**.`);

    return { success: true, is_active: newStatus, name: item.name, action: newStatus ? 'activated' : 'deactivated' };

  } catch (error) {
    await client.query('ROLLBACK');
    sysError('Toggle Equip Failed', error, { user: userId, guild: guildId, detail: `InventoryID: ${inventoryId}` });
    return { success: false, error: 'Failed to toggle item.' };
  } finally {
    client.release();
  }
}


/**
 * EVENT-DRIVEN PURGE (Lazy Evaluation)
 * Executes exactly when needed to ensure zero background overhead.
 * 
 * @param {string} userId - The user ID
 * @param {string} guildId - The guild ID 
 * @param {GuildMember|null} member - Discord member object (if provided, roles are stripped)
 */
export async function purgeUserInventory(userId, guildId, member = null) {
  try {
    // 1. Fetch expired items belonging to this user
    const expiredQuery = await query(
      `SELECT i.id, i.shop_item_id, i.role_id, COALESCE(i.quantity, 1) as quantity
       FROM user_inventory i
       WHERE i.user_id = $1 AND i.guild_id = $2
       AND i.expires_at IS NOT NULL 
       AND i.expires_at < NOW()`,
      [userId, guildId]
    );

    if (expiredQuery.rows.length === 0) return 0;

    const expiredItems = expiredQuery.rows;
    const itemIds = expiredItems.map(i => i.shop_item_id);
    const shopItems = await query(`SELECT id, name FROM shop_items WHERE id = ANY($1)`, [itemIds]);
    const nameMap = Object.fromEntries(shopItems.rows.map(s => [s.id, s.name]));

    for (const item of expiredItems) {
      const itemName = nameMap[item.shop_item_id] || 'Unknown Item';
      const currentQty = parseInt(item.quantity) || 1;

      // 2. Decrement quantity by 1 if quantity > 1, or DELETE if quantity <= 1
      if (currentQty > 1) {
        await query(
          `UPDATE user_inventory 
           SET quantity = quantity - 1, expires_at = NULL, is_active = false 
           WHERE id = $1`,
          [item.id]
        );
      } else {
        await query(`DELETE FROM user_inventory WHERE id = $1`, [item.id]);
      }

      // 3. Strip Discord Role (Only if member is provided)
      if (member && item.role_id) {
        const roles = item.role_id.split(/[,\s]+/);
        const botMember = member.guild?.members?.me || await member.guild?.members?.fetchMe?.().catch(() => null);
        const botHighest = botMember?.roles?.highest;

        for (const rid of roles) {
          try {
            const role = member.guild?.roles?.cache?.get(rid);
            if (role && botHighest && role.comparePositionTo(botHighest) < 0) {
              await member.roles.remove(rid, 'Item Expired (Lazy Purge)');
            }
          } catch (e) {
            sysError('Purge Role Removal Failed', e, { user: userId, guild: guildId, detail: `RoleID: ${rid}` });
          }
        }
      }

      // 4. Log to Audit
      sysLog('Item Expired', { user: userId, guild: guildId, detail: `Item: ${itemName} | Quantity Remaining: ${currentQty - 1} | Reason: Lazy Purge` });
      
      // Cascading unequip: deactivate any active items requiring this expired prerequisite
      await cascadeUnequipDependents(userId, guildId, item.shop_item_id, member);

      try {
        const remainingNotice = currentQty > 1 ? ` (1 copy consumed, ${currentQty - 1} remaining in inventory)` : '';
        sendLog(
          member?.guild || { id: guildId, name: 'Server' }, 
          'inventory', 
          'red', 
          '⏳ Item Expired', 
          `<@${userId}>'s consumable item **${itemName}** has expired${remainingNotice}.`
        );
      } catch (e) {
        // Silently fail if sendLog execution fails
      }
    }

    return expiredItems.length;
  } catch (error) {
    logSystemError(`Failed to purge user inventory for ${userId}: ${sanitizeError(error)}`);
    return 0;
  }
}

/**
 * Cascading Unequip Routine
 * Evaluates all active inventory items for a user and deactivates any item
 * whose temporary prerequisites have expired.
 *
 * @param {string} userId - Discord user ID
 * @param {string} guildId - Discord guild ID
 * @param {number} expiredShopItemId - Shop item ID that just expired
 * @param {import('discord.js').GuildMember|null} member - Optional Discord GuildMember for role removal
 * @param {object|null} clientDb - Optional pg client if already inside a transaction
 */
export async function cascadeUnequipDependents(userId, guildId, expiredShopItemId, member = null, clientDb = null) {
  if (!userId || !guildId || !expiredShopItemId) return;
  const pool = clientDb || getPool();

  try {
    const activeDependents = await pool.query(
      `SELECT i.id, i.role_id, s.id as shop_item_id, s.name, s.required_items
       FROM user_inventory i
       JOIN shop_items s ON i.shop_item_id = s.id
       WHERE i.user_id = $1 AND i.guild_id = $2 
         AND i.is_active = true 
         AND s.required_items IS NOT NULL`,
      [userId, guildId]
    );

    if (activeDependents.rows.length === 0) return;

    for (const dep of activeDependents.rows) {
      const reqList = Array.isArray(dep.required_items) ? dep.required_items : [];
      if (!reqList.includes(expiredShopItemId)) continue;

      // Deactivate dependent item in database
      await pool.query(
        `UPDATE user_inventory SET is_active = false WHERE id = $1`,
        [dep.id]
      );

      // Revoke associated Discord roles
      if (member && dep.role_id) {
        const botHighest = member.guild?.members?.me?.roles?.highest;
        const roleIds = dep.role_id.split(/[,\s]+/);

        for (const rid of roleIds) {
          const role = member.guild?.roles?.cache?.get(rid);
          if (role && botHighest && botHighest.comparePositionTo(role) > 0) {
            try {
              await member.roles.remove(role, `Cascading unequip: prerequisite item ${expiredShopItemId} expired`);
            } catch (err) {
              sysError('Cascading Role Strip Failed', err, { user: userId, role: rid });
            }
          }
        }
      }

      sysLog('Cascading Item Unequipped', {
        user: userId,
        guild: guildId,
        detail: `Item ${dep.name} unequipped due to expiration of prerequisite item ID ${expiredShopItemId}`
      });

      if (member?.guild) {
        try {
          sendLog(
            member.guild,
            'inventory',
            'orange',
            'Unequipped Prerequisite Dependent',
            `<@${userId}>'s item **${dep.name}** was unequipped because its prerequisite expired.`
          );
        } catch (_) {}
      }
    }
  } catch (error) {
    sysError('Cascading Unequip Failed', error, { user: userId, guild: guildId, expiredItem: expiredShopItemId });
  }
}

/**
 * Check if equipping an item will conflict with another running temporary item timer
 * in the same Single (Swap) category.
 *
 * @param {string} userId
 * @param {string} guildId
 * @param {string|number} inventoryId
 * @returns {Promise<boolean>}
 */
export async function checkSingleCategoryActiveTimerConflict(userId, guildId, inventoryId) {
  if (!inventoryId || String(inventoryId).startsWith('admin_')) return false;

  try {
    const res = await query(
      `SELECT i.is_active, s.category_id, sc.category_type
       FROM user_inventory i
       JOIN shop_items s ON i.shop_item_id = s.id
       LEFT JOIN shop_categories sc ON s.category_id = sc.id
       WHERE i.id = $1 AND i.user_id = $2`,
      [inventoryId, userId]
    );

    if (res.rows.length === 0) return false;
    const target = res.rows[0];

    // If already active, the user is unequipping -> no warning needed
    if (target.is_active) return false;

    // Only applies to Single (Swap) categories (category_type = 1)
    if (!target.category_id || target.category_type !== 1) return false;

    // Check if there is a DIFFERENT temporary item in the same category with an active running timer
    const activeTimerRes = await query(
      `SELECT i.id
       FROM user_inventory i
       JOIN shop_items s ON i.shop_item_id = s.id
       WHERE i.user_id = $1 
         AND i.guild_id = $2
         AND s.category_id = $3
         AND s.id != $4
         AND i.expires_at IS NOT NULL
         AND i.expires_at > NOW()`,
      [userId, guildId, target.category_id, target.shop_item_id]
    );

    return activeTimerRes.rows.length > 0;
  } catch (error) {
    sysError('Check Single Category Timer Conflict Error', error, { user: userId, guild: guildId, inventoryId });
    return false;
  }
}

/**
 * Self-heals all active temporary items across all users and guilds on bot startup.
 * Automatically initializes their timer based on duration if they are equipped without an expiration date.
 */
export async function healAllActiveTemporaryItemsOnStartup() {
  try {
    const res = await query(`
      UPDATE user_inventory ui
      SET expires_at = NOW() + (
          (COALESCE(si.duration_seconds, 0) + (COALESCE(si.duration_hours, 0) * 3600)) || ' seconds'
        )::INTERVAL
      FROM shop_items si
      WHERE ui.shop_item_id = si.id
        AND ui.is_active = true
        AND ui.expires_at IS NULL
        AND (COALESCE(si.duration_seconds, 0) + (COALESCE(si.duration_hours, 0) * 3600)) > 0
    `);
    if (res?.rowCount > 0) {
      sysLog('Auto-Healed Active Temporary Items On Startup', {
        healedCount: res.rowCount
      });
    }
  } catch (err) {
    sysError('Failed to auto-heal active temporary items on startup', err);
  }
}
