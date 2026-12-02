import { EmbedBuilder } from 'discord.js';

export const APPEARANCE_FEEDBACK_COLORS = {
  success: 0x2ECC71,
  partial: 0xF39C12,
  unchanged: 0xF39C12,
  error: 0xE74C3C
};

const DEFAULT_TITLES = {
  success: '✅ Appearance Updated',
  partial: '⚠️ Partially Updated',
  unchanged: 'ℹ️ No Changes',
  error: '❌ Update Failed'
};

/**
 * Build a concise, standardized Appearance modal feedback embed.
 * @param {{ status?: 'success'|'partial'|'unchanged'|'error', title?: string, description?: string, lines?: string[] }} options
 * @returns {EmbedBuilder}
 */
export function buildAppearanceFeedbackEmbed({
  status = 'success',
  title = null,
  description = null,
  lines = null
} = {}) {
  const normalizedStatus = APPEARANCE_FEEDBACK_COLORS[status] ? status : 'success';
  const color = APPEARANCE_FEEDBACK_COLORS[normalizedStatus];
  const resolvedTitle = title || DEFAULT_TITLES[normalizedStatus];
  const body = Array.isArray(lines) && lines.length > 0
    ? lines.filter(Boolean).join('\n')
    : (description || '');

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(resolvedTitle);

  if (body) {
    embed.setDescription(body);
  }

  return embed;
}
