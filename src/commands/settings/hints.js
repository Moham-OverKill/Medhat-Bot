import { EmbedBuilder, MessageFlags } from 'discord.js';
import { DEFAULT_LOOT_BOX_CATEGORY_NAME, getLootBoxCategoryName, getLootBoxCategoryEmoji, singularizeCategoryName, pluralizeCategoryName } from '../../economy/lootbox.js';
import { getCurrencyName, getCurrencyEmoji, pluralizeCurrencyName, toInlineLabel } from '../../shared.js';

export function getSettingsHint(pageKey, lootBoxName = DEFAULT_LOOT_BOX_CATEGORY_NAME, lootBoxEmoji = '🎁', coinName = 'Coins', coinEmoji = '🪙') {
  const pluralBox = pluralizeCategoryName(lootBoxName);
  const singularBox = singularizeCategoryName(lootBoxName);
  const pluralCoin = pluralizeCurrencyName(coinName);
  const inlinePluralBox = toInlineLabel(pluralBox);
  const inlineSingularBox = toInlineLabel(singularBox);
  const inlinePluralCoin = toInlineLabel(pluralCoin);
  const boxTag = `**[${lootBoxEmoji} ${pluralBox}]**`;
  const hints = {
    coins: {
      title: `HINT: ${pluralCoin}`,
      description:
        `Choose how members get ${inlinePluralCoin} in your server.\n\n` +
        `📅 **Daily:** Free ${inlinePluralCoin} members can claim every day. Claiming multiple days in a row gives bigger streak bonuses.\n\n` +
        `🎯 **Quests:** Simple tasks (like chatting or voice) that give ${inlinePluralCoin} when finished. Members check tasks with \`/quest\`.\n\n` +
        `🏷️ **Tag:** Gives daily ${inlinePluralCoin} to members who put your server tag on their profile.\n\n` +
        `🗳️ **Vote:** Gives daily ${inlinePluralCoin} to members who vote for Medhat on Top.gg using \`/vote\`.\n\n` +
        `🖼️ **Appearance:** Change the ${inlinePluralCoin} name and emoji for your server.\n\n` +
        `💸 **Give ${pluralCoin}:** Give free ${inlinePluralCoin} to any member right now.\n\n` +
        `⚠️ **Note:** There is another way for members to earn ${inlinePluralCoin}, by setting an MVP role in **[🎭 Roles]** as an hourly king of the hill reward for active members.`
    },
    items: {
      title: 'HINT: Items',
      description:
        'This is where all your server items are stored and managed.\n\n' +
        `⚠️ **Create First:** It is recommended to create items here before setting up other features. You can then add items as level rewards or XP boosters in **[⭐ Levels]**, or as prizes inside ${boxTag}.\n\n` +
        '🏷️ **Item Roles:** When you create an item, a Discord role is created and attached to it. When members equip an item using `/inventory`, they get that role. If they unequip, drop, sell, or trade the item, the role is removed automatically, unless they still own more copies of the item.\n\n' +
        `⚙️ **Config:** You can make an item "Untradable" if you want it to be exclusive so it cannot be traded or won in ${boxTag}. You can also set a Duration (like 7 days or 30 days) for temporary items, such as XP boost items or VIP.\n\n` +
        '📁 **Categories:** Organize your items and control how roles behave:\n' +
        '• **Single (Swap):** Equipping an item removes the previous one. Best for Colors or Role Icons so roles switch smoothly without clashing or overwriting each other.\n' +
        '• **Multi (Stack):** Members can equip and wear multiple items from this category at the same time.\n\n' +
        '📦 **Packs:** Bundle multiple items together into one package so members can buy everything in one click. Great for special offers, limited-time sales, and discounts.\n\n' +
        "🗑️ **Editing & Deleting:** You can edit any item anytime (change name, image, or see who holds it). When deleting an item, it will be removed from everyone's inventory and the role will be removed from all users. You can choose to keep the role or delete it with the item when confirming the deletion.\n\n" +
        `✅ **What's Next?:** Creating items here adds them to your storage, but members cannot buy them yet. Go to **[📢 Post]** to post items in channels for members to buy, add them as level rewards in **[⭐ Levels]**, or set them to "Tradable" so they can be found in ${boxTag}.`
    },
    chests: {
      title: `HINT: ${pluralBox}`,
      description:
        `Create ${inlinePluralBox} that give random rewards and ${inlinePluralCoin} when opened.\n\n` +
        `⚠️ **Note:** Items must be created in **[🏷️ Items]** first and set to "Tradable"\n` +
        `so they can be won as prizes here.\n\n` +
        `⚙️ **Config:** Set min and max ${inlinePluralCoin} rewards, and drop chances for each item rarity.\n\n` +
        `🖼️ **Appearance:** Customize what ${inlinePluralBox} are called and their emoji.\n` +
        `You can also set custom closed and opened images for each one.\n\n` +
        `✏️ **Edit:** Select from the menu above to edit or delete any ${inlinePluralBox}.\n\n` +
        `📦 **Opening:** Members open their ${inlinePluralBox} in \`/inventory\`\n` +
        `or trade them with \`/trade\`.\n\n` +
        `✅ **What's Next?:** Go to **[📢 Post]** to sell ${inlinePluralBox}\n` +
        `or add them as level rewards in **[⭐ Levels]**.`
    },
    post: {
      title: 'HINT: Post',
      description:
        `Put items, packs, and ${inlinePluralBox} into chat channels so members can buy them.\n\n` +
        `⚠️ **Note:** Anything created in **[🏷️ Items]** or ${boxTag} stays in storage until you post it to a channel here, or add them as level rewards in **[⭐ Levels]**.\n\n` +
        `➕ **New Post:** Pick an item, pack, or ${inlineSingularBox}, select the channel, configure it, and publish it into chat.\n\n` +
        `⚙️ **Config:** Set price, stock, restock timer, and per-user limits. You can make free items with timers (like daily free ${inlinePluralBox}) or limit purchases per member.\n\n` +
        '📝 **Edit Post:** Copy and paste the message link of an already posted item so you can edit its settings later.\n\n' +
        '🛒 **Buying:** Members click the Buy button directly on the post in chat.'
    },
    economy: {
      title: 'HINT: Economy',
      description:
        `Track and monitor all ${inlinePluralCoin} moving across your server.\n\n` +
        `💰 **Total Wealth:** The total sum of all ${inlinePluralCoin} currently held by all members in your server combined.\n\n` +
        `🖨️ **Printed (New ${pluralCoin}):** ${pluralCoin} created and given out from chatting in text channels, spending time in voice, daily claims, quests, and votes.\n\n` +
        `🔥 **Burned (Spent ${pluralCoin}):** ${pluralCoin} removed from the server when members buy shop items, purchase ${inlinePluralBox}, or pay trade taxes.\n\n` +
        `🏷️ **Prices:** View estimated member income benchmarks based on your server reward settings to help you price shop items fairly.\n\n` +
        '📅 **Time Filters:** Click **Per Day**, **Per Week**, or **Per Month** to see your server economy stats over different time periods.'
    },
    pause: {
      title: 'HINT: Lockdown',
      description:
        'Temporarily close and hide your server during emergencies, raids, or maintenance.\n\n' +
        '🛑 **What it does:** Instantly hides all channels from regular members so they see 0 channels. Only administrators can see the server while locked down.\n\n' +
        '📋 **Whitelisted Channels:** Pick channels in the dropdown that should stay visible (such as an announcements or rules channel) while the rest of the server is hidden.\n\n' +
        '🟢 **1-Click Restore:** When the emergency is over, clicking **Unpause Server** restores every channel permission back to normal with zero data loss.\n\n' +
        '🛡️ **Safe & Reversible:** Server roles and members are never modified. Only channel view permissions are temporarily changed during lockdown and fully restored when unpaused.'
    }
  };

  return hints[pageKey] || null;
}

