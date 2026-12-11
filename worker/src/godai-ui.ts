// ============================================================
// テニススクール(GODAI)のカード(「おやすみ」「ふりかえ」)で共通の部品(2026-12-11)。
//
//   並べるカードは「よやく」と同じ形にする(2026-11-10 の本人の決まり: 並べるものは日付タイル・1 件の明細は表):
//     [日付タイル] 時刻(太字)+ 札 / コーチ名 / 補足        [ピル]
//     同じ日の 2 件目からはタイルを出さず、時刻の位置だけそろえる。日と日の間に薄い罫線
//   右のピルは「よやく」のキャンセルピルと同じ形(11px 太字・角丸)。go = 進む(紺)/ drop = 外す(赤)
//   押せない行は薄い字 + 時刻の右に灰色の札(理由)。お金の注意は琥珀の札
//   説明文は足さない(帯とピルで分かることは書かない。2026-11-16 の本人の指摘)
// ============================================================
import { TILE_WIDTH, dateTile, header } from './flex.ts';
import type { Action, FlexBox, FlexComponent, FlexMessage, FlexText, TextExtra } from './types.ts';

const COLOR_HEADER_BG = '#1F2A44';
export const COLOR_TEXT = '#111827';
export const COLOR_SUB = '#4B5563';
export const COLOR_MUTED = '#6B7280';
const COLOR_DIM = '#B0B5BD'; // 押せない行の字(「よやく」の終了済みと同じ)
const COLOR_LINE = '#E5E7EB';
const COLOR_WARN_BG = '#FFF7E6';
const COLOR_WARN_FG = '#8A4B00';
const COLOR_NOTE_BG = '#E8EDF5';
const COLOR_NOTE_FG = '#1F2A44';

export const text = (str: unknown, extra: TextExtra = {}): FlexText => ({ type: 'text', text: String(str), ...extra });

// 右のピル(押せる)。go = 進む / drop = 外す
export type PillTone = 'go' | 'drop';
const PILL: Record<PillTone, { bg: string; fg: string }> = {
  go: { bg: '#E8EDF5', fg: '#1F2A44' },
  drop: { bg: '#FDECEC', fg: '#B91C1C' },
};
export const pill = (label: string, tone: PillTone): FlexBox => ({
  type: 'box',
  layout: 'vertical',
  flex: 0,
  margin: 'sm',
  backgroundColor: PILL[tone].bg,
  cornerRadius: 'xl',
  paddingTop: '10px',
  paddingBottom: '10px',
  paddingStart: '10px',
  paddingEnd: '10px',
  contents: [text(label, { size: 'xxs', weight: 'bold', color: PILL[tone].fg })],
});

// 時刻の右の札(押せない)。off = いまの状態・押せない理由(灰)/ warn = お金の注意(琥珀)
export interface Badge {
  label: string;
  tone: 'off' | 'warn';
}
const BADGE: Record<Badge['tone'], { bg: string; fg: string }> = {
  off: { bg: '#E5E7EB', fg: '#374151' },
  warn: { bg: COLOR_WARN_BG, fg: COLOR_WARN_FG },
};
const badgeBox = (b: Badge): FlexBox => ({ type: 'box', layout: 'vertical', flex: 0, margin: 'md', backgroundColor: BADGE[b.tone].bg, cornerRadius: 'xl', paddingAll: '6px', contents: [text(b.label, { size: 'xxs', weight: 'bold', color: BADGE[b.tone].fg })] });

// タイルの右に置く 1 件: 時刻(太字)+ 札 / 2 段目(コーチ名)/ 3 段目(補足)、右にピル。行のどこを押しても action
export interface Entry {
  title: string;
  badge?: Badge | null;
  sub?: string;
  extra?: string;
  right?: FlexBox | null;
  action?: Action | null;
  dim?: boolean; // 押せない行(薄い字)
}
function entryBox(e: Entry): FlexBox {
  const head = text(e.title, { size: 'md', weight: 'bold', color: e.dim ? COLOR_DIM : COLOR_TEXT, flex: 0 });
  const detail: FlexBox = {
    type: 'box',
    layout: 'vertical',
    flex: 1,
    contents: [
      e.badge ? { type: 'box', layout: 'horizontal', alignItems: 'center', contents: [head, badgeBox(e.badge)] } : head,
      ...(e.sub ? [text(e.sub, { size: 'sm', color: e.dim ? COLOR_DIM : COLOR_SUB, margin: 'xs', adjustMode: 'shrink-to-fit' })] : []),
      // 補足は長ければ折り返す(縮めると 11px を下回って読みにくい)
      ...(e.extra ? [text(e.extra, { size: 'xs', color: e.dim ? COLOR_DIM : COLOR_MUTED, margin: 'xs', wrap: true })] : []),
    ],
  };
  // タイルとの間隔はこの箱に持たせる(箱の先頭の部品に付けた margin には頼らない)
  return { type: 'box', layout: 'horizontal', alignItems: 'center', flex: 1, margin: 'md', ...(e.action ? { action: e.action } : {}), contents: [detail, ...(e.right ? [e.right] : [])] };
}

