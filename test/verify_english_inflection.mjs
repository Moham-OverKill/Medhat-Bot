import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  toSingular,
  toPlural,
  inflectByCount,
  toDisplayLabel,
  toInlineLabel,
  validateCustomDisplayName
} from '../src/utils/inflection.js';
import {
  singularizeCurrencyName,
  pluralizeCurrencyName,
  formatCurrencyUnit,
  getCurrencyName,
  COIN_NAME
} from '../src/shared.js';
import {
  singularizeCategoryName,
  pluralizeCategoryName,
  formatBoxUnit,
  getLootBoxCategoryName
} from '../src/economy/lootbox.js';
import { getSettingsHint } from '../src/commands/settings/hints.js';
import {
  handleLootBoxRenameCatStart,
  handleLootBoxRenameCatSubmit,
  handleLootBoxRenameSubmit,
  handleAppearanceModalSubmit,
  handleShopPostModalSubmit,
  handleLootBoxesPage,
  handleEditLootBoxStart,
  setPendingPostSession,
  deletePendingPostSession,
  getTradableOptions
} from '../src/commands/shop-setup.js';
import { handleSettingsComponent } from '../src/commands/settings.js';
import { showRoleRewardsMenu } from '../src/commands/settings/role-rewards.js';
import { handleTradeSetupInteraction, ACTIVE_SETUPS } from '../src/commands/trade.js';
import { renderTradeCard } from '../src/graphics/tradeCard.js';
import { generateProfileCard } from '../src/graphics/profileCard.js';
import { renderLeaderboardCard } from '../src/graphics/leaderboardCard.js';
import { setMockPool } from '../src/storage/postgres.js';
import { configCache } from '../src/storage/config.js';
import { invalidateShopCache } from '../src/economy/shop.js';

