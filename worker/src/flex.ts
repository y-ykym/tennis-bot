// ============================================================
// 予約一覧の Flex Message と、キャンセル確認・結果のカード。スマホで一目で読めることを優先した設計。
//
// 予約一覧は「人ごとに 1 枚」のカードを横に並べたカルーセル(2026-09-13 変更。人が 1 人なら 1 枚のバブル):
//
//   ┌──────────────────────────────┐ ┌──────────────────────────────┐
//   │ 太郎          9/6 現在 ・ 3件 │ │ B                9/6 現在 ・ 1件 │  ← ヘッダー(濃紺・白文字)。名前が見出し
//   ├──────────────────────────────┤ ├──────────────────────────────┤
//   │ ┌────┐ 9:00 - 11:00            │ │ ┌────┐ 19:00 - 21:00          │
//   │ │9/6 │ 猿江恩賜公園  終了       │ │ │9/21│ 猿江恩賜公園   (キャンセル)│  ← 終了済み: 全体グレー、ボタン無し
//   │ │ 日 │                         │ │ │ 月 │                         │     右端: 「キャンセル」ピル(postback。フェーズ1.6)
//   │ └────┘                         │ │ └────┘                         │
//   │ ┌────┐ 17:00 - 19:00 (キャンセル)│ │                               │
//   │ │9/7 │ 大島小松川公園  明日     │ │                               │  ← 同じ日の予定は 1 つのタイルの右に時間順で縦に並ぶ
//   │ │ 月 │ 19:00 - 21:00            │ │                               │     (2026-09-17 変更。キャンセルボタンは予定ごと)
//   │ └────┘ 🐻 ストローク多め練      │ │                               │
//   └──────────────────────────────┘ └──────────────────────────────┘
//      ←── 横にスワイプで切り替え ──→
//
// 取得に失敗した人のカードはグレーのヘッダー「取得失敗」、0 件は「予約なし」と本文に 1 行。
//
// フェーズ5(§15): 人に tennisbear が添えられていれば、テニスベアの予定を同じカードに日付順で混ぜる。
//   │ ┌────┐ 19:00 - 21:00                  │
//   │ │9/22│ 🐻 ストローク多め練              │  ← テニスベアの行: 🐻 + イベント名、その下にコート名。キャンセルボタンは付けない
//   │ │ 火 │ 亀戸中央公園テニスコート         │     行をタップするとテニスベアのイベント詳細ページが開く(uri。2026-09-26)
//   │ ┌────┐ 9:00 - 11:00                    │
//   │ ┌────┐ 9:00 - 11:00  (キャンセル待ち)   │  ← 参加状態(キャンセル待ちなど)が API に入っているときだけ、時間の右にオレンジのラベル
//   │ │9/27│ 🐻 朝練                          │     (2026-10-02。右端に置くとイベント名の幅を圧迫して折り返すので、空いている時間の右に。
//   │ │ 日 │ 猿江恩賜公園テニスコート         │      普通に参加・主催している予定は API が null なので何も出ない)
//   テニスベアだけ失敗 → カード末尾に小さく「🐻 テニスベアの取得に失敗しました」。都だけ失敗 → 「繋がりませんでした」の下に予定を出す
//
// 左の日付タイルは 土=青 / 日祝=赤 / 平日=グレー / 終了=薄グレー。時間は太字(md)、公園名は小さめ、
// 「今日/明日/明後日/終了」の補足は公園名の右(ピルの幅を確保するため時間の行には置かない)。
//
// Flex Message はバブルあたり 30KB、カルーセル全体で 50KB の制限がある(Messaging API リファレンス)。
// JSON を軽くするため「時間+公園名+補足」は span 付きの 1 テキストにまとめる。表示行数は固定せず、
// 各カードが MAX_BUBBLE_BYTES、全体が MAX_CAROUSEL_BYTES に収まるまで 1 人あたりの行数を減らす(超過分は「…ほかN件」)。
// 実測: 固定部 約1.8KB、1行 約1.1KB(ボタン込み)→ 2 人 × 20 行で約 48KB。
// フッターのリンク(予約サイトを開く・一覧を更新)は 2026-11-10 に外した(本人決定。「よやく」はクイックリプライから送れる)。
// ============================================================
import Holidays from 'japanese-holidays';
import { formatTime, jstTodayIso, mergedRows, isTennisbear, MSG_TB_FAILED } from './format.ts';
import { POP_ALERT } from './weather.ts';
import { EVENT_INFO_URL, tbStatusLabel, isCallOffStatus } from './tennisbear.ts';
import type { Action, FlexBox, FlexBubble, FlexCarousel, FlexComponent, FlexMessage, FlexSpan, FlexText, PersonResult, Row, TextExtra, Weather } from './types.ts';

// 文字の一部(span)。この中で作る span は必ず text を持つ
type Span = FlexSpan & { text: string };
type SpanExtra = Omit<FlexSpan, 'type' | 'text'>;
// 箱の部品に足せる指定(body() の 2 番目の引数)
type BoxExtra = Omit<FlexBox, 'type' | 'layout' | 'contents'>;

// 日付タイルの色の種類
type TileKind = 'sat' | 'sun' | 'weekday' | 'past';

