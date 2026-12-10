// ============================================================
// 「せってい」への返信カード(bot の設定メニュー)。flex.ts と同じ配色・部品の考え方
//
//   2026-09-25 まで合言葉は「じどう」で、除外日・除外枠の一覧が主だった。中身は bot の設定全般
//   (自動予約の ON/OFF・空き通知カードの ON/OFF・除外日・除外枠)なので、合言葉を「せってい」にし、
//   打ち込みが必要だったスイッチ(「じどうおん」など)もこのカードのボタンから切り替えられる設定メニューにした。
//   スイッチのボタンは message アクション(押すとその合言葉が送られる)。署名も有効期限も要らず、
//   古いカードから押しても「ON にする」「OFF にする」と向きが決まっているので結果は同じ
//
//   ┌──────────────────────────────────┐
//   │ ⚙️ 設定                      9/25 現在 │  ← 濃紺ヘッダー
//   ├──────────────────────────────────┤
//   │ ┌ 自動予約                   ■OFF にする┐ │  ← 薄いグレーの枡。ボタンは濃紺の塗り
//   │ │ [ON] 稼働中(最終チェック 10:31)         │ │  ← 2 行目に 緑/赤 のバッジと説明
//   │ └──────────────────────────────┘ │
//   │ ┌ 空き通知カード              ■OFF にする┐ │
//   │ │ [ON] 新しい空きをカードで知らせます       │ │
//   │ └──────────────────────────────┘ │
//   │ ───────────────────────────────── │
//   │ 除外日                          ■＋ 追加 │  ← 見出しの右に濃紺の「＋ 追加」(日付ピッカー)。2026-10-25 にフッターから移動
//   │ この日は自動予約も空き通知もしない           │     (フッターに横並びだと iPhone で「除外日を…」と文字が切れた)
//   │  9/27(土)                         [解除] │
//   │ 除外枠                                   │
//   │ この枠は空きが出ても取らない                │
//   │  9/27(土) 13:00 大島小松川公園         [解除] │
//   │ 追加枠                             ■＋ 追加 │  ← 2026-10-25 追加(11-03 に「対象に追加した枠」から改名)(10-15〜10-25 は日単位の「ペナルティ期間でも予約する日」だった)。日時ピッカー
//   │ ペナルティ期間でも、この枠だけは…           │
//   │ 9/26(金)  ⚠ 取消にペナルティ               │  ← 日ごとにまとめ、⚠ は日付の行に 1 回(ペナルティ期間の日だけ)
//   │   13:00〜15:00 亀戸中央              [解除] │  ← 「公園」を省いて折り返さないように
//   │   15:00〜17:00 大島小松川            [解除] │
//   └──────────────────────────────────┘
//   フッターの「↻ 更新」は 2026-11-10 に外した(本人決定。「せってい」はクイックリプライから送れる)。同日に説明文も短くした
//
//   「追加枠」の「＋ 追加」で日を選ぶと、時間帯とコートを選ぶカード(buildPickFlex)が返り、押して ✓ を付けて「決定」で確定する
// ============================================================

import type { Action, FlexBox, FlexComponent, FlexMessage, FlexText, TextExtra } from './types.ts';

