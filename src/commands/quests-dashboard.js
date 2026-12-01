import {
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
  ChannelSelectMenuBuilder,
  ChannelType
} from 'discord.js';
import { getGuildConfig, setGuildConfig } from '../storage/config.js';
import { COIN_EMOJI, getUserLogName, getCurrencyName, formatCurrencyUnit } from '../shared.js';
import {
  getQuests,
  getQuest,
  addQuest,
  updateQuest,
  deleteQuest,
  formatActionType,
  getActionsForChannelType,
  formatQuestTask,
  formatCompactQuest,
  generateDefaultTitle
} from '../quests/quests.js';
import { sysError, sysLog, sendLog } from '../utils/logger.js';
import { handleInteractionError } from '../utils/errors.js';

// Temporary storage for add-Quest flow (Guild ID : User ID -> { channelId, channelType })
const pendingQuestAdd = new Map();

function getPendingQuestKey(interaction) {
  const gId = interaction?.guildId || interaction?.guild?.id || 'global';
  const uId = interaction?.user?.id || 'unknown';
  return `${gId}:${uId}`;
}

// ============================================
// MAIN DASHBOARD
// ============================================

/**
 * Show the Quests Dashboard (Main Page)
 */
export async function showQuestsDashboard(interaction) {
  try {
    if (!interaction.deferred && !interaction.replied) {
      if (interaction.isButton() || interaction.isAnySelectMenu()) {
        await interaction.deferUpdate();
      } else {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      }
    }

    const guildId = interaction.guildId;
    let config = await getGuildConfig(guildId) || {};
    const quests = await getQuests(guildId);

    const enabled = config.quests_enabled ?? config.missions_enabled ?? false;
    const refreshes = config.quests_refreshes_per_day || 1;
    const perRefresh = config.quests_per_refresh || 3;

    let questListText = quests.length === 0
      ? '*No quests created yet.*'
      : quests.map((m, i) => {
          if (m.custom_title?.trim()) {
            return `**${i + 1}.** ${m.custom_title.trim()}`;
          }
          return `**${i + 1}.** <#${m.channel_id}> → ${formatQuestTask(m).text} → **${Number(m.reward_coins).toLocaleString()}** ${COIN_EMOJI}`;
        }).join('\n');

    const embed = new EmbedBuilder()
      .setTitle('Quests')
      .setColor(enabled ? '#2ECC71' : '#95A5A6')
      .setDescription(
        `**Status:** ${enabled ? '✅ Enabled' : '❌ Disabled'}\n\n${questListText}`
      );

    // Row 1: Buttons 1-5
    const row1 = new ActionRowBuilder();
    for (let i = 1; i <= 5; i++) {
      const quest = quests[i - 1];
      row1.addComponents(
        new ButtonBuilder()
          .setCustomId(quest ? `quests_select_${quest.id}` : `quests_empty_${i}`)
          .setLabel(`${i}`)
          .setStyle(quest ? ButtonStyle.Secondary : ButtonStyle.Secondary)
          .setDisabled(!quest)
      );
    }

    // Row 2: Buttons 6-10
    const row2 = new ActionRowBuilder();
    for (let i = 6; i <= 10; i++) {
      const quest = quests[i - 1];
      row2.addComponents(
        new ButtonBuilder()
          .setCustomId(quest ? `quests_select_${quest.id}` : `quests_empty_${i}`)
          .setLabel(`${i}`)
          .setStyle(quest ? ButtonStyle.Secondary : ButtonStyle.Secondary)
          .setDisabled(!quest)
      );
    }

        // Row 3: Add Quest, Schedule
    const row3 = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('quests_add_start')
        .setLabel('Add Quest')
        .setEmoji('➕')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(quests.length >= 10),
      new ButtonBuilder()
        .setCustomId('quests_schedule_view')
        .setLabel('Schedule')
        .setEmoji('🕒')
        .setStyle(ButtonStyle.Secondary)
    );

        // Row 4: [Back] [Disable/Enable] on their own bottom row
    const row4 = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('settings_coins')
        .setLabel('Back')
        .setEmoji('⬅️')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId('quests_toggle')
        .setLabel(enabled ? 'Disable' : 'Enable')
        .setEmoji(enabled ? '✖️' : '▶️')
        .setStyle(enabled ? ButtonStyle.Danger : ButtonStyle.Success)
    );

    await interaction.editReply({ files: [], attachments: [], embeds: [embed],
      components: [row1, row2, row3, row4],
      content: null });
  } catch (error) {
    await handleInteractionError(interaction, error, 'Quest dashboard render');
  }
}

