import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tgQueue } from './tgQueue.js';

test('serializes Telegram calls so a media burst cannot overlap requests', async () => {
  let active = 0;
  let maxActive = 0;
  const order: number[] = [];

  const calls = [1, 2, 3].map((value) => tgQueue(async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push(value);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return value;
  }));

  assert.deepEqual(await Promise.all(calls), [1, 2, 3]);
  assert.equal(maxActive, 1);
  assert.deepEqual(order, [1, 2, 3]);
});

test('retries a 429 after the requested delay without losing the call', async () => {
  let attempts = 0;
  const result = await tgQueue(async () => {
    attempts++;
    if (attempts === 1) {
      throw {
        response: { error_code: 429, parameters: { retry_after: 0 } },
      };
    }
    return 'ok';
  });

  assert.equal(result, 'ok');
  assert.equal(attempts, 2);
});