// スイッチの表示に使う状態(auto.ts の autoStatus の結果に、LINE のスイッチ 2 つを足したもの)
export interface SwitchStatus {
  enabled?: boolean | undefined; // 自動予約のスイッチ。false = LINE で OFF にした
  notifyEnabled?: boolean | undefined; // 空き通知カードのスイッチ。false = OFF
  alive?: boolean | undefined;
  active?: boolean | undefined;
  mode?: string | null | undefined;
  lastSeenAt?: number | null | undefined;
}
// スイッチ 1 つの見せ方(on: スイッチが ON か。detail: 状態の説明。color: 説明の色)
interface SwitchView {
  on: boolean;
  detail: string;
  color: string;
}
// 除外日の 1 行
export interface DateRow {
  date: string;
  removeData: string; // 「解除」ボタンの postback data
}
// 除外枠・追加枠の 1 行
export interface SlotRow {
  date: string;
  start: string;
  end?: string | null | undefined;
  facility?: string | null | undefined;
  penalty?: boolean | undefined; // 追加枠だけ: 利用日がペナルティ期間
  removeData: string;
}
// 「せってい」カードの中身
export interface SettingsModel {
  status: SwitchStatus;
  dates: DateRow[];
  slots: SlotRow[];
  allowSlots?: SlotRow[] | undefined;
  addData: string; // 除外日の日付ピッカーの postback data
  addSlotData?: string | null | undefined; // 追加枠の日付ピッカーの postback data
  today: string;
  maxDate: string;
  note?: string | null | undefined;
}
// 時間帯の 1 行。blocked = 既に予約がある時間帯(押せないので data は無い)
export type HourRow = { hour: number; label: string; selected: boolean; blocked?: false; data: string } | { hour: number; label: string; selected: false; blocked: true; data: null };
// コートの 1 行
export interface ParkRow {
  park: string;
  name: string;
  selected: boolean;
  data: string;
}
// 時間帯とコートを選ぶカードの中身
export interface PickModel {
  date: string;
  penalty: boolean;
  hours: HourRow[];
  parks: ParkRow[];
  count: number;
  confirmData?: string | null | undefined;
  warn?: string | null | undefined;
}

// スイッチのボタンが送る合言葉(auto.ts の AUTO_ON_TEXT ほかと同じ値。auto.ts → auto-flex.ts の一方向 import を保つため、ここにも書く)
const AUTO_ON_TEXT = 'じどうおん';
const AUTO_OFF_TEXT = 'じどうおふ';
const NOTIFY_ON_TEXT = 'つうちおん';
const NOTIFY_OFF_TEXT = 'つうちおふ';

const COLOR_HEADER_BG = '#1F2A44';
const COLOR_TEXT = '#111827';
const COLOR_SUB = '#4B5563';
const COLOR_MUTED = '#6B7280'; // 補足の灰(白地でコントラスト 4.83。以前の #9CA3AF は 2.54)
const COLOR_LINE = '#E5E7EB';
const COLOR_PILL_BG = '#E8EDF5';
const COLOR_PANEL_BG = '#F3F4F6';
const COLOR_PILL_FG = '#1F2A44';
const COLOR_OK = '#15803D';
const COLOR_NG = '#B91C1C';
const COLOR_NOTE_BG = '#ECFDF5';
const COLOR_NOTE_FG = '#065F46';
const MAX_ROWS = 15;
const DOW = ['日', '月', '火', '水', '木', '金', '土'];

const text = (str: unknown, extra: TextExtra = {}): FlexText => ({ type: 'text', text: String(str), ...extra });
function fmtDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  // 欠けた部分は NaN として計算する(JavaScript が undefined を数値にしたときと同じ結果)
  return `${m}/${d}(${DOW[new Date(Date.UTC(y ?? NaN, (m ?? NaN) - 1, d ?? NaN)).getUTCDay()]})`;
}
const fmtTime = (hhmm: string): string => String(hhmm).replace(/^0/, '');
// Number(ms): null は 0、undefined は NaN として計算する(JavaScript が足し算でするのと同じ)
const jstHHMM = (ms: number | null | undefined): string => new Date(Number(ms) + 9 * 3600 * 1000).toISOString().slice(11, 16);

