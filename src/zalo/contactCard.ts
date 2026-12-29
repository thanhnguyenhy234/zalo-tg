import { escapeHtml, truncate } from '../utils/format.js';
import type { ZaloMediaContent } from './types.js';

/** Only use a number explicitly shared in the card. params and gUid are Zalo IDs. */
export function sharedPhone(media: ZaloMediaContent): string | undefined {
  let phone: unknown = media.phone;
  if (!phone && media.description) {
    try {
      phone = JSON.parse(media.description)?.phone;
    } catch {
      return undefined;
    }
  }
  if (typeof phone !== 'string') return undefined;
  const compact = phone.replace(/[ ().-]/g, '');
  return /^\+?[0-9]{7,15}$/.test(compact) ? compact : undefined;
}

/** chat.recommended also carries ordinary URLs and missed calls. */
export function formatRecommendedContact(media: ZaloMediaContent): string | undefined {
  if (media.action !== 'recommened.user' && media.action !== 'recommended.user') return undefined;
  const name = typeof media.title === 'string' ? media.title.trim() : '';
  const phone = sharedPhone(media);
  return [
    '👤 <b>Danh thiếp</b>',
    ...(name ? ['Tên: <b>' + escapeHtml(truncate(name, 256)) + '</b>'] : []),
    phone ? 'SĐT: ' + phone : 'Không có số điện thoại trong danh thiếp',
  ].join('\n');
}
