import assert from 'node:assert/strict';
import { readdirSync, writeFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Telegram } from 'telegraf';
import { topicAlias } from '../zalo/topic-alias.js';

const dir = mkdtempSync(join(tmpdir(), 'topic-alias-'));
Object.assign(process.env, {
  TG_TOKEN: 'mock', TG_GROUP_ID: '-1001234', TG_ALLOWED_PRIVATE_USER_IDS: '42',
  DATA_DIR: dir, SYNC_TOPIC_ALIAS: '1',
});
const keyFile = join(dir, 'test.key');
writeFileSync(keyFile, 'a'.repeat(64));
process.env.K70_CONTACT_KEY_FILE = keyFile;
const queue = join(dir, 'contact-names');
const jobs = () => readdirSync(queue);
let phoneNumber = '+84 912-345-678';
const { tgBot } = await import('./bot.js');
const { setupTelegramHandler } = await import('./handler.js');
const { store } = await import('../store.js');
const title = '1 - QUẦY THUỐC SỐ 23 LÊ THỊ AN - thị trấn An Bình - sang';
const short = title.replace('thị trấn ', '');
assert.equal(topicAlias(title), short);
assert.equal(topicAlias('👤 Cửa hàng A'), 'Cửa hàng A');
assert.equal(topicAlias('a'.repeat(50)), 'a'.repeat(50));
assert.equal(topicAlias('Văn'.normalize('NFD')), 'Văn');
for (const input of ['👩‍🔬'.repeat(24), 'Tên rất dài '.repeat(8) + ' - 0912345678', 'x'.repeat(115)]) {
  const result = topicAlias(input);
  assert(result.length <= 50 && !/[\uD800-\uDFFF]/u.test(result));
  if (input.endsWith('5678')) assert(result.endsWith('0912345678'));
}
const replies: string[] = [], edits: string[] = [];
let editError = '', alias = 'old', fail = false, writes = 0, blocked = 0, friend = 0;
const uid = '123456789123456789';
const api = {
  getOwnId: () => 'self',
  getUserInfo: async () => ({ changed_profiles: {
    [uid + '_0']: { userId: uid, phoneNumber, isValid: 1, isBlocked: blocked, isFr: friend },
  }}),
  getAliasList: async (_count: number, page: number) => ({items: page === 1
    ? Array.from({length: 200}, (_, i) => ({userId: String(i), alias: 'other'}))
    : [{ userId: uid, alias }]}),
  changeFriendAlias: async (target: string, id: string) => {
    assert.equal(id, uid);
    if (fail) throw new Error('mock failure');
    alias = target;
    writes++;
  },
};
const bot = { id: 100, username: 'example_bot', first_name: 'Mock', is_bot: true } as const;
tgBot.botInfo = { ...bot, can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false };
Object.assign(Telegram.prototype, {
  async callApi(method: string, payload: {text: string; name: string}) {
    if (method === 'sendMessage') replies.push(payload.text);
    else if (method === 'editForumTopic') {
      edits.push(payload.name);
      if (editError) throw new Error(editError);
    } else throw new Error('unexpected method ' + method);
    return true;
  },
});
tgBot.catch(e => { throw e; });
setupTelegramHandler(api, async () => {});
store.set({topicId: 7, zaloId: uid, type: 0, name: 'Old'});
store.set({topicId: 8, zaloId: 'group', type: 1, name: 'Group'});
async function command(name: string, topic = 7, sender = 42, suffix = '@example_bot') {
  const cmd = '/set_topic_name' + suffix;
  await tgBot.handleUpdate({ update_id: 1, message: {
    message_id: 5, date: 1, message_thread_id: topic, is_topic_message: true,
    chat: { id: -1001234, type: 'supergroup', title: 'Test' },
    from: { id: sender, is_bot: false, first_name: 'Test' }, text: cmd + ' ' + name,
    entities: [{type: 'bot_command', offset: 0, length: cmd.length}],
  }});
  return replies.at(-1)!;
}
try {
  assert.match(await command(title), /rút gọn[\s\S]*Danh bạ K70 Pro/);
  const [first] = jobs();
  assert.match(first!, /^7-[0-9a-f]{32}\.json$/);
  const job = JSON.parse(readFileSync(join(queue, first!), 'utf8'));
  assert.equal(job.name, title);
  assert.equal(job.uid, uid);
  assert.equal(job.tag, '0a3b33992b118abd2ae6ccc33e6e1800927bd58f62738b515c5d111d9eed5103');
  assert.deepEqual(Object.keys(job).sort(), ['at', 'name', 'tag', 'uid']);
  assert.equal(edits[0], '👤 ' + title);
  assert.equal(alias, short);
  assert.equal(store.getDmNameOverride(uid), title);
  assert.equal(JSON.parse(readFileSync(join(dir, 'topic-alias-history.jsonl'),'utf8')).old, 'old');
  editError = '400 TOPIC_NOT_MODIFIED';
  await command(title);
  assert.equal(writes, 1);
  assert.equal(jobs().length, 1);
  const [second] = jobs();
  assert.notEqual(first, second);
  editError = 'access denied';
  assert.match(await command('Denied'), /Chưa cập nhật/);
  assert.equal(store.getDmNameOverride(uid), title);
  editError = '';
  await command('Group new', 8);
  assert.equal(edits.at(-1), '👥 Group new');
  assert.match(await command('No', 7, 22), /chưa được phép/);
  assert.deepEqual(jobs(), [second]);
  blocked = 1;
  assert.match(await command('Blocked'), /Chưa xác nhận/);
  assert.deepEqual(jobs(), []);
  blocked = 0;
  fail = true;
  assert.match(await command('A & B'), /thử lại/);
  assert.equal(writes, 1);
  assert.deepEqual(jobs(), []);
  fail = false;
  friend = 1;
  editError = 'TOPIC_NOT_MODIFIED';
  assert.match(await command('A & B', 7, 42, ''), /A &amp; B/);
  assert.equal(alias, 'A & B');
  assert.equal(writes, 2);
  editError = '';
  await Promise.all([command('First'),command('Last')]);
  assert.equal(alias, 'Last');
  assert.equal(jobs().length, 1);
  assert.equal(JSON.parse(readFileSync(join(queue, jobs()[0]!), 'utf8')).name, 'Last');
  phoneNumber = '';
  assert.match(await command('Last'), /Bỏ qua danh bạ/);
  assert.deepEqual(jobs(), []);
  phoneNumber = '0912345678';
  process.env.K70_CONTACT_KEY_FILE = join(dir, 'missing.key');
  assert.match(await command('Last'), /✅ Tên gợi nhớ Zalo[\s\S]*Chưa xếp hàng/);
  assert.deepEqual(jobs(), []);
  delete process.env.K70_CONTACT_KEY_FILE;
  assert.doesNotMatch(await command('Last'), /Danh bạ/);
  assert.deepEqual(jobs(), []);
  store.set({topicId: 9, zaloId: uid, type: 0, name: 'Duplicate'});
  assert.match(await command('Skip', 9), /không rõ ràng/);
  assert.equal(writes, 4);
  console.log('Topic alias integration tests passed');
} finally {
  rmSync(dir, {recursive: true, force: true});
}
