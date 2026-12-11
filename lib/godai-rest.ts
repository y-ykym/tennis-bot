// ============================================================
// テニススクール(GODAI)の「お休み」を LINE から頼むときの、Worker と Pi の共通部品(2026-12-11)。
//
//   LINE「おやすみ」→ Worker が受講予定のカード(行をタップ)→ 確認カード「はい」→ Worker が Pi の POST /godai-rest に頼む
//   → Pi が GODAI に登録(lib/godai.ts の requestGodaiRest)→ 結果の文面を返す(遅ければ Pi が LINE に push)
//
// ボタンの data(署名は Worker が付ける・確かめる。worker/src/godai-rest.ts):
//   'g|<c 確認カードを出す | y 登録する>|<YYYYMMDD>|<コース番号>|<年月度>|<HHMM>|<コース名>|<期限 unix 秒>.<署名>'
//   Pi は Worker からの依頼(通信ごとの署名つき)の中でしか受け取らないので、ここでは形だけを読む
//
// Worker も読むので、Node 専用の機能は使わない・何も import しない。
// ============================================================

// 合言葉。台帳(lib/quick-reply.ts の COMMANDS = へるぷカードの行)には載せない(へるぷカードを変えないため)。ボタン列には 2026-12-11 に足した(lib/quick-reply.ts の SCHOOL_BUTTONS)
export const REST_COMMAND_TEXT = 'おやすみ';
export const REST_PREFIX = 'g|';
// お休みの連絡は開始 30 分前まで(GODAI の決まり)。余裕を見て 35 分前で締める(Pi の登録に数秒かかるため)
export const REST_DEADLINE_MIN = 35;

export interface RestLesson {
  date: string; // "YYYY-MM-DD"
  start: string; // "HH:MM"
  name: string; // コース名
  course: string;
  getudo: string;
}
export interface RestData extends RestLesson {
  kind: 'c' | 'y';
  exp: number;
}

// 署名の前の部分(body)を作る。使えない文字があれば例外
export function restBody(kind: 'c' | 'y', l: RestLesson, exp: number): string {
  const fields = [l.date.replaceAll('-', ''), l.course, l.getudo, l.start.replace(':', ''), l.name, String(exp)];
  if (!/^\d{8}$/.test(fields[0] ?? '') || !/^\d{1,8}$/.test(l.course) || !/^\d{6}$/.test(l.getudo) || !/^\d{4}$/.test(fields[3] ?? '')) throw new Error('お休みのボタン: コマの形が不正です');
  if (!l.name || l.name.length > 20 || /[|.]/.test(l.name)) throw new Error('お休みのボタン: コース名に使えない文字があります');
  return `${REST_PREFIX}${kind}|${fields.join('|')}`;
}

// data(署名つき・署名なしのどちらでも)→ 中身。形が違えば null。署名は確かめない
export function parseRestData(data: unknown): RestData | null {
  if (typeof data !== 'string' || !data.startsWith(REST_PREFIX)) return null;
  const dot = data.lastIndexOf('.');
  const f = (dot < 0 ? data : data.slice(0, dot)).split('|');
  const [, kind, ymd, course, getudo, hhmm, name, exp] = f;
  if (f.length !== 8 || (kind !== 'c' && kind !== 'y')) return null;
  if (ymd === undefined || course === undefined || getudo === undefined || hhmm === undefined || name === undefined || exp === undefined) return null;
  if (!/^\d{8}$/.test(ymd) || !/^\d{1,8}$/.test(course) || !/^\d{6}$/.test(getudo) || !/^\d{4}$/.test(hhmm) || !name || !/^\d+$/.test(exp)) return null;
  return {
    kind,
    date: `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`,
    start: `${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}`,
    name,
    course,
    getudo,
    exp: Number(exp),
  };
}

// そのコマの開始時刻(JST)を unix ミリ秒で
export function lessonStartMs(l: { date: string; start: string }): number {
  return Date.parse(`${l.date}T${l.start}:00+09:00`);
}
// お休みの締切を過ぎたか(時刻が読めなければ「過ぎた」扱い = 送らない)
export function restClosed(l: { date: string; start: string }, now: number): boolean {
  const start = lessonStartMs(l);
  return !Number.isFinite(start) || now > start - REST_DEADLINE_MIN * 60 * 1000;
}

// "12/23(水) 20:25 水N2C"
export function restSlotText(l: { date: string; start: string; name: string }): string {
  const [y = NaN, m = NaN, d = NaN] = l.date.split('-').map(Number);
  const dow = '日月火水木金土'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] ?? '';
  return `${m}/${d}(${dow}) ${l.start} ${l.name}`;
}

// Pi が GODAI に頼んだ結果(requestGodaiRest の status)→ LINE に返す文面
export function restResultText(status: string, l: RestLesson): string {
  const slot = restSlotText(l);
  switch (status) {
    case 'done':
      return `🛌 お休みにしたッポ\n${slot}\nカレンダーの予定も消しておくッポ`;
    case 'dry':
      return `(お試し)確認画面まで進めたッポ。登録はしていないッポ\n${slot}`;
    case 'not_open':
      return `この回は、もうお休みか振替になっているッポ\n${slot}`;
    case 'not_found':
      return `この回は受講予定に見つからなかったッポ…\n${slot}\n「おやすみ」からやり直してほしいクル`;
    case 'no_button':
      return `この回はお休みにできなかったッポ…(締切を過ぎたかもしれないッポ)\n${slot}\nスクールに電話で連絡してほしいクル`;
    case 'unknown':
      return `お休みを送ったけど、結果を確かめられなかったッポ…\n${slot}\nスクールのマイページで確かめてほしいクル`;
    case 'auth':
      return 'スクールのサイトにログインできなかったッポ… お休みにはしていないッポ。マイページから操作してほしいクル';
    case 'closed':
      return `この回はお休みの締切(開始の 30 分前)を過ぎているッポ\n${slot}\nスクールに電話で連絡してほしいクル`;
    case 'off':
      return 'お休みの機能はいま止まっているッポ。スクールのマイページから操作してほしいクル';
    default:
      return `お休みにできなかったッポ…\n${slot}\nスクールのマイページから操作してほしいクル`;
  }
}
