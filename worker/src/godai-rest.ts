// ============================================================
// テニススクール(GODAI)のお休みを LINE から頼む(2026-12-11)。
//
//   「おやすみ」→ これからの受講予定のカード(行をタップ = 確認へ)。受講予定は Pi が 3 時間おきに届けたものを KV に控えてある
//     (Worker からは GODAI に入れないため。auto.ts の /auto/godai-lessons が saveGodaiLessons を呼ぶ)
//   行をタップ → 確認カード [はい、お休みにする][いいえ](10 分以内)
//   「はい」→ 自宅の Pi の POST /godai-rest に頼む(booking.ts の relayRestToPi)。Pi が GODAI に登録し、結果の文面を返す。
//     20 秒で終わらなければ Pi が結果を LINE に push する。Pi に届かなければ登録しない(ここからは GODAI に入れない)
//
//   ボタンの data の形と文面は lib/godai-rest.ts(Pi と共通)。署名は cancel-token.ts の signShort(HMAC の先頭 16 バイト)
//   対象は A だけ(GODAI に通っているのは A)。グループの誰が押しても A のお休みになる
// ============================================================
import { REST_PREFIX, REST_COMMAND_TEXT, restBody, parseRestData, restClosed, restSlotText, restResultText } from '../../lib/godai-rest.ts';
import type { RestData, RestLesson } from '../../lib/godai-rest.ts';
import { coachShown } from '../../lib/godai-transfer.ts';
import { signShort, verifyShort } from './cancel-token.ts';
import { groupByDate, header, tableRow, tableBody } from './flex.ts';
import { COLOR_TEXT, bubble, dayTile, hint, pill, separator, text as txt, tileRows } from './godai-ui.ts';
import type { Entry } from './godai-ui.ts';
import { isRecord, isUnknownArray, kvOf, parseJson } from './guard.ts';
import type { CancelRelayResult } from './booking.ts';
import type { Env, FlexComponent, FlexMessage, Person, Reply } from './types.ts';

export { REST_PREFIX, REST_COMMAND_TEXT };
export const REST_PERSON: Person = 'A';
export const REST_NO = `${REST_PREFIX}n`;
const REST_PICK_TTL_SEC = 24 * 60 * 60; // 一覧カードの行(確認カードを出すだけ)
const REST_CONFIRM_TTL_SEC = 10 * 60; // 確認カードの「はい」
const MAX_ROWS = 12;

export const MSG_REST_NO_DATA = '受講予定をまだ取れていないッポ… 自宅のサーバーが 3 時間おきに取りに行くから、少し待ってからもう一度送ってほしいクル';
export const MSG_REST_EMPTY = 'これからの受講予定は無いッポ';
export const MSG_REST_FAILED = '受講予定を表示できなかったッポ…';
export const MSG_REST_UNAVAILABLE = 'お休みの機能はいま使えないッポ…(署名鍵または KV が未設定)';
export const MSG_REST_EXPIRED = '時間切れだッポ… 「おやすみ」からやり直してほしいクル';
export const MSG_REST_DECLINED = 'お休みにしなかったッポ';
export const MSG_REST_PENDING = '⏳ スクールのサイトに時間がかかっているッポ。お休みの登録は続けているッポ。結果はこのグループに届くッポ(「はい」をもう一度押さなくて大丈夫だッポ)';
export const MSG_REST_LOST = 'お休みを自宅のサーバーに頼んだけど、返事がなかったッポ… 結果が届かなければ、少し待って「おやすみ」で確かめてほしいクル';
export const MSG_REST_OFFLINE = '自宅のサーバーに繋がらなかったから、お休みにはしていないッポ… 少し待ってやり直すか、スクールのマイページから操作してほしいクル';

// KV に控える受講予定(Pi が届けたもの)
export interface StoredLesson extends RestLesson {
  mark: string;
  coach?: string; // コーチ名(Pi が受講内容の画面から取れたときだけ)
}
interface Stored {
  at: number;
  lessons: StoredLesson[];
}
const kvKey = (person: Person): string => `godai_lessons_${person}`;

function readStoredLesson(v: unknown): StoredLesson | null {
  if (!isRecord(v)) return null;
  const { date, start, name, course, getudo, mark } = v;
  if (typeof date !== 'string' || typeof start !== 'string' || typeof name !== 'string' || typeof course !== 'string' || typeof getudo !== 'string' || typeof mark !== 'string') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(start) || !/^\d{1,8}$/.test(course) || !/^\d{6}$/.test(getudo) || !name) return null;
  const coach = coachShown(v.coach); // 代講の日は代わりのコーチ(欄は「普段 → 代わり」)
  return { date, start, name: name.slice(0, 20), course, getudo, mark: mark.slice(0, 4), ...(coach ? { coach } : {}) };
}

