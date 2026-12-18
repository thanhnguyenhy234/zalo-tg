// Bulk sync for the primary Pi instance. Use the same formatter as /set_topic_name.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { topicAlias } from '../dist/zalo/topic-alias.js';

process.umask(0o077);
const dir = join(homedir(), '.local/share/zalo-topic-sync');
const read = file => JSON.parse(fs.readFileSync(join(dir, file)));
const { connect, readAliases } = await import(pathToFileURL(join(dir, 'contacts.mjs')));
const mode = process.argv[2] ?? 'preview';
if (!['preview', 'apply'].includes(mode) || process.argv.length > 3) throw Error('Expected preview or apply');

async function run() {
  execFileSync('python3', ['read_topics.py'], {cwd: dir, timeout: 200000, stdio: 'inherit'});
  const tg = read('zalo-tg.tg.json');
  const { owner, group } = read('initial.plan.json');
  const api = await connect('zalo-tg');
  if (tg.group !== group || api.getOwnId() !== owner) throw Error('Wrong account');
  const candidates = tg.rows.filter(t => t.valid && t.uid !== owner && t.title && !t.title.startsWith('👥'));
  const people = new Map();
  for (let i = 0; i < candidates.length; i += 40) {
    const ids = candidates.slice(i, i + 40).map(t => t.uid);
    const profiles = (await api.getUserInfo(ids)).changed_profiles;
    for (const p of Object.values(profiles)) {
      if (!ids.includes(p.userId) || people.has(p.userId)) throw Error('Ambiguous contact');
      people.set(p.userId, p);
    }
    await sleep(300);
  }
  const aliases = await readAliases(api);
  const list = [];
  let same = 0;
  for (const { uid, title, id: topic } of candidates) {
    const p = people.get(uid);
    if (!p || p.isValid !== 1 || p.isBlocked !== 0 || ![0, 1].includes(p.isFr)) continue;
    const full = title.replace(/^👤\s*/u, '').normalize('NFC').trim();
    if (!/\p{L}/u.test(full) || /^(?:zalo|topic|user|uid|unknown)[ #:_-]*\d*$/iu.test(full) ||
        /[\p{Cc}\p{Cs}]|(?:\.\.\.|…)$/u.test(full)) continue;
    const target = topicAlias(full);
    if (!target || target === '…' || target.length > 50) continue;
    const old = aliases.get(uid) ?? null;
    const current = (old || p.displayName || p.zaloName || '').normalize('NFC').trim();
    if (current === target) { same++; continue; }
    list.push({topic, uid, full, target, old, previousDisplay: p.displayName});
  }
  console.log({mode, same, pending: list.length, shortened: list.filter(x => x.full !== x.target).length,
    skipped: tg.rows.length - same - list.length});
  const snapshot = JSON.stringify({owner, group, list});
  if (mode === 'preview') {
    fs.writeFileSync(join(dir, 'next-preview.json'), snapshot, {mode: 0o600});
    return;
  }
  if (!list.length) return;
  if (fs.readFileSync(join(dir, 'next-preview.json'), 'utf8') !== snapshot)
    throw Error('Source changed. Run preview again.');
  const path = join(dir, 'backup-' + Date.now());
  fs.writeFileSync(path + '.json', snapshot, {flag:'wx', flush:true});
  const log = (topic, state) => fs.appendFileSync(path + '.jsonl',
    JSON.stringify({topic, state, at:Date.now()}) + '\n', {flush:true});
  for (let i = 0; i < list.length; i += 20) {
    const batch = list.slice(i, i + 20);
    const current = await readAliases(api);
    const db = JSON.parse(fs.readFileSync(join(homedir(), '.local/share/zalo-tg/data/topics.json')));
    for (const {uid, topic, old, target} of batch) {
      if ((current.get(uid) ?? null) !== old || db.topics[topic]?.type !== 0 ||
          db.topics[topic]?.zaloId !== uid || db.zaloIndex['0:' + uid] !== topic)
        throw Error('Contact changed. Refresh preview.');
      log(topic, 'starting');
      await api.changeFriendAlias(target, uid);
      log(topic, 'accepted');
      await sleep(1500);
    }
    const after = await readAliases(api);
    if (!batch.every(x => after.get(x.uid) === x.target)) throw Error('Verification failed');
    console.log({verified: i + batch.length});
  }
}
run().catch(e => {
  console.error('Sync stopped', e.name, e.code ?? '', e.stack?.split('\n').find(l => l.includes('sync-topic-aliases.mjs:')));
  process.exitCode = 1;
});
