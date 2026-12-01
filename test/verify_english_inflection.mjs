import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  toSingular,
  toPlural,
  inflectByCount,
  toDisplayLabel,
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
  handleLootBoxRenameCatSubmit
} from '../src/commands/shop-setup.js';
import { handleSettingsComponent } from '../src/commands/settings.js';
import { handleTradeSetupInteraction, ACTIVE_SETUPS } from '../src/commands/trade.js';
import { renderTradeCard } from '../src/graphics/tradeCard.js';
import { setMockPool } from '../src/storage/postgres.js';
import { configCache } from '../src/storage/config.js';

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

    // Reject pure symbols on category submit without saving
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
    assert.ok(catFollowUp?.content?.includes('Invalid Category Name'));
    assert.equal(configCache.get(guildId).loot_box_category_name, 'Box', 'Invalid submission must not overwrite saved category');

    // Coins customize modal must fail status on pure numbers without saving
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
    assert.ok(coinFollowUp?.content?.includes('Failed ❌'));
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
});