// ============================================
// SCHEDULE SUB-MENU
// ============================================

/**
 * Show the Schedule Configuration Page
 */
export async function showQuestsSchedule(interaction) {
  try {
    if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate();

    const guildId = interaction.guildId;
    const config = await getGuildConfig(guildId) || {};

    const refreshes = config.quests_refreshes_per_day || 1;
    const perRefresh = config.quests_per_refresh || 3;
    
    const quests = await getQuests(guildId);
    const totalQuests = quests.length;

    const refreshDesc = refreshes === 4 ? 'every 6 hours' : refreshes === 2 ? 'every 12 hours' : 'every 24 hours';
    const embed = new EmbedBuilder()
      .setTitle('Quest Rotation Schedule')
      .setDescription(
        `Current Pool: **${totalQuests} quest(s)** available.\n` +
        `Current Setting: **${perRefresh} quest(s)** per rotation, **${refreshes}x Daily** (${refreshDesc}).`
      )
      .setColor('#3498DB');

    // Dropdown for Quests Per Refresh -- dynamically sized to current pool capacity.
    // Options are generated only for reachable pool sizes (1 to min(totalQuests, 10)).
    // Edge case: if the saved setting exceeds the current pool, a warning option is
    // appended and marked as active until the admin selects a valid number.
    const maxOptions = totalQuests > 0 ? Math.min(totalQuests, 10) : 1;
    const perRefreshOptions = Array.from({ length: maxOptions }, (_, i) => ({
      label: `${i + 1} Quest${i === 0 ? '' : 's'}`,
      value: `${i + 1}`,
      emoji: '🎯',
      default: perRefresh === (i + 1) && perRefresh <= totalQuests
    }));

    if (totalQuests > 0 && perRefresh > totalQuests) {
      perRefreshOptions.forEach(o => { o.default = false; });
      perRefreshOptions.push({
        label: `${perRefresh} Quests (exceeds current pool)`,
        value: `${perRefresh}`,
        emoji: '⚠️',
        default: true
      });
    } else if (totalQuests === 0) {
      perRefreshOptions[0] = {
        label: '1 Quest (no quests in pool)',
        value: '1',
        emoji: '⚠️',
        default: true
      };
    }

    const perRefreshMenu = new StringSelectMenuBuilder()
      .setCustomId('quests_setting_per_refresh')
      .setPlaceholder('Quests per Refresh...')
      .addOptions(perRefreshOptions);

    // Dropdown for Refreshes Per Day (1x, 2x, 4x)
    const refreshesMenu = new StringSelectMenuBuilder()
      .setCustomId('quests_setting_refreshes')
      .setPlaceholder('Refreshes per Day...')
      .addOptions([
        { label: '1x Daily (12 AM)', value: '1', emoji: '⏰', default: refreshes === 1 },
        { label: '2x Daily (12 AM, 12 PM)', value: '2', emoji: '⏰', default: refreshes === 2 },
        { label: '4x Daily (12 AM, 6 AM, 12 PM, 6 PM)', value: '4', emoji: '⏰', default: refreshes === 4 }
      ]);

    const backRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('quests_dashboard')
        .setLabel('Back')
        .setEmoji('⬅️')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId('quests_force_rotate')
        .setLabel('Rotate Now')
        .setEmoji('🔁')
        .setStyle(ButtonStyle.Primary)
    );

    await interaction.editReply({ files: [], attachments: [], embeds: [embed],
      components: [
        new ActionRowBuilder().addComponents(perRefreshMenu),
        new ActionRowBuilder().addComponents(refreshesMenu),
        backRow
      ] });
  } catch (error) {
    await handleInteractionError(interaction, error, 'Quest schedule view');
  }
}

/**
 * Handle schedule dropdown updates
 */
