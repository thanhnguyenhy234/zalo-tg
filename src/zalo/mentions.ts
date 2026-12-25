import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { TopicEntry } from '../store.js';
import type { ZaloTMention } from './types.js';

interface MentionAccount {
  groupId: number;
  getTopicByZalo(uid: string, type: 0): number | undefined;
  getEntryByTopic(topicId: number): TopicEntry | undefined;
  namesForUid(uid: string): (string | undefined)[];
  isDeleted?(channel: string, topicId: number): boolean;
}

// Optional local tombstones. No Telegram calls, creation or changes to topics.json.
export function isDeletedTopic(channel: string, topicId: number): boolean {
  try {
    const path = join(homedir(), '.local/share/zalo-topics/deleted-topics.json');
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return String(data.channel) === channel && (!Array.isArray(data.ids) || data.ids.includes(topicId));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function userLink(account: MentionAccount, uid: string, name: string): string | undefined {
  const channel = /^-100([1-9]\d*)$/.exec(String(account.groupId))?.[1];
  if (!channel || !Number.isSafeInteger(account.groupId) || typeof uid !== 'string' || !/^[1-9]\d*$/.test(uid)) return;
  const id = account.getTopicByZalo(uid, 0);
  if (id === undefined || !Number.isSafeInteger(id) || id <= 1) return;
  const entry = account.getEntryByTopic(id);
  if (!entry || entry.topicId !== id || entry.type !== 0 || entry.zaloId !== uid) return;
  // Names only validate this exact UID. Never reverse-lookup a name or strip accents.
  const names = [entry.name, ...account.namesForUid(uid)];
  if (!names.some(n => typeof n === 'string' && n.trim().normalize() === name.normalize())) return;
  if (account.isDeleted?.(channel, id)) return;
  return `https://t.me/c/${channel}/${id}`;
}

/** Zalo offsets index the original UTF-16 string, before HTML escaping or trimming. */
export function resolveMentions(text: string, mentions: readonly ZaloTMention[] | undefined, account: MentionAccount) {
  if (!Array.isArray(mentions)) return [];
  const spans = mentions.filter(m => m && Number.isSafeInteger(m.pos) && Number.isSafeInteger(m.len)
    && m.pos >= 0 && m.len > 1 && m.pos + m.len <= text.length).sort((a, b) => a.pos - b.pos);
  let previousEnd = 0;
  return spans.flatMap((m, i) => {
    const { pos, len, type, uid } = m;
    const end = pos + len;
    // Drop both sides of an ambiguous overlap, including conflicting UIDs at one offset.
    const overlaps = pos < previousEnd || spans[i + 1]?.pos < end;
    previousEnd = Math.max(previousEnd, end);
    if (overlaps || text[pos] !== '@' || /[\p{L}\p{M}\p{N}_@]$/u.test(text.slice(0, pos))
      || /^[\p{L}\p{M}\p{N}_]/u.test(text.slice(end))) return [];
    const name = text.slice(pos + 1, end);
    if (!name || name !== name.trim() || /[@\r\n]/.test(name)) return [];
    return [{ pos, len, href: type === 0 ? userLink(account, uid, name) : undefined }];
  });
}
