// ============================================================
// テニススクール(GODAI)の「空いたら振替」を LINE から頼む(2026-12-11)。
//
//   枠を足す流れ: 日付 → クラス →「振替元を選ぶ」(お休みの分 = 振替残 / これから受ける回)→ 見張りに入る
//   「ふりかえ」→ 見張り中の枠のカード。各行に「解除」、下に「＋ 枠を追加」(日付ピッカー。当日から)
//   見張るのは開始の 1 時間前まで。前日・当日の枠は、振替すると取消が有料なので注意を出す(2026-12-11 本人決定)
//   日付を選ぶ → その曜日のクラスのカード(行をタップ = 見張りに追加)
//   見張りの一覧は KV(godai_watch_A)。Pi が 10 分おきに GET /auto/godai-watch で読み、空いたら振替して
//   POST /auto/godai-watch-done で外す(auto.ts)。振替そのものは Pi(Worker からは GODAI に入れない)
//
//   カードには、コース名(金N2C)ではなくコーチ名を出す(本人指定。名前がまだ届いていないクラスだけコース名)
//   クラスの一覧(godai_classes_A): GODAI の空き状況には**満員のクラスが出ない**ので、Pi が届けた空き枠と本人の受講予定から
//   「曜日ごとのクラス」を貯めていく(auto.ts の /auto/godai-lessons が saveGodaiClasses を呼ぶ)。一度も空きが出ていないクラスは選べない
//
//   ボタンの data: 'h|<p 日付を選んだ | a 追加 | d 解除>|<YYYYMMDD または ->|<コース番号 または ->|<期限 unix 秒>.<署名>'
//   対象は A だけ。文面は lib/godai-transfer.ts(Pi と共通)
// ============================================================
import { TRANSFER_COMMAND_TEXT, WATCH_PREFIX, WATCH_MAX, watchKey, watchClosed, cancelPaid, readWatchSlot, watchSlotText, sourceText, coachRegular, CANCEL_FEE_YEN } from '../../lib/godai-transfer.ts';
import type { WatchSlot } from '../../lib/godai-transfer.ts';
import { restSlotText } from '../../lib/godai-rest.ts';
import { signShort, verifyShort } from './cancel-token.ts';
import { COLOR_MUTED, COLOR_SUB, COLOR_TEXT, bubble, dayTile, emptyLine, hint, noteBox, pill, separator, text as txt, tileRows, warnBox, wordTile } from './godai-ui.ts';
import type { Entry } from './godai-ui.ts';
import { tableRow } from './flex.ts';
import { jstTodayIso } from './format.ts';
import { loadGodaiLessons } from './godai-rest.ts';
import { isRecord, isUnknownArray, kvOf, parseJson, prop } from './guard.ts';
import type { Action, Env, FlexBox, FlexComponent, Person, Reply } from './types.ts';

export { TRANSFER_COMMAND_TEXT, WATCH_PREFIX };
export const TRANSFER_PERSON: Person = 'A';
const DATA_TTL_SEC = 24 * 60 * 60;
const PICK_MAX_DAYS = 60;

export const MSG_TRANSFER_FAILED = '振替の見張りを表示できなかったッポ…';
export const MSG_TRANSFER_UNAVAILABLE = '振替の見張りはいま使えないッポ…(署名鍵または KV が未設定)';
export const MSG_TRANSFER_EXPIRED = '時間切れだッポ… 「ふりかえ」からやり直してほしいクル';

const watchKvKey = (person: Person): string => `godai_watch_${person}`;
const classKvKey = (person: Person): string => `godai_classes_${person}`;

// ---- 見張りの一覧(KV) ----
export async function loadWatch(env: Env, person: Person, now: number): Promise<WatchSlot[]> {
  const text = await kvOf(env).get(watchKvKey(person));
  if (!text) return [];
  let v: unknown;
  try {
    v = parseJson(text);
  } catch {
    return [];
  }
  if (!isUnknownArray(v)) return [];
  return v
    .map(readWatchSlot)
    .filter((s): s is WatchSlot => s !== null && !watchClosed(s, now))
    .toSorted((a, b) => `${a.date}${a.start}`.localeCompare(`${b.date}${b.start}`));
}
async function saveWatch(env: Env, person: Person, list: WatchSlot[]): Promise<void> {
  await kvOf(env).put(watchKvKey(person), JSON.stringify(list));
}
// 追加。戻り値: 'added' | 'exists' | 'full'
export async function addWatch(env: Env, person: Person, slot: WatchSlot, now: number): Promise<'added' | 'exists' | 'full'> {
  const list = await loadWatch(env, person, now);
  if (list.some((s) => watchKey(s) === watchKey(slot))) return 'exists';
  if (list.length >= WATCH_MAX) return 'full';
  await saveWatch(env, person, [...list, slot]);
  return 'added';
}
// 外す。外したら true(もう無ければ false。KV には書かない)
export async function dropWatch(env: Env, person: Person, key: string, now: number): Promise<boolean> {
  const list = await loadWatch(env, person, now);
  const next = list.filter((s) => watchKey(s) !== key);
  if (next.length === list.length) return false;
  await saveWatch(env, person, next);
  return true;
}