const tileSpacer = (): FlexBox => ({ type: 'box', layout: 'vertical', flex: 0, width: TILE_WIDTH, contents: [{ type: 'filler' }] });
// 1 つのタイル + その右に何件か(「よやく」の 1 日ぶんと同じ並べ方)
export function tileRows(tile: FlexBox, entries: Entry[]): FlexBox {
  return {
    type: 'box',
    layout: 'vertical',
    margin: 'xl',
    contents: entries.map((e, i): FlexBox => ({ type: 'box', layout: 'horizontal', alignItems: 'flex-start', ...(i > 0 ? { margin: 'xl' } : {}), contents: [i === 0 ? tile : tileSpacer(), entryBox(e)] })),
  };
}
// 日付のタイル(土 = 青・日祝 = 赤・平日 = 灰。dim = 押せる行が 1 つも無い日)
export const dayTile = (iso: string, dim = false): FlexBox => dateTile(iso, dim);
// 日付でないタイル(「2回 / 残り」など)。形は日付タイルと同じ。
// 字は sm(14px): 日付「12/16」は幅に収めるため 19px から 13〜15px ほどに縮むので、短い「2回」を 19px にすると日付より大きく見えた
export const wordTile = (big: string, small: string, dim = false): FlexBox => ({
  type: 'box',
  layout: 'vertical',
  flex: 0,
  width: TILE_WIDTH,
  backgroundColor: dim ? '#F3F4F6' : '#EEF0F3',
  cornerRadius: 'md',
  paddingAll: '6px',
  contents: [text(big, { size: 'sm', weight: 'bold', color: dim ? COLOR_DIM : '#374151', align: 'center', adjustMode: 'shrink-to-fit' }), text(small, { size: 'xs', color: dim ? COLOR_DIM : '#374151', align: 'center' })],
});

// 日と日の間の罫線
export const separator = (): FlexComponent => ({ type: 'separator', color: COLOR_LINE, margin: 'xl' });
// 何も無いときの 1 行(「よやく」の「予約はないッポ」と同じ)
export const emptyLine = (str: string): FlexText => text(str, { size: 'sm', color: COLOR_SUB, margin: 'lg' });
// カードの下の注意書き(どうしても要る 1 行だけ)
export const hint = (str: string): FlexText => text(str, { size: 'xs', color: COLOR_MUTED, margin: 'xl', wrap: true });
// お金がかかる・取り返しがつかないことの注意(琥珀の箱)
export const warnBox = (str: string): FlexBox => ({ type: 'box', layout: 'vertical', margin: 'xl', backgroundColor: COLOR_WARN_BG, cornerRadius: 'md', paddingAll: '10px', contents: [text(str, { size: 'sm', color: COLOR_WARN_FG, wrap: true })] });
// 直前の操作の結果(薄い紺の箱)
export const noteBox = (str: string): FlexBox => ({ type: 'box', layout: 'vertical', margin: 'lg', backgroundColor: COLOR_NOTE_BG, cornerRadius: 'md', paddingAll: '10px', contents: [text(str, { size: 'sm', weight: 'bold', color: COLOR_NOTE_FG, wrap: true })] });

// 濃紺の帯(右に件数など)+ 白い本文のカード
export const bubble = (title: string, right: string | null, body: FlexComponent[], altText: string): FlexMessage => ({
  type: 'flex',
  altText: altText.slice(0, 400),
  contents: { type: 'bubble', size: 'mega', header: header(title, right, COLOR_HEADER_BG), body: { type: 'box', layout: 'vertical', paddingAll: '16px', paddingTop: '4px', backgroundColor: '#FFFFFF', contents: body } },
});