export async function handleQuestsScheduleUpdate(interaction) {
  try {
    const guildId = interaction.guildId;
    const config = await getGuildConfig(guildId) || {};
    const quests = await getQuests(guildId);

    let scheduleChanged = false;
    let targetCountChanged = false;

    if (interaction.customId === 'quests_setting_per_refresh') {
      const perRefresh = Math.max(1, Math.min(10, parseInt(interaction.values[0], 10)));
      if (config.quests_per_refresh !== perRefresh) {
        config.quests_per_refresh = perRefresh;
        targetCountChanged = true;
      }
    } else if (interaction.customId === 'quests_setting_refreshes') {
      const refreshes = Math.max(1, Math.min(4, parseInt(interaction.values[0], 10)));
      if (config.quests_refreshes_per_day !== refreshes) {
        config.quests_refreshes_per_day = refreshes;
        scheduleChanged = true;
      }
    }

    if (scheduleChanged || targetCountChanged) {
      await setGuildConfig(guildId, config);
      sendLog(
        interaction.guild,
        'audit',
        'cyan',
        '⚙️ Quests Schedule Updated',
        `**Admin:** \`${getUserLogName(interaction)}\`\n` +
        `**Quests Per Refresh:** \`${config.quests_per_refresh || 3}\`\n` +
        `**Refreshes Per Day:** \`${config.quests_refreshes_per_day || 1}\``
      );
    }

    // If quests are enabled:
    const questsEnabled = config.quests_enabled ?? config.missions_enabled ?? false;
    const activeCount = (config.active_quest_ids || []).length;
    const targetCount = Math.min(config.quests_per_refresh || 3, quests.length);

    if (questsEnabled && quests.length > 0) {
      if (targetCountChanged || activeCount !== targetCount) {
        const { rotateGuildQuests } = await import('../cron/quests.js');
        const { getPool } = await import('../storage/postgres.js');
        await rotateGuildQuests(guildId, config, getPool(), interaction.client, { skipNotifications: true });
      } else if (scheduleChanged) {
        const { publishOrUpdateHub } = await import('./interface.js');
        await publishOrUpdateHub(interaction.client, guildId, { allowCreate: false }).catch(() => {});
      }
    } else if (scheduleChanged || targetCountChanged) {
      const { publishOrUpdateHub } = await import('./interface.js');
      await publishOrUpdateHub(interaction.client, guildId, { allowCreate: false }).catch(() => {});
    }

    const { syncQuestChannelCache } = await import('../activity/index.js');
    await syncQuestChannelCache(guildId);
    await showQuestsSchedule(interaction);
  } catch (error) {
    await handleInteractionError(interaction, error, 'Quest schedule update');
  }
}

// ============================================
// Quest DETAIL VIEW
// ============================================

export async function showQuestDetail(interaction, questId) {
  try {
    if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate();

    const quest = await getQuest(questId, interaction.guildId);
    if (!quest) {
      await interaction.editReply({ files: [], attachments: [], content: '❌ Quest not found.', embeds: [], components: [] });
      return;
    }

    const coinName = await getCurrencyName(interaction.guildId);
    const fields = [];
    if (quest.custom_title) {
      fields.push({ name: '📝 Title', value: quest.custom_title, inline: false });
    }
    fields.push(
      { name: '📺 Channel', value: `<#${quest.channel_id}>`, inline: false },
      { name: '🎮 Actions', value: formatQuestTask(quest).text, inline: false },
      { name: `${COIN_EMOJI.forGuild(interaction.guildId)} Rewards`, value: `**${Number(quest.reward_coins).toLocaleString()}** ${formatCurrencyUnit(Number(quest.reward_coins), coinName)}`, inline: false }
    );

    const embed = new EmbedBuilder()
      .setTitle('Quest Details')
      .setColor('#3498DB')
      .addFields(fields);

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`quests_edit_${questId}`)
        .setLabel('Edit')
        .setEmoji('✏️')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`quests_delete_${questId}`)
        .setLabel('Delete')
        .setEmoji('🗑️')
        .setStyle(ButtonStyle.Danger)
    );

    const backRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('quests_dashboard')
        .setLabel('Back')
        .setEmoji('⬅️')
        .setStyle(ButtonStyle.Secondary)
    );

    await interaction.editReply({ files: [], attachments: [], embeds: [embed], components: [row, backRow], content: null });
  } catch (error) {
    await handleInteractionError(interaction, error, 'Quest detail render');
  }
}

// ============================================
// ADD Quest FLOW
// ============================================