// 自動予約の行。スイッチ(LINE で切り替えられる)と、Pi の実際の状態(情報)を分けて出す
//   on: スイッチが ON か。detail: Pi の状態の説明。color: その説明の色(予約できる状態なら緑、そうでなければ赤)
export function autoSwitchView(status: SwitchStatus): SwitchView {
  // LINE で OFF にした直後は Pi がまだ「稼働中」を申告していることがある(次の照会で反映)ので、スイッチの表示を優先する
  if (status.enabled === false) {
    return { on: false, detail: `停止中${status.active ? '(Pi への反映待ち 1〜3 分)' : ''}。空きは通知カードで届くッポ`, color: COLOR_NG };
  }
  if (status.alive && status.active) return { on: true, detail: `稼働中(最終チェック ${jstHHMM(status.lastSeenAt)})`, color: COLOR_OK };
  if (status.alive) {
    if (status.mode === 'dry-run') return { on: true, detail: 'Pi は照会だけの試運転(dry-run)。予約はしないッポ', color: COLOR_NG };
    if (status.mode === 'paused') return { on: true, detail: 'ON の反映待ち(1〜3 分)', color: COLOR_SUB };
    return { on: true, detail: `Pi の設定が mode=${status.mode || '?'} だから予約しないッポ`, color: COLOR_NG };
  }
  return { on: true, detail: `Pi からの合図なし${status.lastSeenAt ? `(最後は ${jstHHMM(status.lastSeenAt)})` : ''}。空きは通知カードで届くッポ`, color: COLOR_NG };
}
// 何が止まるのかが伝わるよう、止まるカードを実際の題(「🎾 新しい空き」)で名指しする(2026-11-16 本人の希望)
export function notifySwitchView(status: SwitchStatus): SwitchView {
  const on = status.notifyEnabled !== false;
  return on
    ? { on, detail: '「🎾 新しい空き」のカードを送るッポ。OFF にすると止まるッポ', color: COLOR_OK }
    : { on, detail: '「🎾 新しい空き」のカードを止めているッポ(自動予約・結果カード・予告・「よやく」は動くッポ)', color: COLOR_NG };
}

// 角丸の小さいボタン(「解除」「OFF にする」など)。filled は濃紺の塗り(スイッチ用。薄い「解除」と区別がつくように)
function pill(label: string, action: Action, { filled = false }: { filled?: boolean } = {}): FlexBox {
  return {
    type: 'box',
    layout: 'vertical',
    flex: 0,
    margin: 'lg',
    backgroundColor: filled ? COLOR_HEADER_BG : COLOR_PILL_BG,
    cornerRadius: 'xl',
    paddingTop: '9px',
    paddingBottom: '9px',
    paddingStart: '16px',
    paddingEnd: '16px',
    action,
    contents: [text(label, { size: 'xs', weight: 'bold', color: filled ? '#FFFFFF' : COLOR_PILL_FG, align: 'center' })],
  };
}
const removePill = (data: string, displayText: string): FlexBox => pill('解除', { type: 'postback', label: '解除', data, displayText });
// ON / OFF のバッジ(緑 / 赤の塗りに白文字)
const badge = (on: boolean): FlexBox => ({
  type: 'box',
  layout: 'vertical',
  flex: 0,
  backgroundColor: on ? COLOR_OK : COLOR_NG,
  cornerRadius: 'sm',
  paddingTop: '2px',
  paddingBottom: '2px',
  paddingStart: '8px',
  paddingEnd: '8px',
  contents: [text(on ? 'ON' : 'OFF', { size: 'xs', weight: 'bold', color: '#FFFFFF' })],
});

// スイッチの枡(薄いグレー): 1 行目は「名前 … [OFF にする]」、2 行目は「[ON/OFF バッジ] 状態の説明」。
// 名前・バッジ・ボタンを 1 行に並べると「空き通知カード」の行で幅が足りず重なる。説明をボタンの横に置くと細い列に
// 押し込まれて読みにくい。ボタンは message アクション(押すと合言葉が送られる)
function switchRow(title: string, view: SwitchView, { onText, offText, first = false }: { onText: string; offText: string; first?: boolean }): FlexBox {
  const label = view.on ? 'OFF にする' : 'ON にする';
  return {
    type: 'box',
    layout: 'vertical',
    margin: first ? 'md' : 'md',
    backgroundColor: COLOR_PANEL_BG,
    cornerRadius: 'md',
    paddingAll: '12px',
    paddingStart: '14px',
    paddingEnd: '12px',
    contents: [
      {
        type: 'box',
        layout: 'horizontal',
        alignItems: 'center',
        contents: [
          text(title, { size: 'md', weight: 'bold', color: COLOR_TEXT, flex: 1, gravity: 'center' }),
          pill(label, { type: 'message', label, text: view.on ? offText : onText }, { filled: true }),
        ],
      },
      {
        type: 'box',
        layout: 'horizontal',
        margin: 'md',
        alignItems: 'flex-start',
        contents: [badge(view.on), text(view.detail, { size: 'xs', color: view.color, wrap: true, flex: 1, margin: 'md' })],
      },
    ],
  };
}

