import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Only the primary bridge has this setting. Use unique receipts so that a delayed
// phone acknowledgement cannot remove a later command, even for the same title.
export function clearContactName(dir: string, topic: number): void {
  if (!process.env.K70_CONTACT_KEY_FILE) return;
  const queue = join(dir, 'contact-names');
  mkdirSync(queue, { recursive: true, mode: 0o700 });
  for (const file of readdirSync(queue)) {
    if (file.startsWith(topic + '-') && file.endsWith('.json')) rmSync(join(queue, file), {force: true});
  }
}

export function queueContactName(dir: string, topic: number, uid: string, name: string, phone: string): string {
  const keyFile = process.env.K70_CONTACT_KEY_FILE;
  if (!keyFile) return '';
  const number = (phone || '').replace(/[ .()-]/g, '').replace(/^\+?84/, '0');
  if (!/^0[35789][0-9]{8}$/.test(number))
    return '\nℹ️ Bỏ qua danh bạ vì Zalo không cung cấp số di động hợp lệ.';
  const key = readFileSync(keyFile, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid pairing');
  const tag = createHmac('sha256', key).update('contacts-v1:' + number).digest('hex');
  const job = topic + '-' + randomBytes(16).toString('hex');
  const path = join(dir, 'contact-names', job + '.json');
  writeFileSync(path + '.tmp', JSON.stringify({ uid, name, tag, at: Date.now() }),
    { mode: 0o600, flag: 'wx', flush: true });
  renameSync(path + '.tmp', path);
  return '\n⏳ Danh bạ K70 Pro · Đã xếp hàng, chỉ đổi khi khớp duy nhất một liên hệ.';
}
