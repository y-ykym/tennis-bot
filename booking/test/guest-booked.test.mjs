import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGuestBookedReporter, guestCredentials, GUEST_RETRY_MAX } from '../src/guest-booked.ts';
import { buildResultFlex } from '../src/result-flex.ts';

const B = { person: 'B', id: '2026410992', date: '2026-12-26', start: '17:00', park: '1160' };

test('B・C の予約の知らせ: 載るまでやり直し、駄目なら最後に 1 回だけ知らせる', async () => {
  const run = async (answers) => {
    let sent = 0;
    const gaveUp = [];
    const waits = [];
    await createGuestBookedReporter({
      send: async () => { const a = answers[Math.min(sent++, answers.length - 1)]; if (a instanceof Error) throw a; return { calendar: a }; },
      onGiveUp: (b) => gaveUp.push(b),
      wait: async (ms) => { waits.push(ms); },
    })(B);
    return { sent, gaveUp, waits: waits.length };
  };
  assert.deepEqual(await run(['inserted']), { sent: 1, gaveUp: [], waits: 0 });
  assert.deepEqual(await run([new Error('fetch failed'), 'failed', 'exists']), { sent: 3, gaveUp: [], waits: 2 });
  assert.deepEqual(await run(['failed']), { sent: GUEST_RETRY_MAX + 1, gaveUp: [B], waits: GUEST_RETRY_MAX });
});

test('取消に添える利用者情報は、B・C の「はい」のときだけ', () => {
  const creds = (p) => ({ userId: `u${p}`, password: `p${p}` });
  assert.deepEqual(guestCredentials({ person: 'C', kind: 'y' }, creds), { userId: 'uC', password: 'pC' });
  assert.equal(guestCredentials({ person: 'A', kind: 'y' }, creds), undefined);
  assert.equal(guestCredentials({ person: 'B', kind: 'c' }, creds), undefined);
  assert.equal(guestCredentials(null, creds), undefined);
  assert.equal(guestCredentials({ person: 'B', kind: 'y' }, () => ({ userId: undefined, password: undefined })), undefined);
});

test('成立カード: 「キャンセル」があっても、無料で取り消せる最終日でなければ「今日中」とは書かない', () => {
  const card = (o) => JSON.stringify(buildResultFlex({ slot: { park: '1160', date: '2026-12-26', startHour: 17 }, status: 'success', message: '' }, 'B', { auto: true, cancelData: 'c|x', ...o }));
  assert.ok(card({}).includes('今日中'));
  assert.ok(!card({ lastFreeDay: false }).includes('今日中'));
  assert.ok(card({ lastFreeDay: false, penalty: true }).includes('ペナルティ 1 点'));
  assert.ok(card({ lastFreeDay: false }).includes('c|x'));
});