// 確認カード・結果カード・予告カードに出す予約 1 件(一覧の行でも、キャンセル用トークンの中身でもよい)
export interface ReservationLike {
  id?: string | null | undefined; // 予約番号
  date?: string | null | undefined; // "YYYY-MM-DD"
  start?: string | null | undefined; // "HH:MM"
  end?: string | null | undefined; // "HH:MM"
  facility?: string | null | undefined;
  cancelData?: string | undefined; // 「キャンセル」ボタンの postback data
}

// ペナルティ予告カードの 1 行
export interface PenaltyAlertRow {
  label: string;
  reservation: ReservationLike;
}

// バブル JSON の上限(LINE の 30KB 制限に余裕を持たせる)と、カルーセル全体の上限(50KB 制限に余裕を持たせる)
export const MAX_BUBBLE_BYTES = 28000;
export const MAX_CAROUSEL_BYTES = 49000;
// 1 人あたりで試す最大行数(これ以上はバイト数で必ず溢れる)
const MAX_ROWS = 24;

const DOW_JA = ['日', '月', '火', '水', '木', '金', '土'];

// 日付タイルの配色(背景 / 文字)
const TILE_COLORS: Record<TileKind, { bg: string; fg: string }> = {
  sat: { bg: '#E3EEFB', fg: '#1D4F91' }, // 土曜: 青
  sun: { bg: '#FBE4E4', fg: '#9B2C2C' }, // 日曜・祝日: 赤
  weekday: { bg: '#EEF0F3', fg: '#374151' }, // 平日: グレー
  past: { bg: '#F3F4F6', fg: '#B0B5BD' }, // 終了済み: 薄いグレー
};
const COLOR_PAST = '#B0B5BD'; // 終了済みの文字色
const COLOR_HEADER_BG = '#1F2A44'; // 濃紺
const COLOR_LABEL_FG = '#1F2A44';
const COLOR_TEXT = '#111827';
const COLOR_SUB = '#4B5563';
const COLOR_MUTED = '#6B7280'; // 補足の灰(白地でコントラスト 4.83。以前の #9CA3AF は 2.54 で読みにくかった)
const COLOR_LINE = '#E5E7EB';
const COLOR_ERROR = '#B91C1C';
const COLOR_SOON = '#DC2626'; // 今日/明日 の強調
const COLOR_GONE = '#B0B5BD'; // 取り消した予約(打ち消し線)
const COLOR_PILL_BG = '#FDECEC'; // キャンセルピル
const COLOR_PILL_FG = '#B91C1C';
const COLOR_CONFIRM_BG = '#9A3412'; // 確認カードのヘッダー(琥珀)
const COLOR_OK_BG = '#15803D'; // 成功
const COLOR_NG_BG = '#6B7280'; // 失敗
const COLOR_WARN_BG = '#FFF7E6'; // ペナルティ警告
const COLOR_WARN_FG = '#8A4B00';
const COLOR_RAIN = '#DC2626'; // 降水確率が高いときの数字(フェーズ6)
const COLOR_STATUS_BG = '#FFEDD5'; // テニスベアの参加状態ラベル(キャンセル待ち・承認待ちなど「まだ決まっていない」。2026-10-02)。オレンジ
const COLOR_STATUS_FG = '#C2410C';
const COLOR_CALLOFF_BG = '#E5E7EB'; // 「中止」のラベル(濃いグレー。サイトの色分けと同じ。2026-10-02 本人決定)
const COLOR_CALLOFF_FG = '#374151';
const COLOR_STATUS_PAST_BG = '#F3F4F6'; // 終了済みの行の参加状態ラベル(薄いグレー)

function toUtcDate(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  // 欠けた部分は NaN として計算する(JavaScript が undefined を数値にしたときと同じ結果)
  return new Date(Date.UTC(y ?? NaN, (m ?? NaN) - 1, d ?? NaN));
}

function dayKind(iso: string): 'sat' | 'sun' | 'weekday' {
  const [y, m, d] = iso.split('-').map(Number);
  const dow = toUtcDate(iso).getUTCDay();
  // japanese-holidays はローカル日付で判定する
  if (dow === 0 || Holidays.isHoliday(new Date(y ?? NaN, (m ?? NaN) - 1, d ?? NaN))) return 'sun';
  if (dow === 6) return 'sat';
  return 'weekday';
}

// 直近だけ「今日/明日/明後日」
function relativeLabel(iso: string, today: string): string | null {
  const diff = Math.round((toUtcDate(iso).getTime() - toUtcDate(today).getTime()) / 86400000);
  return ['今日', '明日', '明後日'][diff] || null;
}

const shortDate = (iso: string): string => {
  const [, m, d] = iso.split('-').map(Number);
  return `${m}/${d}`;
};
const dowOf = (iso: string): string | undefined => DOW_JA[toUtcDate(iso).getUTCDay()];

function text(str: unknown, extra: TextExtra = {}): FlexText {
  return { type: 'text', text: String(str), ...extra };
}
function span(str: unknown, extra: SpanExtra = {}): Span {
  return { type: 'span', text: String(str), ...extra };
}