export async function handleAddQuestStart(interaction) {
  try {
    if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate();

    const embed = new EmbedBuilder()
      .setTitle('Add to Pool — Step 1')
      .setDescription('Select the **target channel** for this quest.')
      .setColor('#2ECC71');

    const channelSelect = new ChannelSelectMenuBuilder()
      .setCustomId('quests_add_channel')
      .setPlaceholder('Select target channel...')
      .addChannelTypes(
        ChannelType.GuildText,
        ChannelType.GuildAnnouncement,
        ChannelType.GuildForum,
        ChannelType.GuildMedia,
        ChannelType.GuildVoice,
        ChannelType.GuildStageVoice
      );

    const backRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('quests_dashboard')
        .setLabel('Back')
        .setEmoji('⬅️')
        .setStyle(ButtonStyle.Secondary)
    );

    await interaction.editReply({ files: [], attachments: [], embeds: [embed],
      components: [
        new ActionRowBuilder().addComponents(channelSelect),
        backRow
      ],
      content: null });
  } catch (error) {
    await handleInteractionError(interaction, error, 'Add quest start');
  }
}

export async function handleAddChannelSelect(interaction) {
  try {
    // CRITICAL: Do NOT defer yet. showModal() must be the FIRST response.
    const channelId = interaction.values[0];
    const guild = interaction.guild;
    const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);

    if (!channel) {
      return interaction.reply({ content: '❌ Channel not found.', flags: MessageFlags.Ephemeral });
    }

    // Classify into our 3 internal channel type buckets:
    //   'voice'        → voice_minutes quest only
    //   'text'/'media' → full text engagement set (Send, Upload, React)
    let channelType = 'text';
    if (channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice) {
      channelType = 'voice';
    } else if (channel.type === ChannelType.GuildForum || channel.type === ChannelType.GuildMedia) {
      channelType = 'media';
    }
    // GuildText and GuildAnnouncement both fall through to 'text' (full action set)

    pendingQuestAdd.set(getPendingQuestKey(interaction), { channelId, channelType });
    const actions = getActionsForChannelType(channelType);

    if (actions.length === 1) {
      pendingQuestAdd.get(getPendingQuestKey(interaction)).actionType = actions[0].value;
      await showAddQuestModal(interaction, actions[0].value);
      return;
    }

    const embed = new EmbedBuilder()
      .setTitle('Add to Pool — Step 2')
      .setDescription(`Channel: <#${channelId}> (${channelType})\n\nSelect the **action type** for this quest.`)
      .setColor('#2ECC71');

    const actionSelect = new StringSelectMenuBuilder()
      .setCustomId('quests_add_action')
      .setPlaceholder('Select action type...')
      .addOptions(actions);

    const backRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('quests_dashboard')
        .setLabel('Back')
        .setEmoji('⬅️')
        .setStyle(ButtonStyle.Secondary)
    );

    await interaction.update({
      embeds: [embed],
      components: [
        new ActionRowBuilder().addComponents(actionSelect),
        backRow
      ],
      content: null
    });
  } catch (error) {
    await handleInteractionError(interaction, error, 'Add quest channel select');
  }
}

export async function handleAddActionSelect(interaction) {
  const actionType = interaction.values[0];
  const pending = pendingQuestAdd.get(getPendingQuestKey(interaction));
  if (!pending) {
    await interaction.reply({ content: '❌ Session expired. Please start over.', flags: MessageFlags.Ephemeral });
    return;
  }
  pending.actionType = actionType;
  await showAddQuestModal(interaction, actionType);
}