// 見出し(名前 + 薄い説明)。addAction を渡すと名前の右にスイッチと同じ濃紺の「＋ 追加」ボタン(日付ピッカー)を置く
const heading = (title: string, desc: string, addAction: Action | null = null): FlexBox => ({
  type: 'box',
  layout: 'vertical',
  margin: 'xl',
  contents: [
    addAction
      ? { type: 'box', layout: 'horizontal', alignItems: 'center', contents: [text(title, { size: 'md', weight: 'bold', color: COLOR_TEXT, flex: 1, gravity: 'center' }), pill('＋ 追加', addAction, { filled: true })] }
      : text(title, { size: 'md', weight: 'bold', color: COLOR_TEXT }),
    text(desc, { size: 'xs', color: COLOR_SUB, wrap: true, margin: 'xs' }),
  ],
});
const row = (label: string, pillBox: FlexBox): FlexBox => ({ type: 'box', layout: 'horizontal', margin: 'md', alignItems: 'center', contents: [text(label, { size: 'md', color: COLOR_TEXT, flex: 1, wrap: true, gravity: 'center' }), pillBox] });
const fmtSlot = (s: SlotRow): string => `${fmtDate(s.date)} ${fmtTime(s.start)} ${s.facility}`;

// model = { status, dates: [{ date, removeData }], slots: [{ date, start, facility, reason, removeData }],
//           allowSlots: [{ date, start, facility, penalty, removeData }](追加枠。penalty = 利用日がペナルティ期間),
//           addData(除外日の日付ピッカー), addSlotData(追加枠の日付ピッカー → 時間帯とコートを選ぶカード), today, maxDate, note }
export function buildAutoSettingsFlex({ status, dates, slots, allowSlots = [], addData, addSlotData = null, today, maxDate, note = null }: SettingsModel): FlexMessage {
  const body: FlexComponent[] = [];
  if (note) {
    body.push({ type: 'box', layout: 'vertical', margin: 'md', backgroundColor: COLOR_NOTE_BG, cornerRadius: 'md', paddingAll: '10px', contents: [text(note, { size: 'sm', color: COLOR_NOTE_FG, wrap: true })] });
  }

  // スイッチ 2 つ
  body.push(switchRow('自動予約', autoSwitchView(status), { onText: AUTO_ON_TEXT, offText: AUTO_OFF_TEXT, first: true }));
  body.push(switchRow('空き通知カード', notifySwitchView(status), { onText: NOTIFY_ON_TEXT, offText: NOTIFY_OFF_TEXT }));
  body.push({ type: 'separator', color: COLOR_LINE, margin: 'xl' });

  // 除外日・除外枠。「＋ 追加」は日付ピッカー(LINE の datetimepicker)。選ぶと postback に params.date が付いて返る
  body.push(heading('除外日', 'この日は自動予約も空き通知もしないッポ', { type: 'datetimepicker', label: '＋ 追加', data: addData, mode: 'date', initial: today, min: today, max: maxDate }));
  if (dates.length === 0) body.push(text('なし', { size: 'md', color: COLOR_MUTED, margin: 'sm' }));
  dates.slice(0, MAX_ROWS).forEach((d) => body.push(row(fmtDate(d.date), removePill(d.removeData, `${fmtDate(d.date)} の除外を解除`))));
  if (dates.length > MAX_ROWS) body.push(text(`…ほか${dates.length - MAX_ROWS}件`, { size: 'xs', color: COLOR_MUTED, margin: 'sm' }));

  body.push(heading('除外枠', 'この枠は空きが出ても取らないッポ'));
  if (slots.length === 0) body.push(text('なし', { size: 'md', color: COLOR_MUTED, margin: 'sm' }));
  slots.slice(0, MAX_ROWS).forEach((s) => {
    const label = `${fmtDate(s.date)} ${fmtTime(s.start)} ${s.facility}`;
    body.push(row(label, removePill(s.removeData, `${fmtDate(s.date)} ${fmtTime(s.start)} ${s.facility} の除外を解除`)));
  });
  if (slots.length > MAX_ROWS) body.push(text(`…ほか${slots.length - MAX_ROWS}件`, { size: 'xs', color: COLOR_MUTED, margin: 'sm' }));

  // 追加枠(2026-10-25。11-03 に改名)。場所と時間を本人が指定した枠。ペナルティ期間・1 日 1 件の上限・場所の制約に関係なく取りに行く。
  // 「＋ 追加」は日付ピッカー。選ぶと params.date が付いて返り、Worker が時間帯とコートを選ぶカード(buildPickFlex)を返す
  const addSlotAction: Action | null = addSlotData ? { type: 'datetimepicker', label: '＋ 追加', data: addSlotData, mode: 'date', initial: today, min: today, max: maxDate } : null;
  body.push(heading('追加枠', 'ペナルティ期間でも自動予約する枠だッポ。1 件取れたら、その日の残りは消えるッポ', addSlotAction));
  if (allowSlots.length === 0) body.push(text('なし', { size: 'md', color: COLOR_MUTED, margin: 'sm' }));
  // 日ごとにまとめる(2026-10-25 実機: 8 枠で「10/25(日) 17:00 猿江恩賜公園 / ⚠ 取消にペナルティ」が 8 回並び、公園名も折り返して読みにくかった)。
  // 日付の行に ⚠ を 1 回だけ、枠の行は「17:00〜19:00 猿江恩賜」と短く(「公園」を省く)。一覧は date → start の順に並んでいる
  let lastDate: string | null = null;
  allowSlots.slice(0, MAX_ROWS).forEach((s) => {
    if (s.date !== lastDate) {
      lastDate = s.date;
      const head = [text(fmtDate(s.date), { size: 'sm', weight: 'bold', color: COLOR_TEXT, flex: 0 })];
      if (s.penalty) head.push(text('⚠ 取消にペナルティ', { size: 'xs', color: '#8A4B00', flex: 1, margin: 'md', gravity: 'center' }));
      body.push({ type: 'box', layout: 'horizontal', margin: 'md', alignItems: 'center', contents: head });
    }
    const end = s.end || `${String(Number(s.start.slice(0, 2)) + 2).padStart(2, '0')}:00`;
    const label = `${fmtTime(s.start)}〜${fmtTime(end)} ${String(s.facility).replace(/公園$/, '')}`;
    body.push({ type: 'box', layout: 'horizontal', margin: 'xs', alignItems: 'center', paddingStart: '8px', contents: [text(label, { size: 'md', color: COLOR_TEXT, flex: 1, wrap: true, gravity: 'center' }), { ...removePill(s.removeData, `${fmtSlot(s)} を追加枠から外す`), margin: 'md' }] });
  });
  if (allowSlots.length > MAX_ROWS) body.push(text(`…ほか${allowSlots.length - MAX_ROWS}件`, { size: 'xs', color: COLOR_MUTED, margin: 'sm' }));

  body.push(text('過ぎた日時は自動で消えるッポ', { size: 'xs', color: COLOR_SUB, wrap: true, margin: 'xl' }));

  const [, tm, td] = today.split('-').map(Number);
  return {
    type: 'flex',
    altText: autoSettingsText({ status, dates, slots, allowSlots, today }).slice(0, 400),
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'horizontal',
        backgroundColor: COLOR_HEADER_BG,
        paddingAll: '14px',
        paddingStart: '16px',
        paddingEnd: '16px',
        contents: [text('⚙️ 設定', { color: '#FFFFFF', weight: 'bold', size: 'lg', flex: 1, gravity: 'center' }), text(`${tm}/${td} 現在`, { color: '#E5E7EB', size: 'xs', flex: 0, gravity: 'center', align: 'end' })],
      },
      body: { type: 'box', layout: 'vertical', paddingAll: '16px', paddingTop: '4px', backgroundColor: '#FFFFFF', contents: body },
    },
  };
}

