// ============================================================
// テニススクール(GODAI)の「空いたら振替」の、Worker と Pi の共通部品(2026-12-11)。
//
//   LINE「ふりかえ」→ 見張り中の枠のカード(「＋ 追加」= 日付ピッカー → その曜日のクラスを選ぶ / 「解除」)。見張りの一覧は Worker の KV
//   Pi が 9 分おきに Worker から一覧をもらい、枠があるときだけ GODAI の空き状況を見る。空いていたら、お休み済みの回(振替残)の
//   一番古い分を使って振替し、結果を LINE に知らせる(booking/src/godai-watch.ts)
//   枠を入れるときに「どの回を振り替える?」で、これから受ける回を選ぶこともできる(その回を振替元にして移す。WatchSlot.source)
//
//   見張るのは開始の 1 時間前まで(それ以降は振替しない・一覧からも落とす)。振替の取消が無料なのは開講前日の 0 時までなので、
//   前日・当日に振替した枠は取消が有料(330 円)。カードと知らせで注意を出す
//
// Worker も読むので、Node 専用の機能は使わない。
// ============================================================
import { restSlotText } from './godai-rest.ts';

// 合言葉。台帳(lib/quick-reply.ts の COMMANDS)には載せない(へるぷカードを変えないため)。ボタン列には 2026-12-11 に足した(lib/quick-reply.ts の SCHOOL_BUTTONS)
export const TRANSFER_COMMAND_TEXT = 'ふりかえ';
export const WATCH_PREFIX = 'h|';
export const WATCH_MAX = 10;

// 見張る枠(振替先)。年月度は入れない(期をまたぐと変わるので、空きを見つけた時の値を使う)
export interface WatchSlot {
  date: string; // "YYYY-MM-DD"
  start: string; // "HH:MM"
  name: string; // コース名
  course: string;
  coach?: string; // コーチ名(分かっていれば。カードと知らせにはコース名の代わりにこちらを出す = 本人指定)
  // 振替元にする受講予定の回(2026-12-11。無ければ、お休み済みの回 = 振替残の古い分を使う)
  source?: string; // "YYYY-MM-DD"
  sourceStart?: string; // "HH:MM"
}

export const watchKey = (s: { date: string; course: string }): string => `${s.date}:${s.course}`;

// 見張りの締切(開始の 1 時間前)を過ぎたか。時刻が読めなければ「過ぎた」扱い
// (2026-12-11 本人決定: 当日・翌日の枠も見張る。それまでは「開講前日の 0 時まで」だった)
export const WATCH_CLOSE_MIN = 60;
export function watchClosed(s: { date: string; start: string }, now: number): boolean {
  const start = Date.parse(`${s.date}T${s.start}:00+09:00`);
  return !Number.isFinite(start) || now > start - WATCH_CLOSE_MIN * 60 * 1000;
}
// いま振替すると、取消が有料になるか(振替の取消が無料なのは開講前日の 0:00 JST まで。前日・当日は 330 円)
export const CANCEL_FEE_YEN = 330;
export function cancelPaid(s: { date: string }, now: number): boolean {
  const day = Date.parse(`${s.date}T00:00:00+09:00`);
  return Number.isFinite(day) && now >= day - 24 * 60 * 60 * 1000;
}

// GODAI のコーチ欄は、代講のとき「普段のコーチ → 代わりのコーチ」と書く(代わりが未定なら「→ -」)。
//   coachShown: その日に教えるコーチ(代わりの名前。未定・代講でなければ普段のコーチ)= カードに出す名前(2026-12-11 本人決定)
//   coachRegular: 普段のコーチ(日付ごとの名前が分からない日の代わりに使う)
function coachParts(raw: unknown): [string, string] {
  if (typeof raw !== 'string') return ['', ''];
  const clean = (t: string | undefined): string => {
    const x = (t ?? '').trim().slice(0, 20);
    return x === '-' || x === '－' || x === 'ー' ? '' : x;
  };
  const parts = raw.split('→');
  return [clean(parts[0]), clean(parts[1])];
}
export function coachShown(raw: unknown): string {
  const [regular, sub] = coachParts(raw);
  return sub || regular;
}
export function coachRegular(raw: unknown): string {
  return coachParts(raw)[0];
}

// 見張りが止まったときの知らせ(Pi が LINE に 1 通だけ送る。2026-12-11)
export const MSG_WATCH_AUTH_PAUSED = 'スクールのサイトにログインできなかったッポ… 振替の見張りを 24 時間止めるッポ。会員番号かパスワードが変わっていないか確かめてほしいクル';