describe('English Inflection & Custom Naming Safeguards Suite', () => {
  const guildId = '123456789012345678';
  const userId = '111222333444555666';

  beforeEach(() => {
    configCache.clear();
  });

  it('1. Core noun rules: regular, sibilant, silent-e, -y/-ies, -ss/-us stems, irregulars', () => {
    const pairs = [
      ['Coin', 'Coins'],
      ['Chest', 'Chests'],
      ['Crate', 'Crates'],
      ['Gem', 'Gems'],
      ['Relic', 'Relics'],
      ['Box', 'Boxes'],
      ['Pouch', 'Pouches'],
      ['Stash', 'Stashes'],
      ['Pass', 'Passes'],
      ['Glass', 'Glasses'],
      ['Bonus', 'Bonuses'],
      ['Atlas', 'Atlases'],
      ['Ruby', 'Rubies'],
      ['Penny', 'Pennies'],
      ['Trophy', 'Trophies'],
      ['Key', 'Keys'],
      ['Cache', 'Caches'],
      ['Case', 'Cases'],
      ['Prize', 'Prizes'],
      ['Cookie', 'Cookies'],
      ['Brownie', 'Brownies'],
      ['Leaf', 'Leaves'],
      ['Quiz', 'Quizzes'],
      ['Person', 'People']
    ];

    for (const [singular, plural] of pairs) {
      assert.equal(toPlural(singular), plural, `toPlural("${singular}")`);
      assert.equal(toSingular(plural), singular, `toSingular("${plural}")`);
      // Idempotence
      assert.equal(toPlural(plural), plural, `toPlural("${plural}") must remain plural`);
      assert.equal(toSingular(singular), singular, `toSingular("${singular}") must remain singular`);
    }
  });

  it('2. Uncountable mass nouns and uppercase gaming acronyms stay invariant', () => {
    const invariants = ['Gold', 'Silver', 'Cash', 'Money', 'XP', 'GP', 'RP', 'Mana', 'Loot', 'Robux', 'Dice', 'Zeny', 'Mora', 'Beli'];
    for (const term of invariants) {
      assert.equal(toPlural(term), term, `toPlural("${term}") must stay invariant`);
      assert.equal(toSingular(term), term, `toSingular("${term}") must stay invariant`);
      assert.equal(inflectByCount(1, term), term);
      assert.equal(inflectByCount(50, term), term);
    }
  });

  it('3. Multi-word phrases, hyphenated terms, case matching, non-ASCII & fallback safety', () => {
    assert.equal(toPlural('Mystery Box'), 'Mystery Boxes');
    assert.equal(toSingular('Mystery Boxes'), 'Mystery Box');
    assert.equal(toPlural('VIP Pass'), 'VIP Passes');
    assert.equal(toSingular('VIP Passes'), 'VIP Pass');
    assert.equal(toPlural('Bag of Gems'), 'Bags of Gems');
    assert.equal(toSingular('Bags of Gems'), 'Bag of Gems');
    assert.equal(toSingular('V-Bucks'), 'V-Buck');
    assert.equal(toPlural('V-Buck'), 'V-Bucks');

    // Case preservation
    assert.equal(toPlural('box'), 'boxes');
    assert.equal(toPlural('BOX'), 'BOXES');
    assert.equal(toSingular('RUBIES'), 'RUBY');
    assert.equal(toPlural('ruby'), 'rubies');

    // Intentional branding / spelling preserved cleanly without crash
    assert.equal(toPlural('Krate'), 'Krates');
    assert.equal(toPlural('Bloop'), 'Bloops');
    assert.equal(toSingular('Bloops'), 'Bloop');

    // Non-ASCII & symbol suffixes never gain English -s
    assert.equal(toPlural('صندوق'), 'صندوق');
    assert.equal(toSingular('صندوق'), 'صندوق');
    assert.equal(toPlural('Box 2'), 'Box 2');
    assert.equal(toSingular('Gold $'), 'Gold $');

    // Null / empty / corrupt fallbacks
    assert.equal(toPlural('', 'Coins'), 'Coins');
    assert.equal(toSingular(null, 'Boxes'), 'Boxes');
    assert.equal(toPlural(undefined, 'Coins'), 'Coins');

    // Count inflection
    assert.equal(inflectByCount(0, 'Coin'), 'Coins');
    assert.equal(inflectByCount(1, 'Coins'), 'Coin');
    assert.equal(inflectByCount(2, 'Coin'), 'Coins');
    assert.equal(inflectByCount(-1, 'Rubies'), 'Ruby');
  });

  it('4. validateCustomDisplayName blocks numbers, symbols, mentions, markdown, and oversized names', () => {
    assert.equal(validateCustomDisplayName('Mystery Crate').valid, true);
    assert.equal(validateCustomDisplayName('V-Bucks').valid, true);
    assert.equal(validateCustomDisplayName("King's Gold").valid, true);
    assert.equal(validateCustomDisplayName('صناديق').valid, true);
    assert.equal(validateCustomDisplayName('XP').valid, true);
    assert.equal(validateCustomDisplayName('Twenty Characters Ok', { maxLength: 20 }).valid, true);

    for (const bad of ['', 'A', '12345', '@@@', '$', '🪙', '🎁✨', '$$$ab', '@everyone', '<@123>', '**Gold**', 'Box\nLine', 'This Custom Category Is Definitely Too Long']) {
      assert.equal(validateCustomDisplayName(bad).valid, false, `Expected "${bad}" to be rejected`);
    }
  });

  it('5. Context-aware helpers normalize UI display casing and pluralization while keeping raw values for edit modals', async () => {
    assert.equal(toDisplayLabel('ruby'), 'Ruby');
    assert.equal(toDisplayLabel('mystery box'), 'Mystery Box');
    assert.equal(toDisplayLabel('bag of gems'), 'Bag of Gems');
    assert.equal(toDisplayLabel('v-bucks'), 'V-Bucks');
    assert.equal(toDisplayLabel('xp'), 'XP');
    assert.equal(toDisplayLabel('iGold'), 'iGold');

    configCache.set(guildId, {
      coin_name: 'ruby',
      loot_box_category_name: 'chest'
    });

    assert.equal(await getCurrencyName(guildId), 'Rubies');
    assert.equal(await getCurrencyName(guildId, { raw: true }), 'ruby');
    assert.equal(COIN_NAME.forGuild(guildId), 'Rubies');
    assert.equal(formatCurrencyUnit(1, 'ruby'), 'Ruby');
    assert.equal(formatCurrencyUnit(10, 'ruby'), 'Rubies');
    assert.equal(singularizeCurrencyName('Rubies'), 'Ruby');
    assert.equal(pluralizeCurrencyName('ruby'), 'Rubies');

    assert.equal(await getLootBoxCategoryName(guildId), 'Chests');
    assert.equal(await getLootBoxCategoryName(guildId, { raw: true }), 'chest');
    assert.equal(formatBoxUnit(1, 'Chests'), 'Chest');
    assert.equal(formatBoxUnit(2, 'chest'), 'Chests');
    assert.equal(singularizeCategoryName('chests'), 'Chest');
    assert.equal(pluralizeCategoryName('chest'), 'Chests');

    const postHint = getSettingsHint('post', 'Chest', '🎁', 'Ruby', '💎');
    assert.ok(postHint.description.includes('and chests into chat channels'), 'Collection usage must pluralize Chest -> chests');
    assert.ok(postHint.description.includes('Pick an item, pack, or chest,'), 'Article usage must singularize Chest -> chest');

    const ecoHint = getSettingsHint('economy', 'Chest', '🎁', 'Ruby', '💎');
    assert.ok(ecoHint.description.includes('Printed (New Rubies)'), 'Economy hint must pluralize Ruby -> Rubies');

    configCache.set(guildId, { coin_name: 'v-bucks', loot_box_category_name: 'mystery box' });
    assert.equal(await getCurrencyName(guildId), 'V-Bucks');
    assert.equal(await getLootBoxCategoryName(guildId), 'Mystery Boxes');
  });

  it('6. Appearance modals pre-fill singular edits ("Box") cleanly and enforce 20-char & letter validation', async () => {
    configCache.set(guildId, {
      coin_name: 'Credit',
      loot_box_category_name: 'Box',
      loot_box_category_emoji: '🎁'
    });

    setMockPool({
      query: async (sql, params = []) => {
        if (sql.includes('INSERT INTO guild_configs') && params[1]) {
          return { rows: [{ config: JSON.parse(params[1]) }] };
        }
        return { rows: [] };
      }
    });

    // Category modal must show "Box" (not mistake it for default "Boxes") and enforce maxLength 20
    let boxModal = null;
    await handleLootBoxRenameCatStart({
      guildId,
      showModal: async (m) => { boxModal = m; }
    });
    const catInput = boxModal.components[0].components[0].data;
    assert.equal(catInput.value, 'Box', 'Singular "Box" must pre-fill rather than hiding as default "Boxes"');
    assert.equal(catInput.max_length, 20);

    // Reject pure symbols on category submit with concise error embed without saving
    let catFollowUp = null;
    await handleLootBoxRenameCatSubmit({
      guildId,
      user: { id: userId },
      guild: { id: guildId, emojis: { cache: new Map(), fetch: async () => {} } },
      deferred: true,
      replied: false,
      fields: { getTextInputValue: (k) => (k === 'cat_name' ? '@@@' : '🎁') },
      followUp: async (p) => { catFollowUp = p; }
    });
    assert.equal(catFollowUp?.embeds?.length, 1, 'Category error feedback must be an embed');
    assert.equal(catFollowUp.embeds[0].data.color, 0xE74C3C);
    assert.ok(catFollowUp.embeds[0].data.title.includes('Update Failed'));
    assert.ok(catFollowUp.embeds[0].data.description.includes('Use letters'));
    assert.equal(configCache.get(guildId).loot_box_category_name, 'Box', 'Invalid submission must not overwrite saved category');

    // Coins customize modal must return error embed on pure numbers without saving
    let coinFollowUp = null;
    await handleSettingsComponent({
      guildId,
      user: { id: userId },
      member: { permissions: { has: () => true } },
      guild: { id: guildId, ownerId: userId, emojis: { cache: new Map(), fetch: async () => {} } },
      customId: 'settings_coins_customize_modal_1',
      isModalSubmit: () => true,
      isButton: () => false,
      isAnySelectMenu: () => false,
      deferred: true,
      replied: false,
      fields: { getTextInputValue: (k) => (k === 'coin_name' ? '12345' : '') },
      reply: async (p) => { coinFollowUp = p; },
      followUp: async (p) => { coinFollowUp = p; }
    });
    assert.equal(coinFollowUp?.embeds?.length, 1, 'Coins error feedback must be an embed');
    assert.equal(coinFollowUp.embeds[0].data.color, 0xE74C3C);
    assert.ok(coinFollowUp.embeds[0].data.description.includes('Use letters'));
    assert.equal(configCache.get(guildId).coin_name, 'Credit');
  });

  it('7. Trade Coin modal labels and tradeCard buffer stay safe under legacy 32-char DB names', async () => {
    const legacyLongCoin = 'SuperExtremelyLongCurrencyName32'.slice(0, 32);
    configCache.set(guildId, { coin_name: legacyLongCoin });
    setMockPool({
      query: async (sql) => {
        if (sql.includes('user_balances')) return { rows: [{ balance: 100 }], rowCount: 1 };
        return { rows: [{ config: { coin_name: legacyLongCoin } }], rowCount: 1 };
      }
    });

    const setupKey = `${guildId}_${userId}`;
    ACTIVE_SETUPS.set(setupKey, {
      guildId,
      senderId: userId,
      targetId: '222333444555666777',
      senderCoins: 0,
      targetCoins: 0,
      senderItems: [],
      targetItems: []
    });

    let giveModal = null;
    await handleTradeSetupInteraction({
      guildId,
      user: { id: userId },
      customId: 'trade_setup_give_coins',
      isButton: () => true,
      isAnySelectMenu: () => false,
      showModal: async (m) => { giveModal = m; }
    });
    assert.ok(giveModal.components[0].components[0].data.label.length <= 45);

    let reqModal = null;
    await handleTradeSetupInteraction({
      guildId,
      user: { id: userId },
      customId: 'trade_setup_request_coins',
      isButton: () => true,
      isAnySelectMenu: () => false,
      showModal: async (m) => { reqModal = m; }
    });
    assert.ok(reqModal.components[0].components[0].data.label.length <= 45);

    ACTIVE_SETUPS.delete(setupKey);

    const buf = await renderTradeCard({
      guildId,
      sender: { name: 'Alice', coins: 1, items: [] },
      target: { name: 'Bob', coins: 25, items: [] },
      coinName: 'Pennies'
    });
    assert.ok(Buffer.isBuffer(buf) && buf.length > 1000);
  });

  it('8. Coins and Chests Appearance refresh parent embeds live, auto-capitalize saved names, and unify all 6 Appearance feedbacks', async () => {
    invalidateShopCache(guildId);
    configCache.set(guildId, { coin_name: 'Butterflies', coin_emoji: '🪙' });

    const mockItem = { id: 77, guild_id: guildId, name: 'VIP Blade', color: null, role_id: null, category_id: null };
    const mockBox = { id: 42, guild_id: guildId, name: 'Starter Box', image_url: null, opened_image_url: null, items_enabled: true, coins_enabled: true, chance_common: 50, chance_uncommon: 25, chance_rare: 15, chance_epic: 7, chance_legendary: 3, min_prizes: 1, max_prizes: 2, min_coins: 100, max_coins: 500, chance_coins: 50 };

    setMockPool({
      query: async (sql, params = []) => {
        if (sql.includes('INSERT INTO guild_configs') && params[1]) {
          return { rows: [{ config: JSON.parse(params[1]) }], rowCount: 1 };
        }
        if (sql.includes('FROM loot_boxes')) return { rows: [mockBox], rowCount: 1 };
        if (sql.includes('FROM shop_items')) return { rows: [mockItem], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
    });

    // A. Coins Appearance: Butterflies -> "box" refreshes parent Coins embed immediately & shows clean green embed
    let parentEdit = null;
    let coinFollowUp = null;
    await handleSettingsComponent({
      guildId,
      user: { id: userId },
      member: { permissions: { has: () => true } },
      guild: { id: guildId, ownerId: userId, emojis: { cache: new Map(), fetch: async () => {} } },
      customId: 'settings_coins_customize_modal_1',
      isModalSubmit: () => true,
      isFromMessage: () => true,
      isButton: () => false,
      isAnySelectMenu: () => false,
      message: { id: 'msg-coins' },
      deferred: false,
      replied: false,
      fields: { getTextInputValue: (k) => (k === 'coin_name' ? 'box' : '') },
      deferUpdate: async () => {},
      editReply: async (p) => { parentEdit = p; },
      followUp: async (p) => { coinFollowUp = p; },
      reply: async (p) => { coinFollowUp = p; }
    });

    assert.equal(configCache.get(guildId).coin_name, 'Box', 'Saved coin_name must auto-capitalize to "Box"');
    assert.equal(parentEdit?.embeds?.[0]?.data?.title, 'Boxes', 'Parent Coins embed title must update live from Butterflies to Boxes');
    const giveBtn = parentEdit?.components?.flatMap(r => r.components).find(b => b.data.custom_id === 'rewards_give_btn');
    assert.equal(giveBtn?.data?.label, 'Give Boxes', 'Give button must update live from Give Butterflies to Give Boxes');
    assert.equal(coinFollowUp?.content, undefined, 'Coins feedback must not use plain text');
    assert.equal(coinFollowUp?.embeds?.[0]?.data?.color, 0x2ECC71);
    assert.equal(coinFollowUp?.embeds?.[0]?.data?.title, '✅ Appearance Updated');
    assert.ok(coinFollowUp?.embeds?.[0]?.data?.description.includes('**Boxes**'));
    assert.ok(!coinFollowUp?.embeds?.[0]?.data?.description.includes('box Name'));

    // Re-submitting unchanged Coins Appearance returns No Changes embed
    let coinNoChange = null;
    await handleSettingsComponent({
      guildId,
      user: { id: userId },
      member: { permissions: { has: () => true } },
      guild: { id: guildId, ownerId: userId, emojis: { cache: new Map(), fetch: async () => {} } },
      customId: 'settings_coins_customize_modal_2',
      isModalSubmit: () => true,
      isFromMessage: () => true,
      isButton: () => false,
      isAnySelectMenu: () => false,
      message: { id: 'msg-coins' },
      deferred: false,
      replied: false,
      fields: { getTextInputValue: (k) => (k === 'coin_name' ? 'Box' : '') },
      deferUpdate: async () => {},
      editReply: async () => {},
      followUp: async (p) => { coinNoChange = p; },
      reply: async (p) => { coinNoChange = p; }
    });
    assert.equal(coinNoChange?.embeds?.[0]?.data?.title, 'ℹ️ No Changes');
    assert.equal(coinNoChange?.embeds?.[0]?.data?.color, 0xF39C12);

    // B. Chests Category Appearance: "chest" refreshes page live to "Chests", stores "Chest", and sends embed
    let catPageEdit = null;
    let catSuccess = null;
    await handleLootBoxRenameCatSubmit({
      guildId,
      user: { id: userId },
      guild: { id: guildId, emojis: { cache: new Map(), fetch: async () => new Map() } },
      deferred: false,
      replied: false,
      fields: { getTextInputValue: (k) => (k === 'cat_name' ? 'chest' : '📦') },
      deferUpdate: async () => {},
      editReply: async (p) => { catPageEdit = p; },
      followUp: async (p) => { catSuccess = p; }
    });
    assert.equal(configCache.get(guildId).loot_box_category_name, 'Chest');
    assert.equal(catPageEdit?.embeds?.[0]?.data?.title, 'Chests');
    assert.equal(catSuccess?.embeds?.[0]?.data?.title, '✅ Appearance Updated');
    assert.ok(catSuccess?.embeds?.[0]?.data?.description.includes('**Chests**'));

    // C. Bot General Appearance: Nickname > 32 chars and No-Change both return embeds
    let botErr = null;
    await handleSettingsComponent({
      guildId,
      user: { id: userId },
      member: { permissions: { has: () => true } },
      guild: { id: guildId, ownerId: userId, name: 'Test Guild', members: { me: { nickname: null } }, roles: { cache: new Map() } },
      client: { user: { id: '999' } },
      customId: 'settings_customize_modal_admin_hub_1',
      isModalSubmit: () => true,
      isButton: () => false,
      isAnySelectMenu: () => false,
      deferred: false,
      replied: false,
      fields: {
        getTextInputValue: (k) => (k === 'bot_name' ? 'X'.repeat(40) : ''),
        getUploadedFiles: () => null
      },
      deferReply: async () => {},
      reply: async (p) => { botErr = p; },
      editReply: async (p) => { botErr = p; },
      followUp: async (p) => { botErr = p; }
    });
    assert.equal(botErr?.embeds?.[0]?.data?.color, 0xE74C3C);
    assert.ok(botErr?.embeds?.[0]?.data?.description.includes('Max 32 characters'));

    // D. Individual Box Appearance: no-change and empty-name error return embeds
    let boxNoChange = null;
    await handleLootBoxRenameSubmit({
      guildId,
      user: { id: userId },
      guild: { id: guildId },
      deferred: true,
      replied: false,
      fields: {
        getTextInputValue: (k) => (k === 'name' ? 'Starter Box' : ''),
        getUploadedFiles: () => null
      },
      editReply: async () => {},
      followUp: async (p) => { boxNoChange = p; }
    }, 42);
    assert.equal(boxNoChange?.embeds?.[0]?.data?.title, 'ℹ️ No Changes');

    let boxErr = null;
    await handleLootBoxRenameSubmit({
      guildId,
      user: { id: userId },
      guild: { id: guildId },
      deferred: true,
      replied: false,
      fields: {
        getTextInputValue: () => '',
        getUploadedFiles: () => null
      },
      followUp: async (p) => { boxErr = p; }
    }, 42);
    assert.equal(boxErr?.embeds?.[0]?.data?.title, '❌ Invalid Name');

    // E. Shop Item Appearance: no-change and invalid-color return embeds
    let itemNoChange = null;
    await handleAppearanceModalSubmit({
      customId: 'shop_item_modal_appearance_77_1',
      guildId,
      user: { id: userId },
      guild: { id: guildId },
      deferred: true,
      replied: false,
      fields: {
        getTextInputValue: (k) => (k === 'item_name' ? 'VIP Blade' : ''),
        getUploadedFiles: () => null
      },
      followUp: async (p) => { itemNoChange = p; }
    });
    assert.equal(itemNoChange?.embeds?.[0]?.data?.title, 'ℹ️ No Changes');

    let itemColorErr = null;
    await handleAppearanceModalSubmit({
      customId: 'shop_item_modal_appearance_77_2',
      guildId,
      user: { id: userId },
      guild: { id: guildId },
      deferred: true,
      replied: false,
      fields: {
        getTextInputValue: (k) => (k === 'item_name' ? 'VIP Blade' : 'not-hex'),
        getUploadedFiles: () => null
      },
      followUp: async (p) => { itemColorErr = p; }
    });
    assert.equal(itemColorErr?.embeds?.[0]?.data?.title, '❌ Invalid Color');

    // F. Shop Post Appearance: expired session and update return embeds
    let postExpired = null;
    await handleShopPostModalSubmit({
      customId: 'shop_post_appearance_modal:missing-sess',
      guildId,
      user: { id: userId },
      deferred: true,
      replied: false,
      followUp: async (p) => { postExpired = p; }
    });
    assert.equal(postExpired?.embeds?.[0]?.data?.title, '⚠️ Session Expired');

    await setPendingPostSession('test-app-sess', { guildId, itemId: 77, description: null, imageUrl: null, overridePrice: 0, stock: null, claimLimit: null, restockIntervalSeconds: null });
    let postUpdated = null;
    await handleShopPostModalSubmit({
      customId: 'shop_post_appearance_modal:test-app-sess',
      guildId,
      user: { id: userId },
      guild: { id: guildId, emojis: { cache: new Map() }, roles: { cache: new Map() } },
      deferred: true,
      replied: false,
      fields: {
        getTextInputValue: (k) => (k === 'description' ? 'Updated shiny desc' : ''),
        getUploadedFiles: () => null
      },
      editReply: async () => {},
      followUp: async (p) => { postUpdated = p; }
    });
    assert.equal(postUpdated?.embeds?.[0]?.data?.title, '✅ Appearance Updated');
    assert.ok(postUpdated?.embeds?.[0]?.data?.description.includes('**Description:** Updated'));
    await deletePendingPostSession('test-app-sess');
  });

  it('9. Inline acronym preservation and previously missed capitalization / canvas / dynamic currency sites', async () => {
    assert.equal(toInlineLabel('Coins'), 'coins');
    assert.equal(toInlineLabel('Boxes'), 'boxes');
    assert.equal(toInlineLabel('XP'), 'XP');
    assert.equal(toInlineLabel('V-Bucks'), 'V-Bucks');
    assert.equal(toInlineLabel('iGold'), 'iGold');

    assert.ok(getTradableOptions('chest')[0].description.endsWith('in chests'));
    assert.ok(getTradableOptions('XP')[0].description.endsWith('in XP'));

    configCache.set(guildId, { coin_name: 'box' });
    let rolesPayload = null;
    await showRoleRewardsMenu({
      guildId,
      isButton: () => false,
      isAnySelectMenu: () => false,
      deferred: false,
      replied: false,
      update: async (p) => { rolesPayload = p; },
      editReply: async (p) => { rolesPayload = p; },
      reply: async (p) => { rolesPayload = p; }
    });
    assert.ok(rolesPayload?.embeds?.[0]?.data?.description.includes('Top boxes holders'));

    const profileBuf = await generateProfileCard({
      guildId,
      coinName: 'box',
      userId,
      displayName: 'Tester',
      username: 'tester',
      balance: 250
    });
    assert.ok(Buffer.isBuffer(profileBuf) && profileBuf.length > 1000);

    const lbBuf = await renderLeaderboardCard({
      category: 'coins',
      data: [{ user_id: userId, username: 'tester', balance: 1 }],
      currencyName: 'box'
    });
    assert.ok(Buffer.isBuffer(lbBuf) && lbBuf.length > 1000);

    // Coins Appearance Partial Update (valid name + unknown emoji) refreshes parent menu & returns Partial embed
    let partialParent = null;
    let partialFollowUp = null;
    setMockPool({
      query: async (sql, params = []) => {
        if (sql.includes('INSERT INTO guild_configs') && params[1]) {
          return { rows: [{ config: JSON.parse(params[1]) }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
    });
    await handleSettingsComponent({
      guildId,
      user: { id: userId },
      member: { permissions: { has: () => true } },
      guild: { id: guildId, ownerId: userId, emojis: { cache: { get: () => null, find: () => null }, fetch: async () => new Map() } },
      customId: 'settings_coins_customize_modal_partial',
      isModalSubmit: () => true,
      isFromMessage: () => true,
      isButton: () => false,
      isAnySelectMenu: () => false,
      message: { id: 'msg-coins-2' },
      deferred: false,
      replied: false,
      fields: { getTextInputValue: (k) => (k === 'coin_name' ? 'ruby' : ':nonexistent_emoji:') },
      deferUpdate: async () => {},
      editReply: async (p) => { partialParent = p; },
      followUp: async (p) => { partialFollowUp = p; },
      reply: async (p) => { partialFollowUp = p; }
    });
    assert.equal(partialParent?.embeds?.[0]?.data?.title, 'Rubies');
    assert.equal(partialFollowUp?.embeds?.[0]?.data?.title, '⚠️ Partially Updated');
    assert.equal(partialFollowUp?.embeds?.[0]?.data?.color, 0xF39C12);
    assert.ok(partialFollowUp?.embeds?.[0]?.data?.description.includes('**Rubies**'));

    // Empty Chests page & Edit Box title preserve capitalization cleanly
    configCache.set(guildId, { loot_box_category_name: 'chest' });
    setMockPool({
      query: async () => ({ rows: [], rowCount: 0 })
    });
    let emptyBoxesPayload = null;
    await handleLootBoxesPage({
      guildId,
      guild: { id: guildId, emojis: { cache: new Map() } },
      deferred: true,
      replied: false,
      editReply: async (p) => { emptyBoxesPayload = p; }
    });
    assert.equal(emptyBoxesPayload?.embeds?.[0]?.data?.title, 'Chests');
    const emptyOpt = emptyBoxesPayload?.components?.[0]?.components?.[0]?.options?.[0]?.data;
    assert.equal(emptyOpt?.label, 'No Chests Found');

    setMockPool({
      query: async (sql) => {
        if (sql.includes('FROM loot_boxes')) return { rows: [{ id: 1, name: 'Oak Chest' }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
    });
    let editBrowserPayload = null;
    await handleEditLootBoxStart({
      guildId,
      guild: { id: guildId, emojis: { cache: new Map() } },
      deferred: true,
      replied: false,
      editReply: async (p) => { editBrowserPayload = p; }
    });
    assert.equal(editBrowserPayload?.embeds?.[0]?.data?.title, 'Select Chests to Edit');

    // Box rename & Item Appearance success feedback embeds + live parent updates
    const updatedBox = { id: 42, guild_id: guildId, name: 'Mythic Box', image_url: null, opened_image_url: null, items_enabled: true, coins_enabled: true, chance_common: 50, chance_uncommon: 25, chance_rare: 15, chance_epic: 7, chance_legendary: 3, min_prizes: 1, max_prizes: 2, min_coins: 100, max_coins: 500, chance_coins: 50 };
    let boxCalls = 0;
    const boxQuery = async (sql) => {
      if (sql.includes('UPDATE loot_boxes')) return { rows: [updatedBox], rowCount: 1 };
      if (sql.includes('FROM loot_boxes')) {
        boxCalls++;
        return { rows: [boxCalls === 1 ? { ...updatedBox, name: 'Starter Box' } : updatedBox], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    };
    setMockPool({
      query: boxQuery,
      connect: async () => ({ query: boxQuery, release: () => {} })
    });
    let boxParentEdit = null;
    let boxSuccessFollowUp = null;
    await handleLootBoxRenameSubmit({
      guildId,
      user: { id: userId },
      guild: { id: guildId },
      deferred: true,
      replied: false,
      fields: { getTextInputValue: (k) => (k === 'name' ? 'Mythic Box' : ''), getUploadedFiles: () => null },
      editReply: async (p) => { boxParentEdit = p; },
      followUp: async (p) => { boxSuccessFollowUp = p; }
    }, 42);
    assert.equal(boxParentEdit?.embeds?.[0]?.data?.title, 'Mythic Box');
    assert.equal(boxSuccessFollowUp?.embeds?.[0]?.data?.title, '✅ Appearance Updated');
    assert.ok(boxSuccessFollowUp?.embeds?.[0]?.data?.description.includes('**Mythic Box**'));

    invalidateShopCache(guildId);
    let itemFetchCount = 0;
    const itemBefore = { id: 77, guild_id: guildId, name: 'VIP Blade', color: null, role_id: null, category_id: null };
    const itemAfter = { ...itemBefore, name: 'Solar Blade', color: '#FF5733' };
    setMockPool({
      query: async (sql) => {
        if (sql.includes('UPDATE shop_items')) return { rows: [itemAfter], rowCount: 1 };
        if (sql.includes('FROM shop_items')) {
          itemFetchCount++;
          return { rows: [itemFetchCount <= 1 ? itemBefore : itemAfter], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
    });
    let itemParentEdit = null;
    let itemSuccessFollowUp = null;
    await handleAppearanceModalSubmit({
      customId: 'shop_item_modal_appearance_77_3',
      guildId,
      user: { id: userId },
      guild: { id: guildId, roles: { cache: new Map() } },
      deferred: true,
      replied: false,
      fields: {
        getTextInputValue: (k) => (k === 'item_name' ? 'Solar Blade' : '#FF5733'),
        getUploadedFiles: () => null
      },
      editReply: async (p) => { itemParentEdit = p; },
      followUp: async (p) => { itemSuccessFollowUp = p; }
    });
    assert.equal(itemParentEdit?.embeds?.[0]?.data?.title, 'Details — Solar Blade');
    assert.equal(itemSuccessFollowUp?.embeds?.[0]?.data?.title, '✅ Appearance Updated');
    assert.ok(itemSuccessFollowUp?.embeds?.[0]?.data?.description.includes('Solar Blade'));
    assert.ok(itemSuccessFollowUp?.embeds?.[0]?.data?.description.includes('#FF5733'));

    // Bot General Appearance: success + no-change return concise embeds
    let botOk = null;
    let meCalls = 0;
    await handleSettingsComponent({
      guildId,
      user: { id: userId },
      member: { permissions: { has: () => true } },
      guild: {
        id: guildId, ownerId: userId, name: 'Test Guild', roles: { cache: new Map() },
        members: { me: { nickname: null, edit: async () => {}, }, editMe: async () => { meCalls++; } }
      },
      client: { user: { id: '999' } },
      customId: 'settings_customize_modal_admin_hub_ok',
      isModalSubmit: () => true,
      isButton: () => false,
      isAnySelectMenu: () => false,
      deferred: false,
      replied: false,
      fields: { getTextInputValue: (k) => (k === 'bot_name' ? 'SuperBot' : ''), getUploadedFiles: () => null },
      deferReply: async () => {},
      reply: async (p) => { botOk = p; },
      editReply: async (p) => { botOk = p; },
      followUp: async (p) => { botOk = p; }
    });
    assert.equal(meCalls, 1);
    assert.equal(botOk?.embeds?.[0]?.data?.title, '✅ Appearance Updated');
    assert.ok(botOk?.embeds?.[0]?.data?.description.includes('**SuperBot**'));

    // Hints & Shop dropdown preserve acronyms (XP) and pluralize inline words cleanly
    const { getSettingsHint } = await import('../src/commands/settings/hints.js');
    const chestsHint = getSettingsHint('chests', 'Chest', '🎁', 'XP', '⭐');
    assert.equal(chestsHint.title, 'HINT: Chests');
    assert.ok(chestsHint.description.includes('Create chests that give random rewards and XP when opened.'));
    const coinsHint = getSettingsHint('coins', 'Boxes', '🎁', 'Box', '🪙');
    assert.equal(coinsHint.title, 'HINT: Boxes');
    assert.ok(coinsHint.description.includes('free boxes'));

    const { handleShopCategorySelect } = await import('../src/commands/bank.js');
    invalidateShopCache(guildId);
    configCache.set(guildId, { coin_name: 'XP' });
    setMockPool({
      query: async (sql) => {
        if (sql.includes('FROM shop_items')) {
          return {
            rows: [
              { id: 99, guild_id: guildId, name: 'Test Shield', price: 500, rarity: 'common', role_id: null, category_id: 10 },
              { id: 100, guild_id: guildId, name: 'Starter Token', price: 1, rarity: 'common', role_id: null, category_id: 10 }
            ],
            rowCount: 2
          };
        }
        return { rows: [], rowCount: 0 };
      }
    });
    let shopCatPayload = null;
    await handleShopCategorySelect({
      guildId,
      guild: { id: guildId, roles: { cache: new Map() } },
      values: ['10'],
      deferred: true,
      replied: false,
      editReply: async (p) => { shopCatPayload = p; }
    });
    const shopOpts = shopCatPayload?.components?.[0]?.components?.[0]?.options?.map(o => o.data.description);
    assert.deepEqual(shopOpts, ['1 XP', '500 XP']);
  });
});
