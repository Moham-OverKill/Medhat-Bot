import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setMockPool } from '../src/storage/postgres.js';
import { configCache } from '../src/storage/config.js';
import { openCreatePackModal } from '../src/commands/shop-setup.js';
import { handleAdminGiveSelect } from '../src/commands/admin-users.js';
import { scrubPrerequisiteFromGuild } from '../src/economy/shop.js';
import {
  NOTIFICATION_KEYS,
  getUserNotificationSettings,
  toggleUserNotificationSetting
} from '../src/storage/notifications.js';
import { getTopActiveUsers } from '../src/activity/tracker.js';
import { awardMvp } from '../src/mvp/award.js';

describe('Production 7-Day Log Bugfixes Regression Suite', () => {
  const guildId = '999000111222333444';
  const adminId = '111000222333444555';
  const targetUserId = '222000333444555666';

  afterEach(() => {
    configCache.delete(guildId);
  });

  it('1. openCreatePackModal avoids TextInput.setLabel inside LabelBuilder (prevents Discord 50035)', async () => {
    setMockPool({ query: async () => ({ rows: [], rowCount: 0 }) });
    let modalShown = null;
    await openCreatePackModal({
      guildId,
      showModal: async (m) => { modalShown = m; return m; },
      webhook: { editMessage: async () => {} }
    });

    assert.ok(modalShown, 'openCreatePackModal must call showModal');
    const json = modalShown.toJSON();
    assert.equal(json.components.length, 1);
    assert.equal(json.components[0].label, 'Pack Name');
    assert.equal(json.components[0].component.custom_id, 'item_name');
    assert.equal(json.components[0].component.label, undefined, 'Inner TextInput must not set label inside a LabelBuilder');
  });

  it('2. handleAdminGiveSelect resolves interaction.guildId cleanly for chest fallback naming', async () => {
    configCache.set(guildId, { loot_box_category_name: 'Crates' });

    setMockPool({
      query: async (sql) => {
        if (sql.includes('FROM loot_boxes')) return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 0 };
      }
    });

    let modalShown = null;
    await handleAdminGiveSelect({
      guildId,
      user: { id: adminId },
      customId: `admin_user_givesel_${targetUserId}`,
      values: ['give_chest_42'],
      showModal: async (m) => { modalShown = m; return m; }
    });

    assert.ok(modalShown, 'handleAdminGiveSelect must open modal even when loot box row is missing');
    assert.equal(modalShown.data.title, 'Give Crate');
    assert.ok(modalShown.data.custom_id.startsWith(`admin_user_givemod_${targetUserId}_chest_42_`));

    setMockPool({
      query: async (sql) => {
        if (sql.includes('FROM loot_boxes')) return { rows: [{ name: 'Mythic Crate' }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
    });

    let namedModal = null;
    await handleAdminGiveSelect({
      guildId,
      user: { id: adminId },
      customId: `admin_user_givesel_${targetUserId}`,
      values: ['give_chest_42'],
      showModal: async (m) => { namedModal = m; return m; }
    });

    assert.ok(namedModal);
    assert.equal(namedModal.data.title, 'Give Mythic Crate');
  });

  it('3. scrubPrerequisiteFromGuild uses consistent $1::int casts and rejects non-integer IDs', async () => {
    const queries = [];
    setMockPool({
      query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 2 };
      }
    });

    const invalidResult = await scrubPrerequisiteFromGuild(guildId, 'not-an-id');
    assert.equal(invalidResult, 0);
    assert.equal(queries.length, 0, 'Non-numeric itemId must return 0 without querying database');

    const affected = await scrubPrerequisiteFromGuild(guildId, '602');
    assert.equal(affected, 2);
    assert.equal(queries.length, 1);

    const { sql, params } = queries[0];
    assert.deepEqual(params, [602, guildId]);
    assert.ok(sql.includes('to_jsonb($1::int)'), 'Must compare JSONB elements using to_jsonb($1::int)');
    assert.ok(sql.includes('to_jsonb(($1::int)::text)'), 'Must also scrub legacy stringified numeric IDs safely');
    assert.ok(sql.includes('jsonb_build_array($1::int)'), 'Must match prerequisite array via jsonb_build_array($1::int)');
    assert.ok(sql.includes("jsonb_typeof(required_items) = 'array'"), 'Must guard jsonb_array_elements to array rows');
    assert.ok(!sql.includes('(elem::text)::int'), 'Must not cast non-numeric string rules to int');
    assert.ok(!sql.includes('$1::text::jsonb'), 'Must not cause integer <> text parameter inference conflict');
  });

  it('4. Notification settings load saved preferences and refresh weekly summary only on toggle', async () => {
    const seenQueries = [];
    setMockPool({
      query: async (sql, params) => {
        seenQueries.push({ sql, params });
        if (sql.includes('FROM user_notification_settings') && sql.includes('WHERE guild_id = $1 AND user_id = $2')) {
          return {
            rows: [{
              notif_level_up: true,
              notif_daily_claim: false,
              notif_trades: true,
              notif_mvp_win: false,
              notif_quests_refresh: true,
              notif_weekly_summary: true
            }],
            rowCount: 1
          };
        }
        if (sql.includes('INSERT INTO user_notification_settings')) {
          return {
            rows: [{
              notif_level_up: false,
              notif_daily_claim: false,
              notif_trades: false,
              notif_mvp_win: false,
              notif_quests_refresh: false,
              notif_weekly_summary: true
            }],
            rowCount: 1
          };
        }
        if (sql.includes('notif_weekly_summary = TRUE LIMIT 1')) {
          return { rows: [{ '?column?': 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
    });

    const loaded = await getUserNotificationSettings(guildId, targetUserId);
    assert.equal(loaded.notif_level_up, true);
    assert.equal(loaded.notif_trades, true);
    assert.equal(loaded.notif_quests_refresh, true);
    assert.equal(loaded.notif_weekly_summary, true);
    assert.equal(seenQueries.length, 1, 'getUserNotificationSettings should not trigger weekly summary refresh');

    const toggled = await toggleUserNotificationSetting(guildId, targetUserId, NOTIFICATION_KEYS.WEEKLY_SUMMARY);
    assert.equal(toggled.notif_weekly_summary, true);
    await new Promise(r => setTimeout(r, 20));
    assert.ok(
      seenQueries.some(q => q.sql.includes('notif_weekly_summary = TRUE LIMIT 1')),
      'toggleUserNotificationSetting must refresh weekly summary guild status when toggling weekly summary'
    );
  });

  it('5. awardMvp passes guild object and getTopActiveUsers guards invalid guildObj safely', async () => {
    const rows = [
      { user_id: 'bot_1', username: 'SomeBot', message_count: 100, voice_minutes: 0, score: 100, last_active: new Date() },
      { user_id: 'left_2', username: 'GoneUser', message_count: 80, voice_minutes: 0, score: 80, last_active: new Date() },
      { user_id: targetUserId, username: 'ActiveHuman', message_count: 50, voice_minutes: 10, score: 60, last_active: new Date() }
    ];

    setMockPool({
      query: async (sql, params = []) => {
        if (sql.includes('FROM user_activity')) return { rows, rowCount: rows.length };
        if (sql.includes('INSERT INTO guild_configs') && params[1]) return { rows: [{ config: JSON.parse(params[1]) }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }
    });

    // Guard check: passing a string as 3rd argument must not throw Cannot read properties of undefined (reading 'cache')
    const safeWithString = await getTopActiveUsers(guildId, 2, 'Not A Guild Object');
    assert.equal(safeWithString.length, 2);

    const memberMap = new Map([
      ['bot_1', { id: 'bot_1', user: { bot: true, tag: 'SomeBot#0001' }, roles: { cache: new Map() } }],
      [targetUserId, { id: targetUserId, user: { bot: false, tag: 'ActiveHuman#0001' }, roles: { cache: new Map() } }]
    ]);
    const mockGuild = {
      id: guildId,
      name: 'Test Server',
      members: {
        cache: memberMap,
        fetch: async (opts) => (opts?.user ? memberMap : new Map())
      },
      roles: {
        cache: new Map([['role_mvp_1', { id: 'role_mvp_1', name: 'MVP', editable: true, permissions: { has: () => false }, members: new Map() }]]),
        fetch: async () => ({
          id: 'role_mvp_1',
          name: 'MVP',
          editable: true,
          permissions: { has: () => false },
          members: new Map()
        })
      }
    };

    configCache.set(guildId, { mvpRoleId: 'role_mvp_1', winnersCount: 1 });
    const mockClient = {
      guilds: {
        cache: new Map([[guildId, mockGuild]]),
        fetch: async () => mockGuild
      }
    };

    const result = await awardMvp(mockClient, guildId, { isTest: true, trigger: 'cron' });
    assert.equal(result.error, undefined);
    assert.deepEqual(result.assignmentFailures, []);
    assert.equal(result.winners.length, 1);
    assert.equal(result.winners[0].userId, targetUserId);
  });
});
