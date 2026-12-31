import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { GetAliasListResponse, UserInfoResponse } from 'zca-js';

const limit = 50;
const graphemes = new Intl.Segmenter('vi', { granularity: 'grapheme' });

// Keep short names intact. Prefer removing generic address labels to losing
// the pharmacy number, locality, or a short note at the end of the title.
export function topicAlias(title: string): string {
  let name = title.normalize('NFC').replace(/^👤\s*/u, '').replace(/\s+/gu, ' ').trim();
  if (name.length <= limit) return name;

  const rules: [RegExp, string][] = [
    [/(?<![\p{L}\p{N}])(?:thị trấn|thành phố|thị xã|phường|huyện|tỉnh|xã|quận) (?=\p{L}|\d)/giu, ''],
    [/(?<![\p{L}\p{N}])quầy thuốc(?= |$)/giu, 'QT'],
    [/(?<![\p{L}\p{N}])nhà thuốc(?= |$)/giu, 'NT'],
    [/(?<![\p{L}\p{N}])công ty trách nhiệm hữu hạn(?= |$)/giu, 'Cty TNHH'],
    [/(?<![\p{L}\p{N}])công ty(?= |$)/giu, 'Cty'],
    [/(?<![\p{L}\p{N}])số (?=\d)/giu, ''],
    [/ - /gu, '-'],
  ];
  for (const [pattern, replacement] of rules) {
    name = name.replace(pattern, replacement).trim();
    if (name.length <= limit) return name;
  }

  // Keep both ends, including a trailing phone number, without splitting emoji.
  const parts = Array.from(graphemes.segment(name), p => p.segment);
  let tail = '', head = '';
  while (parts.length && tail.length + parts.at(-1)!.length <= 16) tail = parts.pop()! + tail;
  const boundary = tail.search(/[ ,\-]/u);
  if (boundary > 0 && boundary <= 6 && !/^\d/.test(tail)) tail = tail.slice(boundary);
  for (const part of parts) {
    if (head.length + part.length + 1 + tail.length > limit) break;
    head += part;
  }
  const lastSpace = head.lastIndexOf(' ');
  if (lastSpace > 0 && head.length - lastSpace <= 5) head = head.slice(0, lastSpace);
  return head.trimEnd() + '…' + tail.trimStart();
}

type AliasApi = {
  getOwnId(): string;
  getUserInfo(uid: string): Promise<UserInfoResponse>;
  getAliasList(count: number, page: number): Promise<GetAliasListResponse>;
  changeFriendAlias(name: string, uid: string): Promise<unknown>;
};

async function readAlias(api: AliasApi, uid: string): Promise<string | null> {
  for (let page = 1; page <= 50; page++) {
    const { items } = await api.getAliasList(200, page);
    const item = items.find(x => x.userId === uid);
    if (item) return item.alias;
    if (items.length < 200) return null;
  }
  throw new Error('Incomplete alias list');
}

export async function syncTopicAlias(api: AliasApi, dir: string, topic: number,
                                     uid: string, title: string, stillCurrent: () => boolean) {
  const target = topicAlias(title);
  if (!target || target === '…' || target === uid || target === 'Zalo ' + uid || uid === api.getOwnId())
    throw new Error('Invalid contact or name');
  const result = await api.getUserInfo(uid);
  const profile = Object.values(result.changed_profiles).find(p => p.userId === uid);
  if (!profile || profile.isValid !== 1 || profile.isBlocked !== 0)
    throw new Error('Unavailable contact');

  const old = await readAlias(api, uid);
  if (old === target) return { alias: target, phone: profile.phoneNumber };
  const audit = { at: Date.now(), owner: api.getOwnId(), topic, uid, old, target };
  await appendFile(join(dir, 'topic-alias-history.jsonl'), JSON.stringify(audit) + '\n',
    { mode: 0o600, flush: true });
  if (!stillCurrent()) throw new Error('Mapping changed');
  await api.changeFriendAlias(target, uid);
  for (const ms of [500, 1500]) {
    await delay(ms);
    if (await readAlias(api, uid) === target) return { alias: target, phone: profile.phoneNumber };
  }
  throw new Error('Alias not confirmed');
}