// Pi が届けた受講予定(形は確かめていない配列)を KV に控える。中身が前回と同じなら書かない(KV の書き込みは 1 日 1,000 回まで)
export async function saveGodaiLessons(env: Env, person: Person, raw: unknown[], now: number): Promise<void> {
  const lessons = raw.map(readStoredLesson).filter((l): l is StoredLesson => l !== null);
  const kv = kvOf(env);
  const before = await loadGodaiLessons(env, person);
  if (before && JSON.stringify(before.lessons) === JSON.stringify(lessons)) return;
  await kv.put(kvKey(person), JSON.stringify({ at: now, lessons }));
}

export async function loadGodaiLessons(env: Env, person: Person): Promise<Stored | null> {
  const text = await kvOf(env).get(kvKey(person));
  if (!text) return null;
  let v: unknown;
  try {
    v = parseJson(text);
  } catch {
    return null;
  }
  if (!isRecord(v) || typeof v.at !== 'number' || !isUnknownArray(v.lessons)) return null;
  return { at: v.at, lessons: v.lessons.map(readStoredLesson).filter((l): l is StoredLesson => l !== null) };
}

// ---- カード ----(共通の部品は godai-ui.ts)
const COLOR_CONFIRM_BG = '#9A3412';
const COLOR_YES = '#B91C1C';

// 受講しない印(△ など)・振替で入れた回(● など)の言い方。○ はお休みにできる
function markLabel(mark: string): string {
  if (mark === '△' || mark === '特' || mark === '□') return 'お休み';
  if (mark === '●' || mark === '特◎' || mark === '■') return '振替';
  return '';
}

interface ListRow {
  lesson: StoredLesson;
  data: string | null; // タップで送る data(お休みにできる回だけ)
  note: string; // 押せない理由(お休み・振替・締切)
}

// 「よやく」と同じ形: [日付タイル] 時刻 / コーチの名前だけ(コース名「水N2C」は出さない・「コーチ」は付けない = 本人指定。
// 名前が届いていないときだけコース名で代える)[お休みにする]。
// お休みにできない回は薄い字にして、時刻の右に灰色の札で理由(お休み・振替・締切)を出す
function listEntry({ lesson, data, note }: ListRow): Entry {
  const [date = '', time = '', ...name] = restSlotText(lesson).split(' ');
  const can = data !== null;
  return {
    title: time,
    sub: lesson.coach || name.join(' '),
    badge: !can && note ? { label: note, tone: 'off' } : null,
    right: can ? pill('お休みにする', 'go') : null,
    action: can ? { type: 'postback', label: 'お休みにする', data, displayText: `${date} ${time} をお休みにする` } : null,
    dim: !can,
  };
}

export function buildRestListFlex(rows: ListRow[]): FlexMessage {
  const body: FlexComponent[] = [];
  groupByDate(rows.map((r) => ({ ...r, date: r.lesson.date }))).forEach((group, i) => {
    if (i > 0) body.push(separator());
    body.push(tileRows(dayTile(group[0]?.lesson.date ?? '', group.every((r) => r.data === null)), group.map(listEntry)));
  });
  body.push(hint('お休みにできるのは開始の 30 分前までだッポ'));
  return bubble('🛌 スクールのお休み', null, body, `受講予定: ${rows.map((r) => restSlotText(r.lesson)).join(' / ')}`);
}

export function buildRestConfirmFlex(l: RestLesson, yesData: string, coach = ''): FlexMessage {
  const [date = '', time = ''] = restSlotText(l).split(' ');
  return {
    type: 'flex',
    altText: `お休みの確認: ${restSlotText(l)}`.slice(0, 400),
    contents: {
      type: 'bubble',
      size: 'mega',
      header: header('⚠️ お休みの確認', '10分以内', COLOR_CONFIRM_BG, { deadline: true }),
      body: tableBody([
        txt('この回をお休みにするッポ？', { size: 'md', weight: 'bold', color: COLOR_TEXT, wrap: true }),
        tableRow('日時', `${date} ${time}`, { strong: true }),
        // コーチの名前だけ(コース名は出さない = 本人指定。名前が届いていないときだけコース名で代える)
        coach ? tableRow('コーチ', coach, { strong: true }) : tableRow('コース', l.name, { strong: true }),
      ]),
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        paddingAll: '12px',
        backgroundColor: '#FFFFFF',
        contents: [
          { type: 'button', style: 'primary', color: COLOR_YES, height: 'sm', action: { type: 'postback', label: 'はい、お休みにする', data: yesData, displayText: 'はい' } },
          { type: 'button', style: 'secondary', height: 'sm', action: { type: 'postback', label: 'いいえ', data: REST_NO, displayText: 'いいえ' } },
        ],
      },
    },
  };
}