// JSTの現在時刻を "HH:MM" で
export function jstNowHHMM(now: Date = new Date()): string {
  return new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(11, 16);
}

// 終了済みか(当日で終了時刻を過ぎている、または過去の日付)。サイトは当日中は一覧に残すため
export function isPast(r: { date?: string | null | undefined; end?: string | null | undefined }, today: string, nowHHMM: string): boolean {
  if (!r.date) return false;
  if (r.date < today) return true;
  return r.date === today && !!r.end && r.end <= nowHHMM;
}

export function bubbleBytes(bubble: unknown): number {
  return new TextEncoder().encode(JSON.stringify(bubble)).length;
}

export const TILE_WIDTH = '58px';

// 左の日付タイル: 「9/6」を大きく、その下に曜日。
// span 1テキスト + 改行で軽くする案は、実機(文字サイズ大)で「9/1」「8」に折れたため 2 テキストに戻した。
// 日付は shrink-to-fit で幅に収める(折り返しも省略記号も出さない)
export function dateTile(iso: string | null | undefined, past: boolean): FlexBox {
  const colors = !iso ? TILE_COLORS.weekday : past ? TILE_COLORS.past : TILE_COLORS[dayKind(iso)];
  return {
    type: 'box',
    layout: 'vertical',
    flex: 0,
    width: TILE_WIDTH,
    backgroundColor: colors.bg,
    cornerRadius: 'md',
    paddingAll: '6px',
    contents: [
      text(iso ? shortDate(iso) : '-', { size: 'lg', weight: 'bold', color: colors.fg, align: 'center', adjustMode: 'shrink-to-fit' }),
      text(iso ? dowOf(iso) : '-', { size: 'xs', color: colors.fg, align: 'center' }),
    ],
  };
}

// 「時間(太字) / 公園名 + 補足(今日/明日/終了)」の span 1テキスト。
// テニスベアの行は「時間 / 🐻 イベント名 / コート名 + 補足」(§15.4。主催の印は付けない)
// 同じ枠をテニスベアでも募集している行(format.ts の mergeSameSlot が tbTitle を添える)は
// 「時間 / 公園名 + 補足 / 🐻 イベント名」。キャンセルボタンは都の予約なので付いたまま
// フェーズ6: weather.ts が r.weather を付けていれば、いちばん下に「☀️ 27℃ ☂ 30%」の行
function detailText(r: Row, { past, rel }: { past: boolean; rel: string | null }): FlexBox | FlexText {
  const main = past ? COLOR_PAST : COLOR_TEXT;
  const sub = past ? COLOR_PAST : COLOR_SUB;
  const time = r.start && r.end ? `${formatTime(r.start)} - ${formatTime(r.end)}` : r.start ? `${formatTime(r.start)} -` : '時間不明';
  const timeSpan = span(time, { size: 'md', weight: 'bold', color: main });
  const spans = [timeSpan];
  const relSpan = (): void => {
    if (rel) spans.push(span(`  ${rel}`, { size: 'xs', weight: 'bold', color: past ? COLOR_PAST : COLOR_SOON }));
  };
  // 都の予約とまとめた行(tbTitle)の参加状態(キャンセル待ちなど)。右端はキャンセルピルが使うので、🐻 イベント名の右に文字で
  // (テニスベアだけの行は entry() が右端にラベル statusPill を置く)
  const statusSpan = (): void => {
    const st = tbStatusLabel(r);
    if (st) spans.push(span(`  ${st}`, { size: 'xs', weight: 'bold', color: past ? COLOR_PAST : isCallOffStatus(r) ? COLOR_CALLOFF_FG : COLOR_STATUS_FG }));
  };
  if (isTennisbear(r)) {
    spans.push(span(`\n🐻 ${r.title || 'イベント'}`, { size: 'sm', weight: 'bold', color: main }));
    if (r.facility) spans.push(span(`\n${r.facility}`, { size: 'xs', color: sub }));
    relSpan();
  } else {
    spans.push(span(`\n${r.facility || '施設不明'}`, { size: 'sm', color: sub }));
    relSpan();
    if (r.tbTitle) {
      spans.push(span(`\n🐻 ${r.tbTitle}`, { size: 'xs', color: sub }));
      statusSpan();
    }
  }
  spans.push(...weatherSpans(r, past));
  // テニスベアだけの行で参加状態(キャンセル待ちなど)があるとき: 時間の行を分けて、その右にラベルを置く(2026-10-02)。
  // 右端(キャンセルピルの位置)に置くとイベント名の幅を圧迫して時間まで折り返したため(実機で本人指摘)、空いている時間の右に。
  // 2 段目以降は従来どおり 1 つのテキスト(先頭の改行は落とす)
  const st = isTennisbear(r) ? tbStatusLabel(r) : '';
  if (st) {
    const [, ...rest] = spans; // 先頭は時間(timeSpan)
    const head = rest[0];
    if (head) rest[0] = { ...head, text: head.text.replace(/^\n/, '') };
    return {
      type: 'box',
      layout: 'vertical',
      flex: 1,
      margin: 'md',
      contents: [
        { type: 'box', layout: 'horizontal', alignItems: 'center', contents: [{ type: 'text', flex: 0, contents: [timeSpan] }, statusPill(r, st, past)] },
        ...(rest.length ? [{ type: 'text', wrap: true, lineSpacing: '5px', margin: '5px', contents: rest } satisfies FlexText] : []),
      ],
    };
  }
  // lineSpacing: 段(時間 / 公園名 / 🐻 / 天気)が詰まって 1 つの塊に見えないよう行間を空ける
  // (フェーズ6 で天気の段が増え、実機で窮屈になったため。2026-09-18 本人指摘)
  return { type: 'text', flex: 1, margin: 'md', wrap: true, lineSpacing: '5px', contents: spans };
}

