import assert from 'node:assert/strict';
import { bridgePresentation, formatGroupMsgHtml, groupCaption } from './format.js';

const body = '<b>@An</b> &amp; &lt;Bình&gt;';
const dm = bridgePresentation(false, false, 'An <alias>', '42');
assert.equal(dm.text(body), body);
assert.equal(dm.media(), '');
assert.equal(dm.media(body), body);
assert.equal(dm.media('An: tin gốc'), 'An: tin gốc');
assert.equal(dm.media('<i>sticker</i>', ' '), '<i>sticker</i>');
const group = bridgePresentation(true, false, 'An <alias>', '42');
assert.equal(group.text(body), formatGroupMsgHtml('An <alias>', body, '42'));
assert.equal(group.media(), groupCaption('An <alias>', '42'));
assert.equal(group.media(body), groupCaption('An <alias>', '42') + '\n' + body);
assert.equal(group.media('📍 Vị trí', ''), groupCaption('An <alias>', '42') + '📍 Vị trí');
for (const inGroup of [false, true]) {
  const self = bridgePresentation(inGroup, true, 'Bạn', '7');
  assert.equal(self.text('Ok e'), 'Ok e');
  assert.equal(self.text(body), body);
  assert.equal(self.media(body), body);
  assert.equal(self.media(), '');
}
console.log('PASS: DM body, HTML, caption, sticker, group identity and self');