// ---- クラスの一覧(KV)。曜日(0 日〜6 土)ごと ----
export interface GodaiClass {
  dow: number;
  start: string;
  name: string;
  course: string;
  coach?: string;
}
const dowOf = (iso: string): number => new Date(`${iso}T00:00:00Z`).getUTCDay();

function readClass(v: unknown): GodaiClass | null {
  const slot = readWatchSlot({ date: '2000-01-01', start: prop(v, 'start'), name: prop(v, 'name'), course: prop(v, 'course'), coach: prop(v, 'coach') });
  const dow = prop(v, 'dow');
  if (!slot || typeof dow !== 'number' || !Number.isInteger(dow) || dow < 0 || dow > 6) return null;
  return { dow, start: slot.start, name: slot.name, course: slot.course, ...(slot.coach ? { coach: slot.coach } : {}) };
}
export async function loadGodaiClasses(env: Env, person: Person): Promise<GodaiClass[]> {
  const text = await kvOf(env).get(classKvKey(person));
  if (!text) return [];
  let v: unknown;
  try {
    v = parseJson(text);
  } catch {
    return [];
  }
  return isUnknownArray(v) ? v.map(readClass).filter((c): c is GodaiClass => c !== null) : [];
}
// Pi が届けた空き枠・受講予定(どちらも { date, start, name, course } を持つ配列)からクラスを足す。増えた・変わったときだけ書く
export async function saveGodaiClasses(env: Env, person: Person, raw: unknown[]): Promise<void> {
  const before = await loadGodaiClasses(env, person);
  const map = new Map(before.map((c) => [`${c.dow}:${c.course}`, c]));
  for (const r of raw) {
    const s = readWatchSlot(r);
    if (!s) continue;
    const key = `${dowOf(s.date)}:${s.course}`;
    // クラスには普段のコーチを覚える(届いていればそれを、無ければ前に覚えた名前を残す)。その日のコーチは saveDateCoaches
    const coach = coachRegular(prop(r, 'coach')) || map.get(key)?.coach;
    map.set(key, { dow: dowOf(s.date), start: s.start, name: s.name, course: s.course, ...(coach ? { coach } : {}) });
  }
  const next = [...map.values()].toSorted((a, b) => a.dow - b.dow || a.start.localeCompare(b.start) || a.course.localeCompare(b.course));
  if (JSON.stringify(next) === JSON.stringify(before.toSorted((a, b) => a.dow - b.dow || a.start.localeCompare(b.start) || a.course.localeCompare(b.course)))) return;
  await kvOf(env).put(classKvKey(person), JSON.stringify(next));
}

// ---- その日のコーチ(godai_coach_A: { "YYYY-MM-DD:コース番号": 名前 })。代講の日は代わりのコーチ ----
const coachKvKey = (person: Person): string => `godai_coach_${person}`;
export async function loadDateCoaches(env: Env, person: Person): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const text = await kvOf(env).get(coachKvKey(person));
  if (!text) return out;
  let v: unknown;
  try {
    v = parseJson(text);
  } catch {
    return out;
  }
  if (!isRecord(v)) return out;
  for (const [k, name] of Object.entries(v)) if (/^\d{4}-\d{2}-\d{2}:\d{1,8}$/.test(k) && typeof name === 'string' && name) out.set(k, name.slice(0, 20));
  return out;
}
// Pi が届けた空き枠から、その日のコーチを覚える。過ぎた日は捨てる。変わったときだけ書く
export async function saveDateCoaches(env: Env, person: Person, raw: unknown[], now: number): Promise<void> {
  const before = await loadDateCoaches(env, person);
  const today = jstTodayIso(new Date(now));
  const next = new Map([...before].filter(([k]) => k.slice(0, 10) >= today));
  for (const r of raw) {
    const s = readWatchSlot(r);
    if (s?.coach && s.date >= today) next.set(watchKey(s), s.coach);
  }
  const dump = (m: Map<string, string>): string => JSON.stringify(Object.fromEntries([...m].toSorted(([a], [b]) => a.localeCompare(b))));
  if (dump(next) === dump(before)) return;
  await kvOf(env).put(coachKvKey(person), dump(next));
}