// 天気の span(フェーズ6)。weather.ts が付けていなければ何も返さない。
// 降水確率が高いときだけ数字を赤くする(テニスは雨だと中止になるため、早く気づけるほど取消の猶予が残る)
function weatherSpans(r: { weather?: Weather | null } | null | undefined, past: boolean): Span[] {
  const w = r?.weather;
  if (!w) return [];
  const sub = past ? COLOR_PAST : COLOR_SUB;
  if (w.unknown) return [span('\n— 予報なし', { size: 'xs', color: past ? COLOR_PAST : COLOR_MUTED })];
  const out = [span(`\n${w.emoji}`, { size: 'xs', color: sub })];
  if (w.tempC != null) out.push(span(` ${w.tempC}℃`, { size: 'xs', color: sub }));
  if (w.pop != null) {
    const wet = !past && w.pop >= POP_ALERT;
    out.push(span(`  ☂ ${w.pop}%`, { size: 'xs', color: wet ? COLOR_RAIN : sub, ...(wet ? { weight: 'bold' } : {}) }));
  }
  return out;
}

// 右端の「キャンセル」ピル(postback)。data は cancel-token.ts の署名付きトークン
function cancelPill(r: { date: string; start: string | null | undefined; facility: string | null | undefined }, data: string): FlexBox {
  return {
    type: 'box',
    layout: 'vertical',
    flex: 0,
    margin: 'sm',
    backgroundColor: COLOR_PILL_BG,
    cornerRadius: 'xl',
    // 押しやすいよう高さを取る(約 27px → 35px。2026-11-10)。文字は 11px のまま: 13px にすると幅が増えて公園名の行が折り返す
    paddingTop: '10px',
    paddingBottom: '10px',
    paddingStart: '6px',
    paddingEnd: '6px',
    action: {
      type: 'postback',
      label: 'キャンセル',
      data,
      displayText: `${shortDate(r.date)} ${formatTime(r.start)} ${r.facility} をキャンセル`,
    },
    contents: [text('キャンセル', { size: 'xxs', weight: 'bold', color: COLOR_PILL_FG })],
  };
}

// 参加状態ラベル(テニスベアの行。時間の右。キャンセルピルと同じ形で、押せない)。文言は API のまま(例「キャンセル待ち」)。
// オレンジ = キャンセル待ち・承認待ちなど「まだ参加できるか決まっていない」、濃いグレー = 中止、終了済みの行は薄いグレー。
// 見た目を揃えるためパディングと文字サイズはキャンセルピルと同じ
function statusPill(r: Row, label: string, past: boolean): FlexBox {
  const [bg, fg] = past ? [COLOR_STATUS_PAST_BG, COLOR_PAST] : isCallOffStatus(r) ? [COLOR_CALLOFF_BG, COLOR_CALLOFF_FG] : [COLOR_STATUS_BG, COLOR_STATUS_FG];
  return {
    type: 'box',
    layout: 'vertical',
    flex: 0,
    margin: 'md',
    backgroundColor: bg,
    cornerRadius: 'xl',
    paddingAll: '6px',
    contents: [text(label, { size: 'xxs', weight: 'bold', color: fg })],
  };
}

// 1 予定ぶん: 時間 / 公園名 + 補足 [キャンセル](日付タイルは持たない。同じ日の予定と 1 つのタイルを共有する。
// 縦の間隔は dayRow 側の行が持つ)
// 終了済み(当日で時間を過ぎたもの)は文字をグレーにして「終了」を添え、ボタンは付けない
function entry(r: Row, today: string, nowHHMM: string): FlexBox {
  const past = isPast(r, today, nowHHMM);
  const rel = past ? '終了' : r.date ? relativeLabel(r.date, today) : null;
  const detail = detailText(r, { past, rel });
  // 都の予約とまとめた行(自分のコートで立てた主催イベントなど。tbId)も詳細ページを開く(2026-10-13。それまでは
  // テニスベアだけの行にしか付けておらず、主催イベントの行をタップしても何も起きなかった)。
  // 右端のキャンセルピルと取り合わないよう、行全体ではなく文字の部分にだけ付ける
  if (!isTennisbear(r) && r.tbId) detail.action = { type: 'uri', label: '詳細', uri: EVENT_INFO_URL(r.tbId) };
  const contents: FlexComponent[] = [detail];
  // テニスベアの行にはキャンセルボタンを付けない(表示のみ。§15.2)。参加状態(キャンセル待ちなど)のラベルは detailText が時間の右に置く
  if (!past && !isTennisbear(r) && r.cancelData && r.date && r.start) contents.push(cancelPill({ date: r.date, start: r.start, facility: r.facility }, r.cancelData));
  // テニスベアの行は、行全体をタップするとイベント詳細ページが開く(2026-09-26。「いべんと」の行と同じ uri アクション)。
  // 終了済みの行も開ける(ページ自体は残っている)。ID が無い行(整形に失敗したもの)には付けない
  const action: { action?: Action } = isTennisbear(r) && r.id ? { action: { type: 'uri', label: '詳細', uri: EVENT_INFO_URL(r.id) } } : {};
  return { type: 'box', layout: 'horizontal', alignItems: 'center', ...action, contents };
}

