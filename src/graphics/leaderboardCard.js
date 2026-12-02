import { createCanvas } from '@napi-rs/canvas';
import { performance } from 'node:perf_hooks';
import { logger, sysWarn, sysLog } from '../utils/logger.js';
import { formatCurrencyUnit } from '../shared.js';
import {
  fontStack,
  boldFontStack,
  roundRect,
  drawVectorCoin,
  hexToRgba,
  shiftColorBrightness,
  safeFirstChar,
  normalizeDisplayName,
  fetchImageSafe,
  formatCompactNumber,
  extractDominantColor,
  boostColorLuminance
} from './shared.js';

/**
 * Centered emoji rendering with exact glyph bounding-box math.
 * Resolves font-baseline and asymmetric glyph ascent/descent offsets.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {string} emoji
 * @param {number} centerX
 * @param {number} centerY
 * @param {string} font
 */
export function drawCenteredEmoji(ctx, emoji, centerX, centerY, font) {
  ctx.save();
  ctx.font = font;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#FFFFFF';
  const m = ctx.measureText(emoji);
  const drawX = centerX - (m.actualBoundingBoxRight - m.actualBoundingBoxLeft) / 2;
  const drawY = centerY + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2 - 2.5;
  ctx.fillText(emoji, drawX, drawY);
  ctx.restore();
}

/**
 * Auto-scale text within maxWidth by dynamically decreasing font size.
 * If text is still too long at minFontSize, safely truncates with standard "...".
 * 
 * @param {CanvasRenderingContext2D} ctx
 * @param {string} text
 * @param {number} x
 * @param {number} y
 * @param {number} maxWidth
 * @param {number} maxFontSize
 * @param {number} minFontSize
 * @param {boolean} bold
 * @returns {{ size: number, text: string }}
 */
export function drawFittedText(ctx, text, x, y, maxWidth, maxFontSize, minFontSize = 12, bold = true) {
  let size = maxFontSize;
  const stack = bold ? boldFontStack : fontStack;
  ctx.font = `${bold ? 'bold ' : ''}${size}px ${stack}`;
  
  while (ctx.measureText(text).width > maxWidth && size > minFontSize) {
    size -= 1;
    ctx.font = `${bold ? 'bold ' : ''}${size}px ${stack}`;
  }

  let finalText = text;
  if (ctx.measureText(finalText).width > maxWidth) {
    while (ctx.measureText(finalText + '...').width > maxWidth && finalText.length > 0) {
      finalText = finalText.slice(0, -1);
    }
    finalText += '...';
  }

  ctx.fillText(finalText, x, y);
  return { size, text: finalText };
}

/**
 * Category styling definitions
 */
export const LEADERBOARD_THEMES = {
  daily_coins: {
    title: 'MVP CHAMPIONS',
    themeColor: '#F59E0B',
    accentGrad: ['#FFD700', '#D97706'],
    iconEmoji: '⭐',
    unitLabel: 'points',
    valueKey: 'score'
  },
  coins: {
    title: 'RICHEST MEMBERS',
    themeColor: '#10B981',
    accentGrad: ['#34D399', '#059669'],
    iconEmoji: '🪙',
    unitLabel: '',
    valueKey: 'balance',
    isCoin: true
  },
  streak: {
    title: 'LONGEST STREAKS',
    themeColor: '#FF5722',
    accentGrad: ['#FF7043', '#E64A19'],
    iconEmoji: '🔥',
    unitLabel: 'Days',
    valueKey: 'daily_streak'
  },
  level: {
    title: 'HIGHEST LEVELS',
    themeColor: '#6366F1',
    accentGrad: ['#818CF8', '#4F46E5'],
    iconEmoji: '⬆️',
    unitLabel: 'Lv',
    valueKey: 'level',
    isLevel: true
  }
};

/**
 * Format leaderboard value with unit label
 */
function formatLeaderboardValue(item, theme, currencyName = null) {
  if (theme.isLevel) {
    const lv = item.level ?? 1;
    return `Lv. ${lv}`;
  }
  const raw = Number(item[theme.valueKey]) || 0;
  const compact = formatCompactNumber(raw);
  if (theme.isCoin) {
    const label = currencyName ? ` ${formatCurrencyUnit(raw, currencyName)}` : '';
    return `${compact}${label}`;
  }
  if (theme.unitLabel) {
    return `${compact} ${theme.unitLabel}`;
  }
  return compact;
}

/**
 * Render a high-legibility, mobile-first Leaderboard Card buffer
 *
 * @param {object} options
 * @param {string} options.category - 'daily_coins' | 'coins' | 'streak' | 'level'
 * @param {Array<object>} options.data - Enriched leaderboard records
 * @param {Array<string>} [options.mvpRecipients=[]] - List of MVP user IDs
 * @param {string} [options.currencyName] - Custom currency name (e.g. "Coins")
 * @param {string} [options.customCoinUrl] - Custom coin image URL
 * @returns {Promise<Buffer>} PNG image buffer
 */