// ---- 「おやすみ」への返信 ----
export async function buildRestListReply(env: Env, { now = Date.now() }: { now?: number | undefined } = {}): Promise<Reply> {
  if (!env.BOOKING_SIGNING_SECRET || !env.BOOKING_KV) return { text: MSG_REST_UNAVAILABLE };
  const stored = await loadGodaiLessons(env, REST_PERSON);
  if (!stored) return { text: MSG_REST_NO_DATA };
  const exp = Math.floor(now / 1000) + REST_PICK_TTL_SEC;
  const rows: ListRow[] = [];
  // これから始まる回だけ(始まった回は出さない)
  for (const lesson of stored.lessons.filter((l) => Date.parse(`${l.date}T${l.start}:00+09:00`) > now).slice(0, MAX_ROWS)) {
    const open = lesson.mark === '○';
    const closed = restClosed(lesson, now);
    let data: string | null = null;
    if (open && !closed) {
      try {
        data = await signShort(env.BOOKING_SIGNING_SECRET, restBody('c', lesson, exp));
      } catch (e) {
        console.warn(`[rest] ボタンを作れない回を飛ばしました: ${e instanceof Error ? e.message : 'error'}`);
      }
    }
    rows.push({ lesson, data, note: open ? (closed ? '締切' : '') : markLabel(lesson.mark) });
  }
  if (rows.length === 0) return { text: MSG_REST_EMPTY };
  return { flex: buildRestListFlex(rows), text: rows.map((r) => `${restSlotText(r.lesson)}${r.note ? `(${r.note})` : ''}`).join('\n') };
}

// ---- ボタン(postback)への返信 ----
type RelayFn = (env: Env, data: string) => Promise<CancelRelayResult>;

export async function handleRestPostback(env: Env, data: string, { now = Date.now(), relay }: { now?: number | undefined; relay: RelayFn }): Promise<Reply | null> {
  if (data === REST_NO) return { text: MSG_REST_DECLINED };
  if (!env.BOOKING_SIGNING_SECRET || !env.BOOKING_KV) return { text: MSG_REST_UNAVAILABLE };
  const body = await verifyShort(env.BOOKING_SIGNING_SECRET, data);
  const token: RestData | null = body ? parseRestData(body) : null;
  if (!token) {
    console.warn('[rest] 署名不正の postback を無視しました');
    return null;
  }
  if (token.exp * 1000 < now) return { text: MSG_REST_EXPIRED };
  if (restClosed(token, now)) return { text: restResultText('closed', token) };

  // 1 段階目: 確認カード(GODAI には行かない)
  if (token.kind === 'c') {
    const yesData = await signShort(env.BOOKING_SIGNING_SECRET, restBody('y', token, Math.floor(now / 1000) + REST_CONFIRM_TTL_SEC));
    console.log(`[rest] 確認カード: ${restSlotText(token)}`);
    // コーチ名は控え(KV)から(ボタンの data には入れていない。無くても確認は出す)
    const stored = await loadGodaiLessons(env, REST_PERSON).catch(() => null);
    const coach = stored?.lessons.find((l) => l.date === token.date && l.course === token.course)?.coach ?? '';
    return { flex: buildRestConfirmFlex(token, yesData, coach), text: 'お休みの確認カードを表示できなかったッポ… 「おやすみ」からやり直してほしいクル' };
  }

  // 2 段階目: Pi に頼む
  const started = Date.now();
  const relayed = await relay(env, data);
  console.log(`[rest] Pi に依頼: ${relayed.status}: ${restSlotText(token)} (${Date.now() - started}ms)`);
  if (relayed.status === 'done') return relayed.reply?.text ? relayed.reply : { text: restResultText('failed', token) };
  if (relayed.status === 'pending') return { text: MSG_REST_PENDING };
  if (relayed.status === 'lost') return { text: MSG_REST_LOST };
  return { text: MSG_REST_OFFLINE };
}