// タイルと同じ幅の見えない箱。同じ日の 2 件目以降の左に置いて、時間の開始位置を 1 件目と揃える
const tileSpacer = (): FlexBox => ({ type: 'box', layout: 'vertical', flex: 0, width: TILE_WIDTH, contents: [{ type: 'filler' }] });

// 1 日 = 1 行のまとまり: [日付タイル] その日の予定を時間順に縦に並べる(1 件ならこれまでと同じ見え方)。
// タイルはその日の予定が全部終了していればグレー。日付の無い予定は 1 件ずつ別の行にする。
//
// タイルは「その日の 1 件目」とだけ横並びにして、上端を時間の行に揃える(2026-09-18 実機で本人指摘)。
// 縦中央に置くとタイルが下にずれて 1 件目と線が合わない(予定が 1 件でも、天気の段が増えてズレる)。
// 2 件目以降はタイルと同じ幅の空き箱を左に置いて、時間の位置を 1 件目に揃える
function dayRow(group: Row[], today: string, nowHHMM: string): FlexBox {
  const allPast = group.every((r) => isPast(r, today, nowHHMM));
  const rows = group.map((r, i): FlexBox => ({
    type: 'box',
    layout: 'horizontal',
    alignItems: 'flex-start',
    ...(i > 0 ? { margin: 'xl' } : {}),
    contents: [i === 0 ? dateTile(r.date, allPast) : tileSpacer(), entry(r, today, nowHHMM)], // i === 0 の r は group の先頭
  }));
  return { type: 'box', layout: 'vertical', margin: 'xl', contents: rows };
}

// 日付・開始時刻の昇順に並んだ予定を、同じ日付ごとにまとめる(日付が無いものは 1 件ずつ)
export function groupByDate<T extends { date?: string | null | undefined }>(rows: T[]): T[][] {
  const groups: T[][] = [];
  for (const r of rows) {
    const last = groups[groups.length - 1];
    if (r.date && last && last[0]?.date === r.date) last.push(r);
    else groups.push([r]);
  }
  return groups;
}

// 帯: 題(19px・太字・白。長い題は縮めて 1 行に収める)+ 右に補足。
// 帯の色は「してほしいこと」で決める(2026-11-10。緑: 良い知らせ / 琥珀: 期限つきで対応が要る / 濃紺: 読むだけ / 灰: うまくいかなかった)。
// deadline: 右の補足が期限(「10分以内」)のときは 14px・太字・白で目立たせる。件数などは 13px の薄い白
export function header(title: string, right: string | null, bg: string, { deadline = false }: { deadline?: boolean } = {}): FlexBox {
  const rightStyle: TextExtra = deadline ? { color: '#FFFFFF', size: 'sm', weight: 'bold' } : { color: '#E5E7EB', size: 'xs' };
  return {
    type: 'box',
    layout: 'horizontal',
    backgroundColor: bg,
    paddingAll: '14px',
    paddingStart: '16px',
    paddingEnd: '16px',
    contents: [
      text(title, { color: '#FFFFFF', weight: 'bold', size: 'lg', flex: 1, gravity: 'center', adjustMode: 'shrink-to-fit' }),
      ...(right ? [text(right, { ...rightStyle, flex: 0, gravity: 'center', align: 'end' })] : []),
    ],
  };
}

// 文字色を濃色で決め打ちしているため、背景もダークモードに依存しないよう白を明示
function body(contents: FlexComponent[], extra: BoxExtra = {}): FlexBox {
  return { type: 'box', layout: 'vertical', paddingAll: '16px', paddingTop: '4px', backgroundColor: '#FFFFFF', contents, ...extra };
}

// プッシュ通知バナーに出る要約(必須項目。上限400字)。テニスベアの予定も件数に含め、先頭なら 🐻 イベント名で
function buildAltText(people: PersonResult[], total: number): string {
  const first = people.find((p) => mergedRows(p).length > 0);
  let head = '';
  const r = first ? mergedRows(first)[0] : undefined;
  if (first && r) {
    const date = r.date ? `${shortDate(r.date)}(${dowOf(r.date)})` : '';
    const what = isTennisbear(r) ? `🐻 ${r.title}` : r.facility;
    head = `: ${first.label} ${date} ${formatTime(r.start)}-${formatTime(r.end)} ${what}`;
    if (total > 1) head += ' ほか';
  }
  return `📅 予約一覧 ${total}件${head}`.slice(0, 400);
}