export async function renderLeaderboardCard({
  category = 'daily_coins',
  data = [],
  mvpRecipients = [],
  currencyName = 'Coins',
  customCoinUrl = null
}) {
  const renderStart = performance.now();
  const theme = LEADERBOARD_THEMES[category] || LEADERBOARD_THEMES.daily_coins;

  // Pre-fetch assets: custom coin icon & participant avatars
  const slicedData = (data || []).slice(0, 10);
  const count = slicedData.length;

  const [customCoinImg, ...avatarImgs] = await Promise.all([
    customCoinUrl ? fetchImageSafe(customCoinUrl) : Promise.resolve(null),
    ...slicedData.map(item => (item.avatarUrl ? fetchImageSafe(item.avatarUrl) : Promise.resolve(null)))
  ]);

  // Fixed uniform dimensions & 2x Retina scale (optimized for Discord mobile display)
  const baseWidth = 500;
  const scale = 2;
  const padX = 6;
  const hasPodium = count >= 3;
  const topPad = hasPodium ? 14 : 8;
  const bottomPad = 8;
  const podiumH = hasPodium ? 186 : 0;
  const podiumMarginBottom = hasPodium ? 8 : 0;

  const rowCount = hasPodium ? count - 3 : count;
  const rowH = 44;
  const rowGap = 4;
  const rowsSectionH = rowCount > 0 ? (rowCount * rowH + (rowCount - 1) * rowGap) : 0;

  // Determine overall base height (pure leaderboard: no top title banner, no outer borders)
  let baseHeight;
  if (count === 0) {
    baseHeight = topPad + 140 + bottomPad; // Empty state height
  } else {
    baseHeight = topPad + (hasPodium ? podiumH + podiumMarginBottom : 0) + rowsSectionH + bottomPad;
  }

  const canvas = createCanvas(Math.round(baseWidth * scale), Math.round(baseHeight * scale));
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  // 1. Transparent Rounded Card Background (Seamless, no outer borders)
  const cardRadius = 14;
  ctx.save();
  roundRect(ctx, 0, 0, baseWidth, baseHeight, cardRadius);
  ctx.clip();

  const bgGrad = ctx.createLinearGradient(0, 0, baseWidth, baseHeight);
  bgGrad.addColorStop(0, '#070A0F');
  bgGrad.addColorStop(0.5, '#0B1017');
  bgGrad.addColorStop(1, '#0F151F');
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, baseWidth, baseHeight);
  ctx.restore();

  // Empty State Handling
  if (count === 0) {
    const emptyBoxY = topPad + 10;
    const emptyBoxH = 120;
    const emptyBoxW = baseWidth - padX * 2;

    roundRect(ctx, padX, emptyBoxY, emptyBoxW, emptyBoxH, 14);
    ctx.fillStyle = 'rgba(11, 17, 26, 0.7)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#64748B';
    ctx.font = `bold 15px ${boldFontStack}`;
    ctx.fillText('NO LEADERBOARD STANDINGS RECORDED YET', baseWidth / 2, emptyBoxY + 50);

    ctx.fillStyle = '#475569';
    ctx.font = `12px ${fontStack}`;
    ctx.fillText('Standings will automatically compute upon user server activities.', baseWidth / 2, emptyBoxY + 75);

    return canvas.encode('png');
  }

  let currentY = topPad;

  // 4. Top 3 Tournament Podium Section
  if (hasPodium) {
    const podiumGap = 8;
    const podiumCardW = (baseWidth - padX * 2 - podiumGap * 2) / 3;

    // Podium order: [ #2 Silver on Left, #1 Champion in Center, #3 Bronze on Right ]
    const podiumList = [
      {
        rank: 2,
        label: '#2',
        defaultColor: '#CBD5E1',
        item: slicedData[1],
        avatarImg: avatarImgs[1],
        isCenter: false
      },
      {
        rank: 1,
        label: '#1',
        defaultColor: '#FFD700',
        item: slicedData[0],
        avatarImg: avatarImgs[0],
        isCenter: true
      },
      {
        rank: 3,
        label: '#3',
        defaultColor: '#CD7F32',
        item: slicedData[2],
        avatarImg: avatarImgs[2],
        isCenter: false
      }
    ];

    podiumList.forEach((podium, idx) => {
      const { label, defaultColor, item, avatarImg, isCenter } = podium;
      const cardX = padX + idx * (podiumCardW + podiumGap);
      const cardY = isCenter ? currentY : currentY + 8;
      const cardH = isCenter ? podiumH : podiumH - 8;

      // Dynamic color adoption: prioritize avatar dominant color, fallback to role color or gold/silver/bronze
      const dominantColor = extractDominantColor(avatarImg);
      const userColor = dominantColor || item.roleColor || defaultColor;

      // Card Background with dynamic user tint
      roundRect(ctx, cardX, cardY, podiumCardW, cardH, 14);
      const cardBgGrad = ctx.createLinearGradient(cardX, cardY, cardX, cardY + cardH);
      cardBgGrad.addColorStop(0, hexToRgba(userColor, isCenter ? 0.22 : 0.1));
      cardBgGrad.addColorStop(1, '#090D14');
      ctx.fillStyle = cardBgGrad;
      ctx.fill();

      // Card Border with glow on #1
      ctx.save();
      if (isCenter) {
        ctx.shadowColor = hexToRgba(userColor, 0.45);
        ctx.shadowBlur = 12;
      }
      roundRect(ctx, cardX, cardY, podiumCardW, cardH, 14);
      ctx.strokeStyle = hexToRgba(userColor, isCenter ? 0.9 : 0.45);
      ctx.lineWidth = isCenter ? 2.5 : 1.5;
      ctx.stroke();
      ctx.restore();

      // Streamlined Rank Badge (#1, #2, #3) centered on top border
      const badgeW = isCenter ? 60 : 54;
      const badgeH = 20;
      const badgeX = cardX + (podiumCardW - badgeW) / 2;
      const badgeY = cardY - 10;

      roundRect(ctx, badgeX, badgeY, badgeW, badgeH, 10);
      ctx.fillStyle = userColor;
      ctx.fill();
      ctx.strokeStyle = '#080B10';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.font = `bold ${isCenter ? 13 : 11}px ${boldFontStack}`;
      ctx.fillStyle = '#080B10';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, badgeX + badgeW / 2, badgeY + badgeH / 2);

      // Large Avatar Portrait (Proportionally filling card width)
      const avatarD = isCenter ? 70 : 60;
      const avatarR = avatarD / 2;
      const avatarCenterX = cardX + podiumCardW / 2;
      const avatarCenterY = cardY + (isCenter ? 54 : 48);

      ctx.save();
      ctx.beginPath();
      ctx.arc(avatarCenterX, avatarCenterY, avatarR, 0, Math.PI * 2);
      ctx.closePath();
      ctx.clip();

      if (avatarImg) {
        ctx.drawImage(avatarImg, avatarCenterX - avatarR, avatarCenterY - avatarR, avatarD, avatarD);
      } else {
        ctx.fillStyle = '#1E293B';
        ctx.fillRect(avatarCenterX - avatarR, avatarCenterY - avatarR, avatarD, avatarD);
        ctx.font = `bold ${isCenter ? 28 : 24}px ${boldFontStack}`;
        ctx.fillStyle = userColor;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(safeFirstChar(item.displayName), avatarCenterX, avatarCenterY);
      }
      ctx.restore();

      // Glowing Avatar Ring
      ctx.save();
      ctx.beginPath();
      ctx.arc(avatarCenterX, avatarCenterY, avatarR, 0, Math.PI * 2);
      ctx.strokeStyle = userColor;
      ctx.lineWidth = isCenter ? 2.5 : 1.5;
      ctx.stroke();
      ctx.restore();

      // Display Name Only (Server nickname) with auto-scaling to eliminate truncation/overflow
      const nameY = cardY + (isCenter ? 106 : 94);
      const maxNameWidth = podiumCardW - 12;
      const rawName = normalizeDisplayName(item.displayName || 'Unknown');

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#FFFFFF';
      drawFittedText(ctx, rawName, avatarCenterX, nameY, maxNameWidth, isCenter ? 16 : 14, 11, true);

      // Highlighted Value Capsule Pill
      const valText = formatLeaderboardValue(item, theme, currencyName);
      ctx.font = `bold ${isCenter ? 12 : 11}px ${boldFontStack}`;
      const valPillW = Math.min(podiumCardW - 12, Math.max(92, ctx.measureText(valText).width + 16));
      const valPillH = isCenter ? 28 : 25;
      const valPillX = cardX + (podiumCardW - valPillW) / 2;
      const valPillY = cardY + cardH - valPillH - (isCenter ? 10 : 8);

      roundRect(ctx, valPillX, valPillY, valPillW, valPillH, 7);
      ctx.fillStyle = hexToRgba(userColor, 0.18);
      ctx.fill();
      ctx.strokeStyle = hexToRgba(userColor, 0.45);
      ctx.lineWidth = 1;
      ctx.stroke();

      const scoreTextColor = boostColorLuminance(userColor, 0.76);
      ctx.fillStyle = scoreTextColor;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(valText, valPillX + valPillW / 2, valPillY + valPillH / 2);
    });

    currentY += podiumH + podiumMarginBottom;
  }

  // 5. Ranks 4 Through 10 Stacked Rows (High-Legibility Mobile Format)
  const listData = hasPodium ? slicedData.slice(3) : slicedData;
  const listStartRank = hasPodium ? 4 : 1;

  if (listData.length > 0) {
    const rowW = baseWidth - padX * 2;

    listData.forEach((item, idx) => {
      const rank = listStartRank + idx;
      const rankStr = String(rank).padStart(2, '0');
      const avatarImg = avatarImgs[hasPodium ? idx + 3 : idx];
      const curY = currentY + idx * (rowH + rowGap);

      // Dynamic color adoption: prioritize avatar dominant color, fallback to role color or theme color
      const dominantColor = extractDominantColor(avatarImg);
      const userColor = dominantColor || item.roleColor || theme.themeColor;

      // Row container with subtle dynamic tint
      roundRect(ctx, padX, curY, rowW, rowH, 10);
      ctx.fillStyle = 'rgba(11, 17, 26, 0.75)';
      ctx.fill();
      ctx.strokeStyle = hexToRgba(userColor, 0.25);
      ctx.lineWidth = 1;
      ctx.stroke();

      // Rank Pill Badge on Left
      const rankPillW = 34;
      const rankPillH = 26;
      const rankPillX = padX + 6;
      const rankPillY = curY + (rowH - rankPillH) / 2;

      roundRect(ctx, rankPillX, rankPillY, rankPillW, rankPillH, 5);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.font = `bold 13px ${boldFontStack}`;
      ctx.fillStyle = '#94A3B8';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(rankStr, rankPillX + rankPillW / 2, rankPillY + rankPillH / 2);

      // Scaled Circular User Avatar (32px)
      const avatarD = 32;
      const avatarR = avatarD / 2;
      const avatarCenterX = rankPillX + rankPillW + 6 + avatarR;
      const avatarCenterY = curY + rowH / 2;

      ctx.save();
      ctx.beginPath();
      ctx.arc(avatarCenterX, avatarCenterY, avatarR, 0, Math.PI * 2);
      ctx.clip();

      if (avatarImg) {
        ctx.drawImage(avatarImg, avatarCenterX - avatarR, avatarCenterY - avatarR, avatarD, avatarD);
      } else {
        ctx.fillStyle = '#1E293B';
        ctx.fillRect(avatarCenterX - avatarR, avatarCenterY - avatarR, avatarD, avatarD);
        ctx.font = `bold 14px ${boldFontStack}`;
        ctx.fillStyle = userColor;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(safeFirstChar(item.displayName), avatarCenterX, avatarCenterY);
      }
      ctx.restore();

      // Avatar Border Ring
      ctx.beginPath();
      ctx.arc(avatarCenterX, avatarCenterY, avatarR, 0, Math.PI * 2);
      ctx.strokeStyle = hexToRgba(userColor, 0.6);
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // Right-Aligned Metric Capsule
      const valText = formatLeaderboardValue(item, theme, currencyName);
      ctx.font = `bold 12px ${boldFontStack}`;
      const measuredValW = ctx.measureText(valText).width;
      const scoreBadgeW = Math.max(88, measuredValW + 18);
      const scoreBadgeH = 26;
      const scoreBadgeX = padX + rowW - scoreBadgeW - 6;
      const scoreBadgeY = curY + (rowH - scoreBadgeH) / 2;

      roundRect(ctx, scoreBadgeX, scoreBadgeY, scoreBadgeW, scoreBadgeH, 6);
      ctx.fillStyle = hexToRgba(userColor, 0.15);
      ctx.fill();
      ctx.strokeStyle = hexToRgba(userColor, 0.35);
      ctx.lineWidth = 1;
      ctx.stroke();

      const scoreTextColor = boostColorLuminance(userColor, 0.76);
      ctx.fillStyle = scoreTextColor;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(valText, scoreBadgeX + scoreBadgeW / 2, scoreBadgeY + scoreBadgeH / 2);

      // Server Display Name: clean scale down and "..." if way too long
      const nameStartX = avatarCenterX + avatarR + 10;
      const maxNameWidth = scoreBadgeX - nameStartX - 8;
      const rawName = normalizeDisplayName(item.displayName || 'Unknown');

      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#FFFFFF';
      drawFittedText(ctx, rawName, nameStartX, curY + rowH / 2, maxNameWidth, 14, 11, true);
    });
  }

  const buffer = await canvas.encode('png');
  const durationMs = Math.round(performance.now() - renderStart);
  if (durationMs > 500) {
    logger.warn('RENDER', `Slow leaderboard card rendered in ${durationMs}ms`, { category, count, durationMs });
  } else {
    logger.info('RENDER', `Leaderboard card rendered in ${durationMs}ms`, { category, count, durationMs });
  }

  return buffer;
}
