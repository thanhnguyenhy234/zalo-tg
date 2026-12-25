import assert from 'node:assert/strict';
import { applyZaloMarkupHtml, bridgePresentation } from '../utils/format.js';
import type { TopicEntry } from '../store.js';
import type { ZaloTMention } from './types.js';
import { isDeletedTopic, resolveMentions } from './mentions.js';

// Same visible name on two DMs, same UID on two accounts. No API or disk data.
const uid = '90071992547409931';
const mention: ZaloTMention = { uid, pos: 0, len: 7, type: 0 };
const account = {
  groupId: -100123456,
  getTopicByZalo(id: string, type: 0) {
    assert.equal(type, 0);
    return id === uid ? 471 : id === '42' ? 472 : undefined;
  },
  getEntryByTopic(topicId: number) {
    return { topicId, type: 0 as const, zaloId: topicId === 471 ? uid : '42', name: 'Yen Le' };
  },
  namesForUid: (id: string) => id === uid ? ['Yến Lê', 'A<&>'] : [],
};
function render(body: string, spans?: ZaloTMention[], source = account) {
  return applyZaloMarkupHtml(body, resolveMentions(body, spans, source));
}
const link = '<a href="https://t.me/c/123456/471"><b>@Yen Le</b></a>';
const body = '  🐈 <&> @Yen Le!';
const span = { ...mention, pos: body.indexOf('@') };
const html = render(body, [span]);
assert.equal(html, `  🐈 &lt;&amp;&gt; ${link}!`);
const group = bridgePresentation(true, false, 'A&B');
assert.equal(group.text(html), `<b>A&amp;B:</b>\n${html}`);
assert.equal(group.media(html.trim()), `<b>A&amp;B</b>\n${html.trim()}`);
assert.equal(render('@Yen Le @Yen Le', [{ ...mention, uid: '42', pos: 8 }, mention]), `${link} ${link.replace('/471', '/472')}`);
assert.equal(render('@Yen Le', [mention], { ...account, groupId: -100987654 }), link.replace('123456', '987654'));
assert.equal(render('@A<&>', [{ ...mention, len: 5 }]), link.replace('@Yen Le', '@A&lt;&amp;&gt;'));
assert.equal(render('@Yến Lê', [mention]), link.replace('@Yen Le', '@Yến Lê'));
assert.equal(render('@Yen Le & 1'), '@Yen Le &amp; 1');
for (const change of [{ uid: '0' }, { uid: '-1' }, { uid: '88' }, { uid: '' }, { type: 1 as const },
  { len: 8 }, { len: 6 }, { len: 0 }, { pos: 1 }, { pos: -1 }, { pos: .2 }]) {
  assert.doesNotMatch(render('@Yen Le', [{ ...mention, ...change }]), /<a /);
}
assert.doesNotMatch(render('@Yen Le', [mention, { ...mention, uid: '42' }]), /<a /);
assert.doesNotMatch(render('@Foo Le', [mention]), /<a |Yen/);
assert.doesNotMatch(render('a@Yen Le', [{ ...mention, pos: 1 }]), /<a /);
assert.doesNotMatch(render('@Yen Lee', [mention]), /<a /);
assert.doesNotMatch(render('@Yen Le', [mention], { ...account, groupId: -123 }), /<a /);
for (const change of [{ topicId: 99 }, { zaloId: '42' }, { type: 1 }, { name: 'Other' }]) {
  const source = { ...account, getEntryByTopic: (id: number) => ({ ...account.getEntryByTopic(id), ...change } as TopicEntry) };
  assert.doesNotMatch(applyZaloMarkupHtml('@Yen Le', resolveMentions('@Yen Le', [mention], source)), /<a /);
}
const styled = applyZaloMarkupHtml('X @Yen Le!', resolveMentions('X @Yen Le!', [{ ...mention, pos: 2 }], account),
  [{ start: 0, len: 5, st: 'i' }, { start: 0, len: 10, st: '__proto__' }]);
assert.equal(styled, `<i>X </i>${link.replace('@Ye', '<i>@Ye</i>')}!`);
const blocked = { ...account, isDeleted: (channel: string, id: number) => channel === '123456' && id === 471 };
assert.doesNotMatch(render('@Yen Le', [mention], blocked), /<a /);
assert.match(render('@Yen Le', [mention], { ...blocked, groupId: -100987654 }), /987654\/471/);
console.log('PASS: UID mention links, per-account DM routes, labels, HTML, UTF-16, styles and malformed metadata');

// Album test with isolated mock config and no production data.
const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = await import('node:fs');
const temp = mkdtempSync(process.cwd() + '/.mention-test-');
try {
  Object.assign(process.env, { TG_TOKEN: 'mock', TG_GROUP_ID: '-100123456', DATA_DIR: temp, HOME: temp,
    ALBUM_DEBOUNCE_MS: '5', ALBUM_MAX_WAIT_MS: '50' });
  const { zaloAlbumStore } = await import('../store.js');
  const meta = { senderName: 'A', topicId: 106, tgBase: { message_thread_id: 106 }, zaloQuote: undefined };
  for (const captions of [[html], [html, ''], ['', html, '']]) {
    const flushed = await new Promise<string | undefined>(resolve => {
      captions.forEach((captionHtml, index) => {
        zaloAlbumStore.add('mock', 'mock' + index, String(index), [], { ...meta, captionHtml },
          buf => resolve(buf.captionHtml));
      });
    });
    assert.equal(flushed, html);
  }
  assert.equal(isDeletedTopic('123456', 471), false);
  const dir = temp + '/.local/share/zalo-topics';
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + '/deleted-topics.json', JSON.stringify({ channel: '123456', ids: [471] }));
  assert.equal(isDeletedTopic('123456', 471), true);
  assert.equal(isDeletedTopic('987654', 471), false);
  assert.equal(isDeletedTopic('123456', 472), false);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
console.log('PASS: album and deleted topics');