async function showAddQuestModal(interaction, actionType) {
  const pending = pendingQuestAdd.get(getPendingQuestKey(interaction));
  const actionLabel = formatActionType(actionType);

  const channel = pending?.channelId ? interaction.guild?.channels.cache.get(pending.channelId) : null;
  const channelName = channel?.name || '';
  const defaultCount = actionType === 'voice_minutes' ? 10 : 5;
  const titlePlaceholder = generateDefaultTitle(actionType, pending?.channelType, defaultCount, channelName);

  const modal = new ModalBuilder()
    .setCustomId('quests_add_modal')
    .setTitle('Quest Configuration');

  const titleInput = new TextInputBuilder()
    .setCustomId('custom_title')
    .setLabel('Title (Optional)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder(titlePlaceholder)
    .setRequired(false)
    .setMaxLength(100);

  const countInput = new TextInputBuilder()
    .setCustomId('required_count')
    .setLabel(`How many? (${actionLabel})`)
    .setStyle(TextInputStyle.Short)
    .setPlaceholder(String(defaultCount))
    .setRequired(true);

  const coinName = await getCurrencyName(interaction.guildId);
  const rewardInput = new TextInputBuilder()
    .setCustomId('reward_coins')
    .setLabel(`${coinName} Reward`.slice(0, 45))
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('50')
    .setRequired(true);

  modal.addComponents(
    new ActionRowBuilder().addComponents(titleInput),
    new ActionRowBuilder().addComponents(countInput),
    new ActionRowBuilder().addComponents(rewardInput)
  );

  await interaction.showModal(modal);
}

export async function handleAddQuestModal(interaction) {
  try {
    await interaction.deferUpdate();
    const guildId = interaction.guildId;

    const pending = pendingQuestAdd.get(getPendingQuestKey(interaction));
    if (!pending) {
      await interaction.followUp({ content: '❌ Session expired. Please start over.', flags: MessageFlags.Ephemeral });
      return;
    }

    const customTitle = interaction.fields.getTextInputValue('custom_title')?.trim() || null;
    const requiredCount = parseInt(interaction.fields.getTextInputValue('required_count'), 10);
    const rewardCoins = parseInt(interaction.fields.getTextInputValue('reward_coins'), 10);

    if (isNaN(requiredCount) || requiredCount <= 0 || !Number.isInteger(requiredCount) || requiredCount > 10000) {
      await interaction.followUp({ content: '❌ Requirement must be a whole number between **1** and **10,000**.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (isNaN(rewardCoins) || rewardCoins <= 0 || !Number.isInteger(rewardCoins) || rewardCoins > 1000000) {
      await interaction.followUp({ content: '❌ Reward must be a whole number between **1** and **1,000,000**.', flags: MessageFlags.Ephemeral });
      return;
    }

    const pendingChannelId = pending.channelId;
    const pendingChannelType = pending.channelType;
    const pendingActionType = pending.actionType;

    const result = await addQuest(interaction.guildId, {
      channelId: pending.channelId,
      channelType: pending.channelType,
      actionType: pending.actionType,
      requiredCount,
      rewardCoins,
      customTitle
    });

    pendingQuestAdd.delete(getPendingQuestKey(interaction));

    if (result.error) {
      await interaction.followUp({ content: `❌ ${result.error}`, flags: MessageFlags.Ephemeral });
      return;
    }

    const actionLabel = formatActionType(pendingActionType, pendingChannelType);
    sendLog(
      interaction.guild,
      'audit',
      'cyan',
      '🎯 Quest Created',
      `**Admin:** \`${getUserLogName(interaction)}\`\n` +
      `**Title:** ${customTitle || 'Default'}\n` +
      `**Channel:** <#${pendingChannelId}>\n` +
      `**Task:** ${actionLabel} (x${requiredCount.toLocaleString()})\n` +
      `**Reward:** **${rewardCoins.toLocaleString()}** ${COIN_EMOJI}`
    );

    import('./register.js').then(({ syncGuildSlashCommands }) => {
      syncGuildSlashCommands(guildId, interaction.client).catch(() => {});
    }).catch(() => {});

    // Check if we should replenish active quests up to quests_per_refresh
    const updatedConfig = await getGuildConfig(guildId) || {};
    const questsEnabled = updatedConfig.quests_enabled ?? updatedConfig.missions_enabled ?? false;
    if (questsEnabled) {
      const allQuests = await getQuests(guildId);
      const activeCount = (updatedConfig.active_quest_ids || []).length;
      const targetCount = Math.min(updatedConfig.quests_per_refresh || 3, allQuests.length);
      if (activeCount < targetCount) {
        const { rotateGuildQuests } = await import('../cron/quests.js');
        const { getPool } = await import('../storage/postgres.js');
        await rotateGuildQuests(guildId, updatedConfig, getPool(), interaction.client, { skipNotifications: true });
      } else {
        const { publishOrUpdateHub } = await import('./interface.js');
        await publishOrUpdateHub(interaction.client, guildId, { allowCreate: false }).catch(() => {});
      }
    }

    await showQuestsDashboard(interaction);
  } catch (error) {
    await handleInteractionError(interaction, error, 'Add quest modal submit');
  }
}

// ============================================
// EDIT Quest
// ============================================

export async function handleEditQuest(interaction, questId) {
  const quest = await getQuest(questId, interaction.guildId);
  if (!quest) {
    await interaction.reply({ content: '❌ Quest not found.', flags: MessageFlags.Ephemeral });
    return;
  }

  const actionLabel = formatActionType(quest.action_type, quest.channel_type);
  const channel = interaction.guild?.channels.cache.get(quest.channel_id);
  const channelName = channel?.name || '';
  const titlePlaceholder = generateDefaultTitle(quest.action_type, quest.channel_type, quest.required_count, channelName);

  const modal = new ModalBuilder()
    .setCustomId(`quests_edit_modal_${questId}_${Date.now()}`)
    .setTitle('Edit Quest');

  const titleInput = new TextInputBuilder()
    .setCustomId('custom_title')
    .setLabel('Title (Optional)')
    .setStyle(TextInputStyle.Short)
    .setPlaceholder(titlePlaceholder)
    .setRequired(false)
    .setMaxLength(100);

  if (quest.custom_title) {
    titleInput.setValue(quest.custom_title);
  }

  const countInput = new TextInputBuilder()
    .setCustomId('required_count')
    .setLabel(`Required Count (${actionLabel})`)
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('e.g. 10')
    .setValue(String(quest.required_count))
    .setRequired(true);

  const coinName = await getCurrencyName(interaction.guildId);
  const rewardInput = new TextInputBuilder()
    .setCustomId('reward_coins')
    .setLabel(`${coinName} Reward`.slice(0, 45))
    .setStyle(TextInputStyle.Short)
    .setPlaceholder('e.g. 100')
    .setValue(String(quest.reward_coins))
    .setRequired(true);

  modal.addComponents(
    new ActionRowBuilder().addComponents(titleInput),
    new ActionRowBuilder().addComponents(countInput),
    new ActionRowBuilder().addComponents(rewardInput)
  );

  await interaction.showModal(modal);
}

export async function handleEditQuestModal(interaction) {
  try {
    await interaction.deferUpdate();

    const questId = parseInt(interaction.customId.replace('quests_edit_modal_', '').split('_')[0], 10);
    const customTitle = interaction.fields.getTextInputValue('custom_title')?.trim() || null;
    const requiredCount = parseInt(interaction.fields.getTextInputValue('required_count'), 10);
    const rewardCoins = parseInt(interaction.fields.getTextInputValue('reward_coins'), 10);

    if (isNaN(requiredCount) || requiredCount <= 0 || !Number.isInteger(requiredCount) || requiredCount > 10000) {
      await interaction.followUp({ content: '❌ Requirement must be a whole number between **1** and **10,000**.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (isNaN(rewardCoins) || rewardCoins <= 0 || !Number.isInteger(rewardCoins) || rewardCoins > 1000000) {
      await interaction.followUp({ content: '❌ Reward must be a whole number between **1** and **1,000,000**.', flags: MessageFlags.Ephemeral });
      return;
    }

    const success = await updateQuest(questId, { requiredCount, rewardCoins, customTitle }, interaction.guildId);
    if (!success) {
      await interaction.followUp({ content: '❌ Failed to update Quest.', flags: MessageFlags.Ephemeral });
      return;
    }

    sendLog(
      interaction.guild,
      'audit',
      'cyan',
      '🎯 Quest Updated',
      `**Admin:** \`${getUserLogName(interaction)}\`\n` +
      `**Quest ID:** \`${questId}\`\n` +
      `**Title:** ${customTitle || 'Default'}\n` +
      `**Required Count:** \`${requiredCount.toLocaleString()}\`\n` +
      `**Reward:** **${rewardCoins.toLocaleString()}** ${COIN_EMOJI}`
    );

    // Instantly sync active snapshot & tracking cache with edited values
    const guildId = interaction.guildId;
    const config = await getGuildConfig(guildId);
    if (config?.active_quest_snapshot && Array.isArray(config.active_quest_snapshot)) {
      const idx = config.active_quest_snapshot.findIndex(q => Number(q.id) === Number(questId));
      if (idx !== -1) {
        config.active_quest_snapshot[idx].required_count = requiredCount;
        config.active_quest_snapshot[idx].reward_coins = rewardCoins;
        config.active_quest_snapshot[idx].custom_title = customTitle;
        await setGuildConfig(guildId, config);
      }
    }
    const { syncQuestChannelCache } = await import('../activity/index.js');
    await syncQuestChannelCache(guildId);

    const { publishOrUpdateHub } = await import('./interface.js');
    await publishOrUpdateHub(interaction.client, guildId, { allowCreate: false }).catch(() => {});

    await showQuestDetail(interaction, questId);
  } catch (error) {
    await handleInteractionError(interaction, error, 'Edit quest modal submit');
  }
}

// ============================================
// DELETE Quest
// ============================================

export async function handleDeleteQuest(interaction, questId) {
  try {
    if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate();

    const success = await deleteQuest(questId, interaction.guildId);
    if (!success) {
      await interaction.followUp({ content: '❌ Failed to delete.', flags: MessageFlags.Ephemeral });
      return;
    }

    sendLog(
      interaction.guild,
      'audit',
      'red',
      '🗑️ Quest Deleted',
      `**Admin:** \`${getUserLogName(interaction)}\`\n**Quest ID:** \`${questId}\``
    );

    // Instantly purge deleted quest from active snapshot & tracking cache
    const guildId = interaction.guildId;
    const config = await getGuildConfig(guildId);
    if (config) {
      let configChanged = false;
      if (Array.isArray(config.active_quest_snapshot)) {
        config.active_quest_snapshot = config.active_quest_snapshot.filter(q => Number(q.id) !== Number(questId));
        configChanged = true;
      }
      if (Array.isArray(config.active_quest_ids)) {
        config.active_quest_ids = config.active_quest_ids.filter(id => Number(id) !== Number(questId));
        configChanged = true;
      }
      if (configChanged) {
        await setGuildConfig(guildId, config);
      }
    }
    const { syncQuestChannelCache } = await import('../activity/index.js');
    await syncQuestChannelCache(guildId);

    // Replenish active quests if available pool allows, and sync Hub
    const questsEnabled = config?.quests_enabled ?? config?.missions_enabled ?? false;
    if (questsEnabled) {
      const allQuests = await getQuests(guildId);
      const activeCount = (config.active_quest_ids || []).length;
      const targetCount = Math.min(config.quests_per_refresh || 3, allQuests.length);
      if (activeCount < targetCount && allQuests.length > 0) {
        const { rotateGuildQuests } = await import('../cron/quests.js');
        const { getPool } = await import('../storage/postgres.js');
        await rotateGuildQuests(guildId, config, getPool(), interaction.client, { skipNotifications: true });
      } else {
        const { publishOrUpdateHub } = await import('./interface.js');
        await publishOrUpdateHub(interaction.client, guildId, { allowCreate: false }).catch(() => {});
      }
    }

    import('./register.js').then(({ syncGuildSlashCommands }) => {
      syncGuildSlashCommands(guildId, interaction.client).catch(() => {});
    }).catch(() => {});

    await showQuestsDashboard(interaction);
  } catch (error) {
    await handleInteractionError(interaction, error, 'Delete quest');
  }
}

// ============================================
// TOGGLE
// ============================================

export async function handleToggleQuests(interaction) {
  try {
    if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate();

    const guildId = interaction.guildId;
    const config = await getGuildConfig(guildId) || {};
    config.quests_enabled = !(config.quests_enabled ?? config.missions_enabled ?? false);
    const isEnabled = config.quests_enabled;

    if (!isEnabled) {
      // ── DISABLE: Full nuclear wipe ────────────────────────────────────────
      config.active_quest_snapshot = null;
      config.active_quest_ids = [];
      await setGuildConfig(guildId, config);

      // Wipe in-memory tracking caches immediately
      const { syncQuestChannelCache } = await import('../activity/index.js');
      await syncQuestChannelCache(guildId);

      // Hard-delete ALL quest_progress rows for this guild so the background
      // engine has zero rows to pay out against.
      const { getPool } = await import('../storage/postgres.js');
      await getPool().query('DELETE FROM quest_progress WHERE guild_id = $1', [guildId]);

      const { publishOrUpdateHub } = await import('./interface.js');
      await publishOrUpdateHub(interaction.client, guildId, { allowCreate: false }).catch(() => {});

      sysLog('Quest System Disabled', { guild: guildId, detail: 'Snapshot wiped, DB progress purged, caches cleared' });
    } else {
      // ── ENABLE: Fresh rotation right now ─────────────────────────────────
      config.active_quest_snapshot = null;
      config.active_quest_ids = [];
      await setGuildConfig(guildId, config);

      const poolQuests = await getQuests(guildId);
      if (poolQuests.length > 0) {
        const { rotateGuildQuests } = await import('../cron/quests.js');
        const { getPool } = await import('../storage/postgres.js');
        // rotateGuildQuests saves the new snapshot and calls syncQuestChannelCache internally
        await rotateGuildQuests(guildId, config, getPool(), interaction.client, { skipNotifications: true });
      } else {
        // No quests in pool – still sync so cache is clean
        const { syncQuestChannelCache } = await import('../activity/index.js');
        await syncQuestChannelCache(guildId);

        const { publishOrUpdateHub } = await import('./interface.js');
        await publishOrUpdateHub(interaction.client, guildId, { allowCreate: false }).catch(() => {});
      }

      sysLog('Quest System Enabled', { guild: guildId, detail: 'Fresh rotation triggered immediately' });
    }

    sendLog(
      interaction.guild,
      'audit',
      isEnabled ? 'green' : 'crimson',
      isEnabled ? '🎯 Quests System Enabled' : '🚫 Quests System Disabled',
      `**Admin:** \`${getUserLogName(interaction)}\`\n**Status:** ${isEnabled ? 'Enabled' : 'Disabled'}`
    );

    import('./register.js').then(({ syncGuildSlashCommands }) => {
      syncGuildSlashCommands(guildId, interaction.client).catch(() => {});
    }).catch(() => {});

    await showQuestsDashboard(interaction);
  } catch (error) {
    await handleInteractionError(interaction, error, 'Toggle quests');
  }
}

// ============================================
// COMPONENT ROUTER
// ============================================

export async function handleQuestsComponent(interaction) {
  try {
    const customId = interaction.customId;

    if (customId === 'quests_dashboard') {
      await showQuestsDashboard(interaction);
    } else if (customId === 'quests_toggle') {
      await handleToggleQuests(interaction);
    } else if (customId === 'quests_add_start') {
      await handleAddQuestStart(interaction);
    } else if (customId === 'quests_add_channel') {
      await handleAddChannelSelect(interaction);
    } else if (customId === 'quests_add_action') {
      await handleAddActionSelect(interaction);
    } else if (customId === 'quests_schedule_view') {
      await showQuestsSchedule(interaction);
    } else if (customId === 'quests_force_rotate') {
      const config = await getGuildConfig(interaction.guildId) || {};
      const { rotateGuildQuests } = await import('../cron/quests.js');
      const { getPool } = await import('../storage/postgres.js');
      await rotateGuildQuests(interaction.guildId, config, getPool(), interaction.client, { skipNotifications: true });
      sendLog(
        interaction.guild,
        'audit',
        'blue',
        '🔄 Quests Manually Rotated',
        `Admin **<@${interaction.user.id}>** triggered an instant quest rotation.`
      );
      await showQuestsSchedule(interaction);
    } else if (customId === 'quests_setting_per_refresh' || customId === 'quests_setting_refreshes') {
      await handleQuestsScheduleUpdate(interaction);
    } else if (customId.startsWith('quests_select_')) {
      const questId = parseInt(customId.split('_').pop(), 10);
      await showQuestDetail(interaction, questId);
    } else if (customId.startsWith('quests_edit_') && !customId.includes('modal')) {
      const questId = parseInt(customId.split('_').pop(), 10);
      await handleEditQuest(interaction, questId);
    } else if (customId.startsWith('quests_delete_')) {
      const questId = parseInt(customId.split('_').pop(), 10);
      await handleDeleteQuest(interaction, questId);
    } else if (customId.startsWith('quests_empty_')) {
      if (!interaction.deferred && !interaction.replied) await interaction.deferUpdate().catch(() => {});
      return;
    }
  } catch (error) {
    await handleInteractionError(interaction, error, 'Quest component router');
  }
}

export async function handleQuestsModal(interaction) {
  try {
    const customId = interaction.customId;

    if (customId === 'quests_add_modal') {
      await handleAddQuestModal(interaction);
    } else if (customId.startsWith('quests_edit_modal_')) {
      await handleEditQuestModal(interaction);
    }
  } catch (error) {
    await handleInteractionError(interaction, error, 'Quest modal router');
  }
}
