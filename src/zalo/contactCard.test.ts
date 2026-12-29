import assert from 'node:assert/strict';
import { formatRecommendedContact, sharedPhone } from './contactCard.js';
import { bridgePresentation } from '../utils/format.js';

// Zalo spells the action this way. The URL is a generic landing page, not the phone.
const card = {
  action: 'recommened.user', title: 'An <B> & C', href: 'https://zaloapp.com',
  description: JSON.stringify({ phone: '090 1234567', qrCodeUrl: 'https://example.org/1234567890' }),
  params: '123456789012345678',
};
const html = formatRecommendedContact(card);
assert.equal(html, '👤 <b>Danh thiếp</b>\nTên: <b>An &lt;B&gt; &amp; C</b>\nSĐT: 0901234567');
assert.equal(bridgePresentation(false, false, 'Peer').media(html), html);
assert.equal(bridgePresentation(true, false, 'Sender').media(html), '<b>Sender</b>\n' + html);
assert.equal(formatRecommendedContact({ ...card, action: 'recommended.user', href: 'https://zalo.me',
  description: '{"phone":"+84 901-234-567"}' }), html.replace('0901234567', '+84901234567'));
for (const description of [undefined, '', 'not json', 'null', '{}', '{"phone":""}',
  '{"gUid":"123456789012345678","qrCodeUrl":"https://example.org/1234567890"}',
  '{"phone":"090***4567"}', '{"phone":"<b>0901234567</b>"}', '{"phone":123456789012345678}']) {
  const hidden = formatRecommendedContact({ ...card, description });
  assert.ok(hidden && hidden.includes('Không có số điện thoại trong danh thiếp'));
  assert.doesNotMatch(hidden, /https?:|123456|<a /);
}
for (const action of [undefined, 'recommened.misscall', 'recommened.link']) {
  assert.equal(formatRecommendedContact({ ...card, action }), undefined);
}
assert.equal(sharedPhone({ phone: '090 123 4567' }), '0901234567');
assert.equal(sharedPhone({ contactUid: '123456789012345678' }), undefined);
console.log('Zalo contact card checks passed');