// テキスト版(Flex が 400 で弾かれたときの再送と altText)。ボタンが無いので合言葉を添える
export function autoSettingsText({ status, dates, slots, allowSlots = [], today }: Pick<SettingsModel, 'status' | 'dates' | 'slots' | 'allowSlots' | 'today'>): string {
  const auto = autoSwitchView(status);
  const notify = notifySwitchView(status);
  const lines = [`⚙️ 設定(${fmtDate(today)})`, `自動予約: ${auto.on ? 'ON' : 'OFF'} / ${auto.detail}`, `空き通知カード: ${notify.on ? 'ON' : 'OFF'} / ${notify.detail}`];
  lines.push(`除外日: ${dates.length ? dates.map((d) => fmtDate(d.date)).join('、') : 'なし'}`);
  lines.push(`除外枠: ${slots.length ? slots.map((s) => `${fmtDate(s.date)} ${fmtTime(s.start)} ${s.facility}`).join('、') : 'なし'}`);
  lines.push(`追加枠: ${allowSlots.length ? allowSlots.map(fmtSlot).join('、') : 'なし'}`);
  lines.push(`切り替えは「${AUTO_ON_TEXT}」「${AUTO_OFF_TEXT}」「${NOTIFY_ON_TEXT}」「${NOTIFY_OFF_TEXT}」`);
  return lines.join('\n');
}

