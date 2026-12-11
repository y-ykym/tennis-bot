// ============================================================
// テニススクール(GODAI)の「空いたら振替」を LINE から頼む(2026-12-11)。
//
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
import { TRANSFER_COMMAND_TEXT, WATCH_PREFIX, WATCH_MAX, watchKey, watchClosed, cancelPaid, readWatchSlot, watchSlotText, coachRegular, CANCEL_FEE_YEN } from '../../lib/godai-transfer.ts';
import type { WatchSlot } from '../../lib/godai-transfer.ts';
import { restSlotText } from '../../lib/godai-rest.ts';
import { signShort, verifyShort } from './cancel-token.ts';
import { header } from './flex.ts';
import { jstTodayIso } from './format.ts';
import { loadGodaiLessons } from './godai-rest.ts';
import { isRecord, isUnknownArray, kvOf, parseJson, prop } from './guard.ts';
import type { Action, Env, FlexBox, FlexComponent, FlexMessage, FlexText, Person, Reply, TextExtra } from './types.ts';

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

// ---- ボタンの data ----
type Kind = 'p' | 'a' | 'd';
interface Data {
  kind: Kind;
  date: string; // "YYYY-MM-DD" または ''
  course: string; // コース番号 または ''
  exp: number;
}
async function sign(env: Env, kind: Kind, date: string, course: string, now: number): Promise<string> {
  return signShort(env.BOOKING_SIGNING_SECRET, `${WATCH_PREFIX}${kind}|${date ? date.replaceAll('-', '') : '-'}|${course || '-'}|${Math.floor(now / 1000) + DATA_TTL_SEC}`);
}
async function verify(env: Env, data: string): Promise<Data | null> {
  const body = await verifyShort(env.BOOKING_SIGNING_SECRET, data);
  if (!body?.startsWith(WATCH_PREFIX)) return null;
  const f = body.split('|');
  const [, kind, ymd, course, exp] = f;
  if (f.length !== 5 || (kind !== 'p' && kind !== 'a' && kind !== 'd') || ymd === undefined || course === undefined || exp === undefined) return null;
  if (!/^(\d{8}|-)$/.test(ymd) || !/^(\d{1,8}|-)$/.test(course) || !/^\d+$/.test(exp)) return null;
  return { kind, date: ymd === '-' ? '' : `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`, course: course === '-' ? '' : course, exp: Number(exp) };
}

// ---- カード ----
const COLOR_HEADER_BG = '#1F2A44';
const COLOR_TEXT = '#111827';
const COLOR_SUB = '#4B5563';
const COLOR_MUTED = '#6B7280';
const COLOR_LINE = '#E5E7EB';
const COLOR_PILL_BG = '#E8EDF5';
const COLOR_PILL_FG = '#1F2A44';
const COLOR_DROP_BG = '#FDECEC';
const COLOR_DROP_FG = '#B91C1C';

