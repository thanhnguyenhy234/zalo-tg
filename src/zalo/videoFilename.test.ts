import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { videoFilename } from './videoFilename.js';

test('Zalo video: name the actual MP4, not the extensionless CDN download', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'zalo-video-'));
  try {
    const file = join(dir, '1798176984037_7c79f_dl_17.bin');
    await writeFile(file, Buffer.from('000000186674797069736f6d0000020069736f6d6d703432', 'hex'));
    assert.equal(await videoFilename(file), '1798176984037_7c79f_dl_17.mp4');
    await writeFile(file, 'not an mp4');
    assert.equal(await videoFilename(file), '1798176984037_7c79f_dl_17.bin');
    await writeFile(file, Buffer.from('0000001466747970717420200000020071742020', 'hex'));
    assert.equal(await videoFilename(file), '1798176984037_7c79f_dl_17.mov');
    assert.equal(await videoFilename(join(dir, 'clip.webm')), 'clip.webm');
    assert.equal(await videoFilename(join(dir, 'clip.mp4')), 'clip.mp4');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
