// ============================================================
// 普段の名義(A)でない名義(B・C)で予約が取れたことを Worker に知らせる(2026-12-26)。
//
// Worker はこれを控えて、Google カレンダー(B・C とも B のカレンダー)と「よやく」に載せる。予約サイトには行かない。
// B・C の一覧は取り直さないので、ここで届かなければどこにも載らない。届かない・載せられないときは retryMs 後にやり直し、
// maxRetries 回やり直しても駄目なら onGiveUp(LINE に知らせる)。
//
//   const report = createGuestBookedReporter({ send: (b) => Promise<{ calendar }>, onGiveUp: (b) => …, log });
//   report({ person: 'B', id: '2026410992', date: '2026-12-26', start: '17:00', park: '1160' });
// ============================================================
import { errorMessage, prop, str } from './guard.ts';
import type { Log } from './types.ts';

export interface GuestBooked {
  person: string; // 'B' | 'C'
  id: string; // 予約番号(読めなければ '')
  date: string;
  start: string;
  park: string;
}

export const GUEST_RETRY_MS = 3 * 60 * 1000;
export const GUEST_RETRY_MAX = 3;

export function createGuestBookedReporter({
  send,
  onGiveUp = () => {},
  log = () => {},
  retryMs = GUEST_RETRY_MS,
  maxRetries = GUEST_RETRY_MAX,
  wait = (ms) => new Promise<void>((r) => void setTimeout(r, ms)),
}: {
  send: (booking: GuestBooked) => Promise<unknown>;
  onGiveUp?: (booking: GuestBooked) => unknown;
  log?: Log;
  retryMs?: number;
  maxRetries?: number;
  wait?: (ms: number) => Promise<void>;
}) {
  return async function report(booking: GuestBooked): Promise<void> {
    const what = `${booking.person} ${booking.date} ${booking.start}`;
    for (let attempt = 0; ; attempt++) {
      let why: string;
      try {
        const calendar = str(prop(await send(booking), 'calendar'));
        if (calendar === 'inserted' || calendar === 'exists') return log(`[gcal] ${what} の予約をカレンダーに載せました(${calendar})`);
        why = `カレンダーに載りませんでした(${calendar})`;
      } catch (e) {
        why = `Worker に頼めませんでした(${errorMessage(e)})`;
      }
      if (attempt >= maxRetries) {
        log(`[gcal] ${what} の予約: ${why}。やり直しは ${maxRetries} 回までなので LINE に知らせます`);
        await onGiveUp(booking);
        return;
      }
      log(`[gcal] ${what} の予約: ${why}。${Math.round(retryMs / 60000)} 分後にやり直します(${attempt + 1}/${maxRetries} 回目)`);
      await wait(retryMs);
    }
  };
}

// 取消の依頼に添える利用者情報。B・C の「はい」のときだけ返す(Worker は B・C のパスワードを持たない)。A・署名が合わないものは undefined
export function guestCredentials(
  token: { person: string; kind: string } | null,
  credentialsFor: (person: string) => { userId: string | undefined; password: string | undefined }
): { userId: string; password: string } | undefined {
  if (!token || token.kind !== 'y' || (token.person !== 'B' && token.person !== 'C')) return undefined;
  const { userId, password } = credentialsFor(token.person);
  return userId && password ? { userId, password } : undefined;
}