const text = (str: unknown, extra: TextExtra = {}): FlexText => ({ type: 'text', text: String(str), ...extra });
const pill = (label: string, bg: string, fg: string): FlexBox => ({
  type: 'box',
  layout: 'vertical',
  flex: 0,
  justifyContent: 'center',
  contents: [{ type: 'box', layout: 'vertical', backgroundColor: bg, cornerRadius: 'md', paddingTop: '4px', paddingBottom: '4px', paddingStart: '10px', paddingEnd: '10px', contents: [text(label, { size: 'xs', weight: 'bold', color: fg, align: 'center' })] }],
});
// 1 行: 左に 2 段(太字 + 小さい字)、右にピル。行のどこを押しても action
function row(title: string, sub: string, right: FlexBox, action: Action, first: boolean): FlexBox {
  return {
    type: 'box',
    layout: 'horizontal',
    margin: first ? 'lg' : 'md',
    paddingTop: '4px',
    paddingBottom: '4px',
    spacing: 'md',
    action,
    contents: [
      { type: 'box', layout: 'vertical', flex: 1, contents: [text(title, { size: 'md', weight: 'bold', color: COLOR_TEXT, adjustMode: 'shrink-to-fit' }), text(sub, { size: 'sm', color: COLOR_SUB, margin: 'xs', adjustMode: 'shrink-to-fit' })] },
      right,
    ],
  };
}
const bubble = (title: string, body: FlexComponent[], altText: string): FlexMessage => ({
  type: 'flex',
  altText: altText.slice(0, 400),
  contents: { type: 'bubble', size: 'mega', header: header(title, null, COLOR_HEADER_BG), body: { type: 'box', layout: 'vertical', paddingAll: '16px', paddingTop: '4px', backgroundColor: '#FFFFFF', contents: body } },
});
const dateTime = (s: { date: string; start: string }): string => restSlotText({ ...s, name: '' }).trim();
const addDays = (iso: string, n: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// 見張り中の枠のカード(note = 直前の操作の結果を 1 行)
export async function buildTransferListReply(env: Env, { now = Date.now(), note = '' }: { now?: number | undefined; note?: string | undefined } = {}): Promise<Reply> {
  if (!env.BOOKING_SIGNING_SECRET || !env.BOOKING_KV) return { text: MSG_TRANSFER_UNAVAILABLE };
  const list = await loadWatch(env, TRANSFER_PERSON, now);
  const body: FlexComponent[] = [];
  if (note) body.push(text(note, { size: 'sm', weight: 'bold', color: COLOR_TEXT, margin: 'lg', wrap: true }));
  body.push(text('見張り中の枠', { size: 'sm', weight: 'bold', color: COLOR_MUTED, margin: 'lg' }));
  if (list.length === 0) body.push(text('なし', { size: 'md', color: COLOR_MUTED, margin: 'sm' }));
  for (const [i, s] of list.entries()) {
    if (i > 0) body.push({ type: 'separator', color: COLOR_LINE, margin: 'md' });
    const data = await sign(env, 'd', s.date, s.course, now);
    body.push(row(dateTime(s), `${s.coach || s.name}${cancelPaid(s, now) ? ' ⚠ 取消は有料' : ''}`, pill('解除', COLOR_DROP_BG, COLOR_DROP_FG), { type: 'postback', label: '解除', data, displayText: `${dateTime(s)} の見張りを解除` }, i === 0));
  }
  // 当日の枠も選べる(開始の 1 時間前まで)
  const today = jstTodayIso(new Date(now));
  const min = today;
  body.push({ type: 'separator', color: COLOR_LINE, margin: 'lg' });
  body.push({
    type: 'button',
    style: 'secondary',
    height: 'sm',
    margin: 'lg',
    action: { type: 'datetimepicker', label: '＋ 枠を追加', data: await sign(env, 'p', '', '', now), mode: 'date', initial: min, min, max: addDays(today, PICK_MAX_DAYS) },
  });
  body.push(text(`空きが出たら、お休みの分(振替残)を使って自動で振替するッポ。見張るのは開始の 1 時間前までだッポ。前日・当日に振替した枠は、取消に ${CANCEL_FEE_YEN} 円かかるッポ`, { size: 'xs', color: COLOR_MUTED, margin: 'lg', wrap: true }));
  const lines = list.map((s) => watchSlotText(s));
  return { flex: bubble('🔁 スクールの振替', body, `振替の見張り: ${lines.join(' / ') || 'なし'}`), text: `${note ? `${note}\n` : ''}見張り中の枠:\n${lines.join('\n') || 'なし'}` };
}

// 日付を選んだ後の、その曜日のクラスのカード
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
  const paid = cancelPaid({ date }, now);
  const body: FlexComponent[] = [text(`${day} のクラス`, { size: 'sm', weight: 'bold', color: COLOR_MUTED, margin: 'lg' })];
  for (const [i, c] of rows.entries()) {
    if (i > 0) body.push({ type: 'separator', color: COLOR_LINE, margin: 'md' });
    const already = watching.some((s) => watchKey(s) === watchKey({ date, course: c.course }));
    const data = await sign(env, 'a', date, c.course, now);
    body.push(row(c.start, label(c), already ? pill('見張り中', '#F3F4F6', COLOR_MUTED) : pill('見張る', COLOR_PILL_BG, COLOR_PILL_FG), { type: 'postback', label: '見張る', data, displayText: `${day} ${c.start} を見張る` }, i === 0));
  }
  if (paid) {
    body.push({ type: 'box', layout: 'vertical', margin: 'lg', backgroundColor: '#FFF7E6', cornerRadius: 'md', paddingAll: '10px', contents: [text(`⚠ 前日・当日の枠だッポ。振替したあとに取り消すと ${CANCEL_FEE_YEN} 円かかるッポ`, { size: 'sm', color: '#8A4B00', wrap: true })] });
  }
  body.push(text('見張るクラスをタップするッポ。いま空いていれば、10 分以内に振替するッポ', { size: 'xs', color: COLOR_MUTED, margin: 'xl', wrap: true }));
  return { flex: bubble('🔁 見張る枠を選ぶ', body, `${day} のクラス: ${rows.map((c) => `${c.start} ${label(c)}`).join(' / ')}`), text: rows.map((c) => `${c.start} ${label(c)}`).join('\n') };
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
  const slot: WatchSlot = { date: token.date, start: cls.start, name: cls.name, course: cls.course, ...(coach ? { coach } : {}) };
  const result = await addWatch(env, TRANSFER_PERSON, slot, now);
  console.log(`[transfer] 追加: ${key} (${result})`);
  const note = result === 'added' ? `${watchSlotText(slot)} を見張るッポ` : result === 'exists' ? 'その枠はもう見張っているッポ' : `見張れるのは ${WATCH_MAX} 枠までだッポ。どれか解除してほしいクル`;
  return buildTransferListReply(env, { now, note });
}