// 外から来た値 → WatchSlot(形が違えば null)
export function readWatchSlot(v: unknown): WatchSlot | null {
  if (typeof v !== 'object' || v === null) return null;
  const date: unknown = Reflect.get(v, 'date');
  const start: unknown = Reflect.get(v, 'start');
  const name: unknown = Reflect.get(v, 'name');
  const course: unknown = Reflect.get(v, 'course');
  if (typeof date !== 'string' || typeof start !== 'string' || typeof name !== 'string' || typeof course !== 'string') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(start) || !/^\d{1,8}$/.test(course) || !name) return null;
  const coach = coachShown(Reflect.get(v, 'coach'));
  const source: unknown = Reflect.get(v, 'source');
  const sourceStart: unknown = Reflect.get(v, 'sourceStart');
  const from = typeof source === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(source) && typeof sourceStart === 'string' && /^\d{2}:\d{2}$/.test(sourceStart) ? { source, sourceStart } : {};
  return { date, start, name: name.slice(0, 20), course, ...(coach ? { coach } : {}), ...from };
}

// 振替元の回の締切(開始の 1 時間前)を過ぎたか。振替元の指定が無い枠は false
export function sourceClosed(s: WatchSlot, now: number): boolean {
  return s.source !== undefined && s.sourceStart !== undefined && watchClosed({ date: s.source, start: s.sourceStart }, now);
}
// "12/16(水) 20:25"(振替元の回。指定が無ければ '')
export function sourceText(s: WatchSlot): string {
  return s.source && s.sourceStart ? restSlotText({ date: s.source, start: s.sourceStart, name: '' }).trim() : '';
}

// "12/25(金) 20:25 山田 太郎"(コーチ名が無ければコース名)
export function watchSlotText(s: WatchSlot): string {
  return restSlotText({ date: s.date, start: s.start, name: s.coach || s.name });
}

export const shortDate = (iso: string): string => restSlotText({ date: iso, start: '', name: '' }).trim();

// お休みの分(振替残)が 0 回になり、それを使う見張りをまとめて外したときの文面(2026-12-22 本人指示)
export function noLeftText(slots: WatchSlot[]): string {
  return `お休みの分(振替残)がもう無いから、見張りを解除したッポ\n${slots.map(watchSlotText).join('\n')}`;
}

// Pi が振替を試みた結果(requestGodaiTransfer の status)→ LINE に知らせる文面。知らせない結果は ''
export function transferResultText(status: string, s: WatchSlot, source = '', { paid = false }: { paid?: boolean } = {}): string {
  const slot = watchSlotText(s);
  const lesson = sourceText(s);
  const from = lesson ? `\n振替元は ${lesson} の回だッポ(その回はもう受けないッポ)` : source ? `\n振替元は ${shortDate(source)} のお休みの分だッポ` : '';
  switch (status) {
    case 'done':
      return `🔁 空きが出たから振り替えたッポ\n${slot}${from}\nカレンダーにも載せておくッポ。見張りは解除したッポ${paid ? `\n⚠ この振替を取り消すと ${CANCEL_FEE_YEN} 円かかるッポ(前日・当日のため)` : ''}`;
    case 'source_closed':
      return `振替元の回(${lesson})の 1 時間前を過ぎたから、見張りを解除したッポ\n${slot}`;
    case 'dry':
      return `(お試し)空きが出たから、振替の確認画面まで進めたッポ。登録はしていないッポ\n${slot}`;
    case 'already':
      return `この枠はもう受講予定に入っているッポ。見張りは解除したッポ\n${slot}`;
    case 'no_source':
      return lesson ? `空きが出たけど、${lesson} の回を振替元に選べなくて、振り替えられなかったッポ… 見張りは解除したッポ\n${slot}` : `空きが出たけど、お休みの分(振替残)が無くて、振り替えられなかったッポ… 見張りは解除したッポ\n${slot}`;
    case 'unknown':
      return `空きが出たから振替を送ったけど、結果を確かめられなかったッポ… 見張りは解除したッポ\n${slot}\nスクールのマイページで確かめてほしいクル`;
    case 'failed':
      return `空きが出たけど、振替に 3 回失敗したッポ… 見張りは解除したッポ\n${slot}\nスクールのマイページから操作してほしいクル`;
    default:
      return '';
  }
}