// ---- 振替残回数(godai_left_A)。Pi が 3 時間おき・お休みや振替の直後に届ける。まだ届いていなければ null ----
const leftKvKey = (person: Person): string => `godai_left_${person}`;
export async function loadTransferLeft(env: Env, person: Person): Promise<number | null> {
  const text = await kvOf(env).get(leftKvKey(person));
  return text !== null && /^\d{1,2}$/.test(text) ? Number(text) : null;
}
export async function saveTransferLeft(env: Env, person: Person, left: number): Promise<void> {
  if (!Number.isInteger(left) || left < 0 || left > 99) return;
  if ((await loadTransferLeft(env, person)) === left) return;
  await kvOf(env).put(leftKvKey(person), String(left));
}
const MSG_NO_LEFT = 'お休みの分(振替残)は、いまは 0 回だッポ… 受ける回を選ぶか、先に「おやすみ」でお休みを入れてほしいクル\n(数は最大 3 時間遅れだッポ)';

// ---- ボタンの data ----
// p = 日付を選ぶ / a = クラスを選んだ(→「振替元を選ぶ」)/ u = 使う回を選んだ(→ 見張りに入れる)/ d = 解除
type Kind = 'p' | 'a' | 'u' | 'd';
interface Data {
  kind: Kind;
  date: string; // "YYYY-MM-DD" または ''
  course: string; // コース番号 または ''
  source: string; // 振替元にする受講予定の回 "YYYY-MM-DD"。お休みの分を振り替える・関係ないときは ''
  exp: number;
}
const ymdOf = (iso: string): string => (iso ? iso.replaceAll('-', '') : '-');
const isoOf = (ymd: string): string => (ymd === '-' ? '' : `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`);
async function sign(env: Env, kind: Kind, date: string, course: string, now: number, source = ''): Promise<string> {
  return signShort(env.BOOKING_SIGNING_SECRET, `${WATCH_PREFIX}${kind}|${ymdOf(date)}|${course || '-'}|${ymdOf(source)}|${Math.floor(now / 1000) + DATA_TTL_SEC}`);
}
async function verify(env: Env, data: string): Promise<Data | null> {
  const body = await verifyShort(env.BOOKING_SIGNING_SECRET, data);
  if (!body?.startsWith(WATCH_PREFIX)) return null;
  const f = body.split('|');
  // 振替元の欄が無い形(5 つ。2026-12-11 の最初の版のカード)も読む
  const [, kind, ymd, course, src, exp] = f.length === 5 ? [f[0], f[1], f[2], f[3], '-', f[4]] : f;
  if ((f.length !== 5 && f.length !== 6) || (kind !== 'p' && kind !== 'a' && kind !== 'u' && kind !== 'd') || ymd === undefined || course === undefined || src === undefined || exp === undefined) return null;
  if (!/^(\d{8}|-)$/.test(ymd) || !/^(\d{1,8}|-)$/.test(course) || !/^(\d{8}|-)$/.test(src) || !/^\d+$/.test(exp)) return null;
  return { kind, date: isoOf(ymd), course: course === '-' ? '' : course, source: isoOf(src), exp: Number(exp) };
}

