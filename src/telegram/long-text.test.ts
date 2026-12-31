import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Telegram } from 'telegraf';

const dir = mkdtempSync(join(tmpdir(), 'long-text-'));
Object.assign(process.env, { TG_TOKEN: 'mock', TG_GROUP_ID: '-1001234', DATA_DIR: dir });
const { tgBot } = await import('./bot.js');
const { setupTelegramHandler } = await import('./handler.js');
const { store, sentMsgStore, msgStore } = await import('../store.js');
const events: string[] = [];
const notices: string[] = [];
const source = join(dir, 'mock.pdf');
Object.assign(Telegram.prototype, {
  async callApi(method: string, data: {text: string}) {
    assert.equal(method, 'sendMessage');
    notices.push(data.text);
    return true;
  },
  async getFileLink(id: string) {
    events.push('download ' + id);
    writeFileSync(source, 'test');
    return pathToFileURL(source);
  },
});
tgBot.botInfo = { id: 100, username: 'example_bot', first_name: 'Mock', is_bot: true,
  can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false };
tgBot.catch(e => { throw e; });
let release!: () => void;
let started!: () => void;
const blocked = new Promise<void>(resolve => { release = resolve; });
const last = new Promise<void>(resolve => { started = resolve; });
const text = 'a'.repeat(2000) + 'b'.repeat(866);
const parts: string[] = [];
let seq = 300;
setupTelegramHandler({
  getOwnId: () => 'self',
  async sendMessage(payload: {msg: string; attachments?: unknown}, uid: string) {
    if (payload.attachments) {
      events.push('upload ' + uid);
      return {attachment: [{ msgId: ++seq }]};
    }
    parts.push(payload.msg);
    if (payload.msg.startsWith('b')) {
      if (uid === '7') { started(); await blocked; }
      if (uid === '9') throw new Error('timeout');
      if (uid === '10') return {message: null};
    }
    events.push('ack ' + uid);
    return {message: {msgId: ++seq}};
  }
}, async () => {});
for (const topicId of [7,8,9,10]) store.set({topicId, zaloId: String(topicId), type: 0, name: 'Test'});
function update(topic: number, id: number, body?: string) {
  return tgBot.handleUpdate({ update_id: id, message: {
    message_id: id, date: 1, message_thread_id: topic, is_topic_message: true,
    chat: { id: -1001234, type: 'supergroup', title: 'Test' },
    from: { id: 42, is_bot: false, first_name: 'Test' },
    ...(body ? {text: body} : {document: {file_id: String(id), file_unique_id: String(id), file_name: 'mock.pdf'}}),
  }});
}
try {
  const task = update(7, 1, text);
  await last;
  const file = update(7, 2);
  await update(8, 3, 'other');
  try { assert.deepEqual(events, ['ack 7', 'ack 8']); } finally { release(); }
  await Promise.all([task, file]);
  assert.deepEqual(events, ['ack 7','ack 8','ack 7','download 2','upload 7']);
  assert.equal(parts.slice(0, 2).join(''), text);
  for (const id of ['301','303']) assert.equal(sentMsgStore.getByZaloMsgId(id), 1);
  assert.equal(msgStore.getQuote(1)?.msgId, '301');
  await Promise.all([update(7, 1, text), update(7, 2)]);
  assert.equal(events.length, 5);
  await Promise.all([update(9, 4, text), update(9, 5)]);
  await update(10, 6, text);
  await update(10, 7);
  assert.equal(events.filter(e => e.startsWith('download')).length, 1);
  assert.equal(notices.filter(n => n.includes('Chưa gửi tệp')).length, 2);
  await update(10, 8);
  assert.equal(events.at(-1), 'upload 10');
  console.log('PASS: delayed final chunk, concurrent topic, echo IDs, replay, timeout, missing ACK, manual recovery');
} finally {
  rmSync(dir, {recursive: true, force: true});
}