// ---- 「追加枠」の「＋ 追加」で日を選んだあとの、時間帯とコートを選ぶカード(複数選択。2026-10-25) ----
// model = { date, penalty, hours: [{ hour, label, selected, data, blocked? }](まだ始まっていない枠だけ。blocked = 既に予約がある時間帯。押せない「予約済み」の行。2026-11-03),
//           parks: [{ park, name, selected, data }], count, confirmData | null, warn(予約一覧が取れなかった等の注意) | null }
//   行は押すたびに選択が切り替わる(postback x|t|…。Worker がこのカードを選択を変えて返す。チャットには何も残さない)。
//   選んだ行は濃紺に「✓」、選んでいない行は薄い枠。下の「決定」(postback x|c|…)で 時間帯 × コート の枠をまとめて対象に入れる
const toggleRow = (label: string, selected: boolean, data: string): FlexBox => ({
  type: 'box',
  layout: 'horizontal',
  margin: 'sm',
  alignItems: 'center',
  backgroundColor: selected ? COLOR_HEADER_BG : '#FFFFFF',
  borderColor: selected ? COLOR_HEADER_BG : COLOR_LINE,
  borderWidth: '1px',
  cornerRadius: 'xl',
  paddingTop: '8px',
  paddingBottom: '8px',
  paddingStart: '16px',
  paddingEnd: '16px',
  action: { type: 'postback', label, data },
  contents: [
    text(selected ? '✓' : '　', { size: 'sm', weight: 'bold', color: '#FFFFFF', flex: 0 }),
    text(label, { size: 'sm', weight: 'bold', color: selected ? '#FFFFFF' : COLOR_TEXT, flex: 1, margin: 'md' }),
  ],
});
// 既に予約がある時間帯の行(押せない。薄い灰色に「予約済み」)
const blockedRow = (label: string): FlexBox => ({
  type: 'box',
  layout: 'horizontal',
  margin: 'sm',
  alignItems: 'center',
  backgroundColor: '#F3F4F6',
  borderColor: COLOR_LINE,
  borderWidth: '1px',
  cornerRadius: 'xl',
  paddingTop: '8px',
  paddingBottom: '8px',
  paddingStart: '16px',
  paddingEnd: '16px',
  contents: [
    text('　', { size: 'sm', weight: 'bold', color: COLOR_MUTED, flex: 0 }),
    text(label, { size: 'sm', weight: 'bold', color: COLOR_MUTED, flex: 1, margin: 'md' }),
    text('予約済み', { size: 'xs', color: COLOR_MUTED, flex: 0 }),
  ],
});
export function buildPickFlex({ date, penalty, hours, parks, count, confirmData = null, warn = null }: PickModel): FlexMessage {
  const body: FlexComponent[] = [
    text(fmtDate(date), { size: 'lg', weight: 'bold', color: COLOR_TEXT, wrap: true }),
    text('時間帯とコートを押して選んで(複数可。もう一度押すと外れるッポ)、「決定」を押してほしいクル', { size: 'sm', color: COLOR_SUB, wrap: true, margin: 'sm' }),
  ];
  if (penalty) body.push(text('⚠ ペナルティ期間の日だッポ。取れたあとで取り消すとペナルティ 1 点が付くッポ', { size: 'xs', color: '#8A4B00', wrap: true, margin: 'md' }));
  if (warn) body.push(text(`⚠ ${warn}`, { size: 'xs', color: '#8A4B00', wrap: true, margin: 'md' }));
  body.push(text('時間帯', { size: 'xs', weight: 'bold', color: COLOR_SUB, margin: 'lg' }));
  for (const h of hours) body.push(h.blocked ? blockedRow(h.label) : toggleRow(h.label, h.selected, h.data));
  body.push(text('コート', { size: 'xs', weight: 'bold', color: COLOR_SUB, margin: 'lg' }));
  for (const p of parks) body.push(toggleRow(p.name, p.selected, p.data));
  if (confirmData) {
    const sel = parks.filter((p) => p.selected).map((p) => p.name).join('・');
    body.push({
      type: 'box',
      layout: 'vertical',
      margin: 'xl',
      backgroundColor: COLOR_OK,
      cornerRadius: 'xl',
      paddingTop: '12px',
      paddingBottom: '12px',
      action: { type: 'postback', label: '決定', data: confirmData, displayText: `${fmtDate(date)} ${hours.filter((h) => h.selected).map((h) => h.label).join('・')} ${sel} を追加枠に` },
      contents: [text(`決定(${count} 枠)`, { size: 'md', weight: 'bold', color: '#FFFFFF', align: 'center' })],
    });
  } else {
    body.push(text('時間帯とコートを 1 つ以上ずつ選ぶと「決定」が出るッポ', { size: 'xs', color: COLOR_MUTED, wrap: true, margin: 'xl', align: 'center' }));
  }
  body.push(text('やめるときは何も押さずにそのままで大丈夫だッポ(ボタンは 1 時間で時間切れ)', { size: 'xs', color: COLOR_MUTED, wrap: true, margin: 'lg' }));
  return {
    type: 'flex',
    altText: pickText({ date, penalty, hours, parks, count, warn }).slice(0, 400),
    contents: {
      type: 'bubble',
      size: 'mega', // 幅と題の大きさは他のカードと同じ(2026-11-10)
      header: { type: 'box', layout: 'horizontal', backgroundColor: COLOR_HEADER_BG, paddingAll: '14px', paddingStart: '16px', paddingEnd: '16px', contents: [text('➕ 追加枠を追加', { color: '#FFFFFF', weight: 'bold', size: 'lg' })] },
      body: { type: 'box', layout: 'vertical', paddingAll: '16px', backgroundColor: '#FFFFFF', contents: body },
    },
  };
}
export function pickText({ date, penalty, hours, parks, count, warn = null }: PickModel): string {
  const mark = (x: { blocked?: boolean; selected: boolean }, label: string): string => `${x.blocked ? '×' : x.selected ? '✓' : '・'}${label}${x.blocked ? '(予約済み)' : ''}`;
  return [
    `➕ 追加枠を追加: ${fmtDate(date)}`,
    `時間帯(複数可): ${hours.map((h) => mark(h, h.label)).join(' ')}`,
    `コート(複数可): ${parks.map((p) => mark(p, p.name)).join(' ')}`,
    `いま選んでいる: ${count ? `${count} 枠` : 'なし'}`,
    ...(penalty ? ['⚠ ペナルティ期間の日だッポ'] : []),
    ...(warn ? [`⚠ ${warn}`] : []),
    'このカードのボタンが使えないときは「せってい」からやり直してほしいクル',
  ].join('\n');
}