export const SETTINGS_HINTS = new Proxy({}, {
  get: (_, key) => getSettingsHint(key)
});

/**
 * Handle clicking a settings hint button
 * @param {import('discord.js').ButtonInteraction} interaction
 */
export async function handleSettingsHint(interaction) {
  if (!interaction.deferred && !interaction.replied) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral }).catch(() => {});
  }

  const parts = interaction.customId.split('_');
  const pageKey = parts[2]; // e.g. 'coins', 'items', 'chests', 'post', 'economy'
  const [lootBoxName, lootBoxEmoji, coinName, coinEmoji] = await Promise.all([
    getLootBoxCategoryName(interaction.guildId).catch(() => DEFAULT_LOOT_BOX_CATEGORY_NAME),
    getLootBoxCategoryEmoji(interaction.guildId).catch(() => '🎁'),
    getCurrencyName(interaction.guildId).catch(() => 'Coins'),
    getCurrencyEmoji(interaction.guildId).catch(() => '🪙')
  ]);
  const hint = getSettingsHint(pageKey, lootBoxName, lootBoxEmoji, coinName, coinEmoji);

  if (!hint) {
    const payload = {
      content: 'No hint available for this page.'
    };
    if (interaction.deferred || interaction.replied) {
      return interaction.ephemeral
        ? interaction.editReply(payload)
        : interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
    }
    return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
  }

  const embed = new EmbedBuilder()
    .setTitle(hint.title)
    .setDescription(hint.description)
    .setColor(0xF1C40F);

  const payload = {
    embeds: [embed]
  };

  if (interaction.deferred || interaction.replied) {
    return interaction.ephemeral
      ? interaction.editReply(payload)
      : interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
  }
  return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}