// ---- カード ----(共通の部品は godai-ui.ts。並べ方は「よやく」と同じ日付タイル)
const dateTime = (s: { date: string; start: string }): string => restSlotText({ ...s, name: '' }).trim();
const addDays = (iso: string, n: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// 見張り中の 1 枠(2026-12-11 本人指定の形。同日に日付タイルの形も試したが、本人が「元の方が良い」と判断して戻した):
// 左に「振替先」「振替元」の見出しを縦にそろえ、どちらも 日時 + コーチ名。振替先だけ大きく太く。
// 前日・当日の枠には有料の札。右に「解除」(行のどこを押しても解除)
interface Pair {
  title: string;
  sub: string;
}
const LABEL_W = '44px';
function watchRow(to: Pair, from: Pair, paid: boolean, action: Action, first: boolean): FlexBox {
  const pair = (name: string, p: Pair, main: boolean): FlexBox => ({
    type: 'box',
    layout: 'horizontal',
    spacing: 'md',
    margin: main ? 'none' : 'md',
    contents: [
      { type: 'box', layout: 'vertical', width: LABEL_W, flex: 0, paddingTop: main ? '3px' : '1px', contents: [txt(name, { size: 'xs', color: COLOR_MUTED })] },
      {
        type: 'box',
        layout: 'vertical',
        flex: 1,
        contents: [
          // 字の大きさは元のまま(lg にすると「12/12(土) 13:00」が幅に入らない)
          txt(p.title, main ? { size: 'md', weight: 'bold', color: COLOR_TEXT, adjustMode: 'shrink-to-fit' } : { size: 'sm', color: COLOR_TEXT, adjustMode: 'shrink-to-fit' }),
          ...(p.sub ? [txt(p.sub, { size: 'sm', color: COLOR_SUB, margin: 'xs', adjustMode: 'shrink-to-fit' })] : []),
        ],
      },
    ],
  });
  const badge: FlexBox = {
    type: 'box',
    layout: 'horizontal',
    margin: 'md',
    spacing: 'md',
    contents: [
      { type: 'box', layout: 'vertical', width: LABEL_W, flex: 0, contents: [{ type: 'filler' }] },
      { type: 'box', layout: 'vertical', flex: 0, backgroundColor: '#FFF7E6', cornerRadius: 'sm', paddingTop: '2px', paddingBottom: '2px', paddingStart: '8px', paddingEnd: '8px', contents: [txt(`⚠ 取り消すと ${CANCEL_FEE_YEN} 円`, { size: 'xs', color: '#8A4B00' })] },
    ],
  };
  return {
    type: 'box',
    layout: 'horizontal',
    alignItems: 'center',
    margin: first ? 'lg' : 'xl',
    spacing: 'md',
    action,
    contents: [{ type: 'box', layout: 'vertical', flex: 1, contents: [pair('振替先', to, true), pair('振替元', from, false), ...(paid ? [badge] : [])] }, pill('解除', 'drop')],
  };
}

// 見張り中の枠のカード(note = 直前の操作の結果を 1 行)。件数は帯の右
export async function buildTransferListReply(env: Env, { now = Date.now(), note = '' }: { now?: number | undefined; note?: string | undefined } = {}): Promise<Reply> {
  if (!env.BOOKING_SIGNING_SECRET || !env.BOOKING_KV) return { text: MSG_TRANSFER_UNAVAILABLE };
  const [list, stored, left] = await Promise.all([loadWatch(env, TRANSFER_PERSON, now), loadGodaiLessons(env, TRANSFER_PERSON).catch(() => null), loadTransferLeft(env, TRANSFER_PERSON)]);
  const body: FlexComponent[] = [];
  if (note) body.push(noteBox(note));
  if (list.length === 0) body.push(emptyLine('見張り中の枠はないッポ'));
  for (const [i, s] of list.entries()) {
    if (i > 0) body.push(separator());
    const data = await sign(env, 'd', s.date, s.course, now);
    // 振替元: 受ける回なら日時とコーチ(手元の受講予定から)、無ければお休みの分と残りの回数
    const lesson = s.source ? stored?.lessons.find((l) => l.date === s.source && l.start === s.sourceStart) : undefined;
    const from = sourceText(s) ? { title: sourceText(s), sub: lesson?.coach || lesson?.name || '' } : { title: 'お休みの分', sub: left === null ? '古い回から使う' : `残り ${left} 回` };
    body.push(watchRow({ title: dateTime(s), sub: s.coach || s.name }, from, cancelPaid(s, now), { type: 'postback', label: '解除', data, displayText: `${dateTime(s)} の見張りを解除` }, i === 0));
  }
  // 当日の枠も選べる(開始の 1 時間前まで)
  const today = jstTodayIso(new Date(now));
  body.push({
    type: 'button',
    style: 'secondary',
    height: 'sm',
    margin: 'xl',
    action: { type: 'datetimepicker', label: '＋ 枠を追加', data: await sign(env, 'p', '', '', now), mode: 'date', initial: today, min: today, max: addDays(today, PICK_MAX_DAYS) },
  });
  body.push(hint('空きが出たら自動で振り替えるッポ(見張るのは開始の 1 時間前まで)'));
  const lines = list.map((s) => `${watchSlotText(s)}${sourceText(s) ? ` ← ${sourceText(s)} の回` : ''}`);
  return { flex: bubble('🔁 スクールの振替', `見張り中 ${list.length}件`, body, `振替の見張り: ${lines.join(' / ') || 'なし'}`), text: `${note ? `${note}\n` : ''}見張り中の枠:\n${lines.join('\n') || 'なし'}` };
}

// 日付を選んだ後の、その曜日のクラスのカード: [選んだ日のタイル] 時刻 / コーチ名 [見張る]
async function buildPickReply(env: Env, date: string, now: number): Promise<Reply> {
  const day = restSlotText({ date, start: '', name: '' }).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { text: '日付を読めなかったッポ… 「ふりかえ」からやり直してほしいクル' };
  const [classes, watching, lessons, coaches] = await Promise.all([loadGodaiClasses(env, TRANSFER_PERSON), loadWatch(env, TRANSFER_PERSON, now), loadGodaiLessons(env, TRANSFER_PERSON).catch(() => null), loadDateCoaches(env, TRANSFER_PERSON)]);
  // その日のコーチ(代講なら代わりの人)→ 分からなければ普段のコーチ → それも無ければコース名
  const label = (c: GodaiClass): string => coaches.get(`${date}:${c.course}`) || c.coach || c.name;
  const mine = new Set((lessons?.lessons ?? []).filter((l) => l.date === date && l.mark !== '△' && l.mark !== '特' && l.mark !== '□').map((l) => l.course));
  const dow = dowOf(date);
  const known = classes.filter((c) => c.dow === dow && !mine.has(c.course));
  // 開始の 1 時間前を過ぎたクラスは出さない
  const rows = known.filter((c) => !watchClosed({ date, start: c.start }, now));
  if (rows.length === 0) return { text: known.length > 0 ? `${day} のクラスは、もう見張れないッポ(見張るのは開始の 1 時間前までだッポ)` : `${day} に選べるクラスが無いッポ…(一度も空きが出ていないクラスは、まだ一覧に無いッポ)` };
  const entries: Entry[] = [];
  for (const c of rows) {
    const already = watching.some((s) => watchKey(s) === watchKey({ date, course: c.course }));
    const data = await sign(env, 'a', date, c.course, now);
    // 見張り中のクラスも押せる(振り替える回を選び直せる。同じ枠なら「もう見張っている」と返る)
    entries.push({ title: c.start, badge: already ? { label: '見張り中', tone: 'off' } : null, sub: label(c), right: already ? null : pill('見張る', 'go'), action: { type: 'postback', label: '見張る', data, displayText: `${day} ${c.start} を見張る` } });
  }
  const body: FlexComponent[] = [tileRows(dayTile(date), entries)];
  if (cancelPaid({ date }, now)) body.push(warnBox(`⚠ 前日・当日の枠だッポ。振り替えたあとに取り消すと ${CANCEL_FEE_YEN} 円かかるッポ`));
  return { flex: bubble('🔁 見張るクラスを選ぶ', null, body, `${day} のクラス: ${rows.map((c) => `${c.start} ${label(c)}`).join(' / ')}`), text: rows.map((c) => `${c.start} ${label(c)}`).join('\n') };
}

// クラスを選んだ後の「振替元を選ぶ」のカード。上に振替先(1 件の明細なので表の形)、下にお休みの分(振替残)と、これから受ける回
async function buildSourceReply(env: Env, target: WatchSlot, now: number): Promise<Reply> {
  const [stored, left] = await Promise.all([loadGodaiLessons(env, TRANSFER_PERSON).catch(() => null), loadTransferLeft(env, TRANSFER_PERSON)]);
  // これから受ける回(○)。開始の 1 時間前を過ぎた回と、振替先と同じ枠は出さない
  const lessons = (stored?.lessons ?? []).filter((l) => l.mark === '○' && !watchClosed(l, now) && watchKey(l) !== watchKey(target)).slice(0, 8);
  const body: FlexComponent[] = [{ ...tableRow('振替先', watchSlotText(target), { strong: true }), margin: 'lg' }, { type: 'separator', color: '#E5E7EB', margin: 'lg' }];
  const use = (): FlexBox => pill('選ぶ', 'go');
  // 振替残が 0 回なら、お休みの分は選べない(押しても何も起きない行にする)。数がまだ届いていなければ、数を出さずに選べる
  const none = left === 0;
  body.push(
    tileRows(wordTile(left === null ? '−' : `${left}回`, '残り', none), [
      {
        title: 'お休みの分',
        sub: none ? 'いまは選べないッポ' : '古い回から使うッポ',
        right: none ? null : use(),
        action: none ? null : { type: 'postback', label: '選ぶ', data: await sign(env, 'u', target.date, target.course, now), displayText: 'お休みの分を振り替える' },
        dim: none,
      },
    ])
  );
  for (const l of lessons) {
    body.push(separator());
    body.push(tileRows(dayTile(l.date), [{ title: l.start, sub: l.coach || l.name, right: use(), action: { type: 'postback', label: '選ぶ', data: await sign(env, 'u', target.date, target.course, now, l.date), displayText: `${dateTime(l)} の回を振り替える` } }]));
  }
  const lines = [`お休みの分(振替残${left === null ? '' : ` ${left} 回`})`, ...lessons.map((l) => `${dateTime(l)} の回`)];
  return { flex: bubble('🔁 振替元を選ぶ', null, body, `振替元を選ぶ: ${lines.join(' / ')}`), text: lines.join('\n') };
}

// ---- ボタン(postback)への返信 ----
export async function handleTransferPostback(env: Env, data: string, params: unknown, { now = Date.now() }: { now?: number | undefined } = {}): Promise<Reply | null> {
  if (!env.BOOKING_SIGNING_SECRET || !env.BOOKING_KV) return { text: MSG_TRANSFER_UNAVAILABLE };
  const token = await verify(env, data);
  if (!token) {
    console.warn('[transfer] 署名不正の postback を無視しました');
    return null;
  }
  if (token.exp * 1000 < now) return { text: MSG_TRANSFER_EXPIRED };
  if (token.kind === 'p') {
    const picked = isRecord(params) && typeof params.date === 'string' ? params.date : '';
    return buildPickReply(env, picked, now);
  }
  const key = watchKey(token);
  if (token.kind === 'd') {
    const dropped = await dropWatch(env, TRANSFER_PERSON, key, now);
    console.log(`[transfer] 解除: ${key} (${dropped ? '外した' : 'もう無い'})`);
    return buildTransferListReply(env, { now, note: dropped ? '見張りを解除したッポ' : 'その枠はもう見張っていないッポ' });
  }
  // 追加: コース名と開始時刻は、手元のクラスの一覧から(data には入れていない)
  const cls = (await loadGodaiClasses(env, TRANSFER_PERSON)).find((c) => c.course === token.course && c.dow === dowOf(token.date));
  if (!cls || watchClosed({ date: token.date, start: cls.start }, now)) return { text: 'その枠は見張れないッポ…(見張るのは開始の 1 時間前までだッポ)「ふりかえ」からやり直してほしいクル' };
  const coach = (await loadDateCoaches(env, TRANSFER_PERSON)).get(key) || cls.coach;
  const target: WatchSlot = { date: token.date, start: cls.start, name: cls.name, course: cls.course, ...(coach ? { coach } : {}) };
  if (token.kind === 'a') return buildSourceReply(env, target, now);
  // 使う回を選んだ: 受ける回なら、いまも受講予定(○)にあって締切前かを確かめる
  let slot = target;
  if (!token.source && (await loadTransferLeft(env, TRANSFER_PERSON)) === 0) return { text: MSG_NO_LEFT };
  if (token.source) {
    const stored = await loadGodaiLessons(env, TRANSFER_PERSON).catch(() => null);
    const lesson = stored?.lessons.find((l) => l.date === token.source && l.mark === '○' && watchKey(l) !== key);
    if (!lesson || watchClosed(lesson, now)) return { text: 'その回はもう使えないッポ…(お休み済み・開始の 1 時間前を過ぎた、など)「ふりかえ」からやり直してほしいクル' };
    slot = { ...target, source: lesson.date, sourceStart: lesson.start };
  }
  const result = await addWatch(env, TRANSFER_PERSON, slot, now);
  console.log(`[transfer] 追加: ${key} (${result})`);
  const note = result === 'added' ? `見張りに追加したッポ\n${watchSlotText(slot)}` : result === 'exists' ? 'その枠はもう見張っているッポ' : `見張れるのは ${WATCH_MAX} 枠までだッポ。どれか解除してほしいクル`;
  return buildTransferListReply(env, { now, note });
}