// people: [{ label, reservations: [...] } | { label, error }]
//   reservations の各要素に cancelData(署名付き postback data)があれば、その行に「キャンセル」ピルを付ける
//   各人に tennisbear: { events } | { error } が添えられていれば、テニスベアの予定を同じカードに混ぜる(§15。index.ts の mergeTennisbear)
// 前提: 少なくとも1人は何か表示できる(全員失敗・全員0件はテキストで返す。index.ts 参照)
// 戻り値の contents は、人が 2 人以上ならカルーセル(1 人 1 枚)、1 人ならそのバブル
export function buildReservationFlex(people: PersonResult[], { today = jstTodayIso(), nowHHMM = jstNowHHMM() }: { today?: string | undefined; nowHHMM?: string | undefined } = {}): FlexMessage {
  const total = people.reduce((n, p) => n + mergedRows(p).length, 0);

  // 1 人分のカード。maxRows を超える分は「…ほかN件」
  const personBubble = (p: PersonResult, maxRows: number): FlexBubble => {
    const rows: FlexComponent[] = [];
    const merged = mergedRows(p);
    let right = '';
    let bg = COLOR_HEADER_BG;
    if (p.error) {
      // 都だけ失敗: 従来どおりの断り書きを出したうえで、テニスベアの予定があれば下に出す(§15.2)
      right = '取得失敗';
      bg = COLOR_NG_BG;
      rows.push(text('予約サイトに繋がらなかったッポ… 少し待って、もう一度「よやく」を送ってほしいクル', { size: 'sm', color: COLOR_SUB, wrap: true, margin: 'lg' }));
    } else if (merged.length === 0) {
      right = '0件';
      rows.push(text('予約はないッポ', { size: 'sm', color: COLOR_SUB, margin: 'lg' }));
    } else {
      right = `${merged.length}件`;
    }
    // maxRows は「予定の数」で数える(同じ日をまとめても件数の上限の意味は変えない)
    const shown = merged.slice(0, maxRows);
    const hidden = merged.length - shown.length;
    groupByDate(shown).forEach((group, j) => {
      // 日と日の間に薄い罫線(目が滑らないように)。同じ日の中は罫線を引かない
      if (j > 0 || p.error) rows.push({ type: 'separator', margin: 'xl', color: COLOR_LINE });
      rows.push(dayRow(group, today, nowHHMM));
    });
    if (hidden > 0) rows.push(text(`…ほか${hidden}件`, { size: 'xs', color: COLOR_MUTED, align: 'center', margin: 'lg' }));
    // テニスベアだけ失敗: 黙って 0 件に見せず、末尾に小さく 1 行(§15.2)
    if (p.tennisbear?.error) rows.push(text(MSG_TB_FAILED, { size: 'xs', color: COLOR_MUTED, margin: 'lg', wrap: true }));
    return {
      type: 'bubble',
      size: 'mega',
      header: header(p.label, right, bg),
      body: body(rows),
    };
  };

  const render = (maxRows: number): FlexBubble[] => people.map((p) => personBubble(p, maxRows));
  const fits = (list: FlexBubble[]): boolean => list.every((b) => bubbleBytes(b) <= MAX_BUBBLE_BYTES) && list.reduce((n, b) => n + bubbleBytes(b), 0) <= MAX_CAROUSEL_BYTES;

  // 30KB/50KB 制限: 収まるまで 1 人あたりの行数を減らす
  const most = Math.max(1, ...people.map((p) => mergedRows(p).length));
  let rows = Math.min(most, MAX_ROWS);
  let bubbles = render(rows);
  while (rows > 1 && !fits(bubbles)) bubbles = render(--rows);

  const only = bubbles[0];
  const contents: FlexBubble | FlexCarousel = bubbles.length === 1 && only ? only : { type: 'carousel', contents: bubbles };
  return { type: 'flex', altText: buildAltText(people, total), contents };
}

// ---- フェーズ1.6 キャンセル ----

// 確認カード・結果カードは 1 件の予約についてのカードなので、予約結果(booking/src/result-flex.ts)と同じ表にする
// (2026-11-10 本人指定。それまでは日付タイル + 名前ラベルだった)。予約者・日時・公園は太字(大事な情報)。
//   gone: 取り消した予約の行(薄い灰 + 打ち消し線)
export function tableRow(k: string, v: string | null | undefined, { strong = false, gone = false, first = false }: { strong?: boolean; gone?: boolean; first?: boolean } = {}): FlexBox {
  const value: TextExtra = gone ? { color: COLOR_GONE, decoration: 'line-through' } : { color: COLOR_TEXT, ...(strong ? { weight: 'bold' } : {}) };
  return {
    type: 'box',
    layout: 'horizontal',
    ...(first ? {} : { margin: 'md' }),
    contents: [text(k, { size: 'sm', color: COLOR_MUTED, flex: 2 }), text(v || '-', { size: 'sm', flex: 5, wrap: true, ...value })],
  };
}
const dateTimeText = (r: ReservationLike): string => `${r.date ? `${shortDate(r.date)}(${dowOf(r.date)})` : ''} ${formatTime(r.start)}-${formatTime(r.end)}`.trim();
// 予約者・日時・公園・予約番号 の 4 行
const reservationRows = (label: string, r: ReservationLike, { gone = false, first = false }: { gone?: boolean; first?: boolean } = {}): FlexBox[] => [
  tableRow('予約者', label, { strong: true, first }),
  tableRow('日時', dateTimeText(r), { strong: true, gone }),
  tableRow('公園', r.facility, { strong: true, gone }),
  tableRow('予約番号', r.id),
];
export const tableBody = (contents: FlexComponent[]): FlexBox => body(contents, { paddingTop: '12px' });

const reservationText = (label: string, r: ReservationLike): string =>
  `${label} ${r.date ? `${shortDate(r.date)}(${dowOf(r.date)})` : ''} ${formatTime(r.start)}-${formatTime(r.end)} ${r.facility}`.replace(/\s+/g, ' ').trim();

// 確認カード: 「この予約をキャンセルするッポ？」+ 対象の表 + (該当時)ペナルティ警告 + [はい、キャンセルする][いいえ]
//   yesData: kind='y' の署名付きトークン(10分)。noData: 「いいえ」の postback data
export function buildCancelConfirmFlex({ label, reservation: r, penalty = false, penaltyDay = 3, yesData, noData }: { label: string; reservation: ReservationLike; penalty?: boolean | undefined; penaltyDay?: number | null | undefined; yesData: string; noData: string }): FlexMessage {
  const contents: FlexComponent[] = [text('この予約をキャンセルするッポ？', { size: 'md', weight: 'bold', color: COLOR_TEXT, wrap: true }), ...reservationRows(label, r)];
  if (penalty) {
    contents.push({
      type: 'box',
      layout: 'vertical',
      margin: 'lg',
      backgroundColor: COLOR_WARN_BG,
      cornerRadius: 'md',
      paddingAll: '10px',
      contents: [text(`⚠ 利用日が${penaltyDay}日以内だから、キャンセルするとペナルティ(1点)が付くッポ`, { size: 'sm', color: COLOR_WARN_FG, wrap: true })],
    });
  }
  return {
    type: 'flex',
    altText: `キャンセルの確認: ${reservationText(label, r)}`.slice(0, 400),
    contents: {
      type: 'bubble',
      size: 'mega',
      header: header('⚠️ キャンセルの確認', '10分以内', COLOR_CONFIRM_BG, { deadline: true }),
      body: tableBody(contents),
      // ボタンは縦積み・全幅(横並びだと「はい、キャンセル…」と省略された)。赤の「はい」を上、「いいえ」を下
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        paddingAll: '12px',
        backgroundColor: '#FFFFFF',
        contents: [
          { type: 'button', style: 'primary', color: COLOR_PILL_FG, height: 'sm', action: { type: 'postback', label: 'はい、キャンセルする', data: yesData, displayText: 'はい' } },
          { type: 'button', style: 'secondary', height: 'sm', action: { type: 'postback', label: 'いいえ', data: noData, displayText: 'いいえ' } },
        ],
      },
    },
  };
}

// 結果カード。ok=true: 緑「✅ キャンセルしました」+ 取り消した予約の表(日時と公園に打ち消し線)。ok=false: 灰「キャンセルできませんでした」
//   nowText は使わなくなった(届いた時刻は LINE が表示する。2026-11-10)
// 取消できなかったときの説明(status は site.ts の cancelReservation の戻り値。not_sent は index.ts が付ける)。
//   not_sent: ログイン〜一覧の途中で失敗 = 取消は送っていない
//   unknown : 取消を送ったが返事が来なかった(一覧で確かめる時間も無かった)= 取消されている可能性がある
//   failed  : 返事が完了画面ではなく、一覧でも消えたと確かめられなかった
// 2026-11-24 23:41〜23:44 に 5 回とも同じ文言を返し、送っていない回と成否不明の回の区別がつかなかった反省
const CANCEL_FAILED_LINES: Record<string, string[]> = {
  not_sent: ['予約サイトが混んでいて、取消を送る前に時間切れになったッポ… ', '取消はされていないッポ。少し待って、もう一度「はい」を押してほしいクル。'],
  unknown: ['取消を送ったけど、予約サイトの返事が遅くて、結果がわからないッポ… ', '取消されているかもしれないッポ。少し待って「よやく」で確かめてほしいクル。'],
};
const CANCEL_FAILED_DEFAULT = ['予約サイトで状態を確認してほしいクル。', 'もうキャンセル済みなら一覧には出ないッポ。'];

// status に応じた説明の 2 行(知らない status・status なしは既定の文)
const cancelFailedLines = (status: string | null | undefined): string[] => (status == null ? undefined : CANCEL_FAILED_LINES[status]) ?? CANCEL_FAILED_DEFAULT;

export function cancelFailedText(status?: string | null): string {
  return `キャンセルできなかったッポ… ${cancelFailedLines(status).join('')}`;
}

export function buildCancelResultFlex({ ok, status, label, reservation: r }: { ok: boolean; status?: string | null | undefined; label: string; reservation: ReservationLike }): FlexMessage {
  const lines = cancelFailedLines(status);
  const contents: FlexComponent[] = ok
    ? reservationRows(label, r, { gone: true, first: true })
    : lines.map((l, i) => text(l, { size: 'sm', color: COLOR_TEXT, wrap: true, ...(i === 0 ? { margin: 'lg' } : {}) }));
  return {
    type: 'flex',
    altText: (ok ? `キャンセルしたッポ: ${reservationText(label, r)}` : `キャンセルできなかったッポ…: ${reservationText(label, r)}`).slice(0, 400),
    contents: {
      type: 'bubble',
      size: 'mega',
      header: header(ok ? '✅ キャンセルしたッポ' : 'キャンセルできなかったッポ…', null, ok ? COLOR_OK_BG : COLOR_NG_BG),
      body: ok ? tableBody(contents) : body(contents),
    },
  };
}

// ---- フェーズ4 ペナルティ予告アラート ----
//
// 「今日 23:59 までにキャンセルすればペナルティが付かない」予約だけを並べたカード(src/penalty-alert.ts から使う)。
// 一覧カードと違い人ごとに分けず、1 枚に A・B 混ぜて日付順に並べる(対象は普通 0〜2 件で、
// カルーセルにすると横スワイプが必要になり、締切前に見落とすため)。
//
//   ┌────────────────────────────────────────┐
//   │ ⏰ 今日中にキャンセル          9/17 9:00 現在 │ ← 琥珀ヘッダー(確認カードと同色)
//   ├────────────────────────────────────────┤
//   │ 今日 23:59 までなら、ペナルティなしで取り消せるッポ │
//   │ ┌────┐ 9:00 - 11:00            (キャンセル) │
//   │ │9/21│ 猿江恩賜公園  太郎                │
//   │ │ 日 │                                    │
//   │ └────┘                                    │
//   └────────────────────────────────────────┘

const ALERT_MAX_ROWS = 15;

// 1 行: [日付タイル] 時間 / 公園名 + 予約者 [キャンセル]
function penaltyRow(label: string, r: ReservationLike): FlexBox {
  const spans = [
    span(r.start && r.end ? `${formatTime(r.start)} - ${formatTime(r.end)}` : '時間不明', { size: 'md', weight: 'bold', color: COLOR_TEXT }),
    span(`\n${r.facility || '施設不明'}`, { size: 'sm', color: COLOR_SUB }),
    span(`  ${label}`, { size: 'xs', weight: 'bold', color: COLOR_LABEL_FG }),
  ];
  const contents: FlexComponent[] = [dateTile(r.date, false), { type: 'text', flex: 1, margin: 'md', wrap: true, contents: spans }];
  if (r.cancelData && r.date && r.start) contents.push(cancelPill({ date: r.date, start: r.start, facility: r.facility }, r.cancelData));
  return { type: 'box', layout: 'horizontal', margin: 'lg', alignItems: 'center', contents };
}

// rows: [{ label, reservation }](日付・開始時刻の昇順で渡す)
// kind: 'morning'(朝 9 時の予告)| 'deadline'(23:35 の最終確認)
// failedLabels: 予約サイトから取得できなかった人の名前(いれば「確認できていません」の断り書きを出す)
export function buildPenaltyAlertFlex({ rows, kind = 'morning', failedLabels = [] }: { rows: PenaltyAlertRow[]; kind?: string | undefined; failedLabels?: string[] | undefined }): FlexMessage {
  const deadline = kind === 'deadline';
  const contents: FlexComponent[] = [
    text(deadline ? 'まもなく期限だッポ。今日 23:59 までならペナルティなしで取り消せるッポ' : '今日 23:59 までなら、ペナルティなしで取り消せるッポ', {
      size: 'sm',
      weight: 'bold',
      color: COLOR_TEXT,
      margin: 'lg',
      wrap: true,
    }),
  ];
  // 対象は普通 0〜2 件だが、念のため 30KB 制限に当たらないよう上限を設ける
  const shown = rows.slice(0, ALERT_MAX_ROWS);
  shown.forEach(({ label, reservation }, i) => {
    if (i > 0) contents.push({ type: 'separator', margin: 'lg', color: COLOR_LINE });
    contents.push(penaltyRow(label, reservation));
  });
  if (rows.length > shown.length) {
    contents.push(text(`…ほか${rows.length - shown.length}件(「よやく」で全部見られるッポ)`, { size: 'xs', color: COLOR_MUTED, align: 'center', margin: 'lg' }));
  }
  if (failedLabels.length > 0) {
    contents.push(text(`※ ${failedLabels.join('・')} は予約サイトに繋がらず確認できていないッポ`, { size: 'xs', color: COLOR_ERROR, margin: 'md', wrap: true }));
  }
  const first = rows[0];
  const alt = first
    ? `⏰ 今日23:59までにキャンセル: ${reservationText(first.label, first.reservation)}${rows.length > 1 ? ` ほか${rows.length - 1}件` : ''}`
    : '⏰ 今日23:59までにキャンセル';
  return {
    type: 'flex',
    altText: alt.slice(0, 400),
    contents: {
      type: 'bubble',
      size: 'mega',
      // 見出し右の「何時現在」は外した(題が切れるため。届いた時刻は LINE が表示する。2026-11-10)
      header: header(deadline ? '⏰ まもなく期限(23:59)' : '⏰ 今日中にキャンセル', null, COLOR_CONFIRM_BG),
      body: body(contents),
    },
  };
}
