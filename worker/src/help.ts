// ============================================================
// フェーズ9 使い方カード: LINE で「へるぷ」と送ると、この bot が反応する合言葉の一覧をカードで返す
//
//   合言葉が増えて(よやく・せってい・うけつけ・きゃんせる…)覚えきれなくなったので、
//   「どの言葉を送ると何が返るか」を 1 枚で引けるようにする用途。
//
//   ┌──────────────────────────────────┐
//   │ 📖 使い方                             │  ← 濃紺ヘッダー(他のカードと同じ配色)
//   ├──────────────────────────────────┤
//   │ [よやく]     予約の一覧                │  ← 行をタップするとその合言葉が送られる(message アクション)
//   │              都営コートとテニスベアの予定 │
//   │ ───────────────────────────────── │
//   │ [いべんと]   イベントを探す            │
//   │ ───────────────────────────────── │
//   │ [せってい]   設定                      │
//   │              自動予約と空き通知を止める…  │
//   │ ───────────────────────────────── │
//   │ [うけつけ]   受付で見せるカード          │
//   │ ───────────────────────────────── │
//   │ [きゃんせる] 電話でキャンセル            │
//   │ ───────────────────────────────── │
//   │ [へるぷ]     この一覧                  │
//   │ 行をタップすると、その合言葉が送られるッポ │
//   └──────────────────────────────────┘
//
//   合言葉の文字列は各モジュールの定数を import して出す(ここに書き写さない。名前を変えたときにカードがずれないように)。
//   予約サイト・KV・Secrets には触らないので返信は 1 秒以内。フッターのボタンは置かない(行そのものが導線)。
// ============================================================
import { COMMAND_TEXT } from './line.ts';
import { AUTO_COMMAND_TEXT } from './auto.ts';
import { CARD_COMMAND_TEXT } from './card.ts';
import { CONTACT_COMMAND_TEXT } from './contacts.ts';
import { EVENT_COMMAND_TEXT } from './event-notify.ts';

// グループで受け付ける合言葉(前後の空白を除いた本文との完全一致)。定義は commands.ts
import { HELP_COMMAND_TEXT } from './commands.ts';
import type { FlexBox, FlexComponent, FlexMessage, FlexText, Reply, TextExtra } from './types.ts';

// カードの 1 行(合言葉・見出し・説明)
interface HelpRow {
  keyword: string;
  title: string;
  desc: string;
}
export { HELP_COMMAND_TEXT };

export const MSG_HELP_FAILED = '使い方を表示できなかったッポ…';

const COLOR_HEADER_BG = '#1F2A44';
const COLOR_TEXT = '#111827';
const COLOR_SUB = '#4B5563';
const COLOR_MUTED = '#6B7280';
const COLOR_LINE = '#E5E7EB';
const COLOR_PILL_BG = '#E8EDF5';
const COLOR_PILL_FG = '#1F2A44';

const text = (str: unknown, extra: TextExtra = {}): FlexText => ({ type: 'text', text: String(str), ...extra });

// カードに載せる合言葉の一覧(表示順)。keyword は各モジュールの定数そのもの(クイックリプライのボタンが送る文字と同じ)
//   title: したいこと(1 語)。desc: 補足(1 文まで。2026-11-10 に短くした。'' なら出さない)。読む人は家族・仲間なので、仕組みの用語(除外枠など)は使わない。
//   ON/OFF の打ち込み合言葉(じどうおん など)は載せない(設定カードのボタンで押せる。2026-09-25 本人決定)
export function helpRows(): HelpRow[] {
  return [
    { keyword: COMMAND_TEXT, title: '予約の一覧', desc: '都営コートとテニスベアの予定だッポ。キャンセルもここからだッポ' },
    { keyword: EVENT_COMMAND_TEXT, title: 'イベントを探す', desc: '近くのコートの土日祝の練習会や大会だッポ' },
    { keyword: AUTO_COMMAND_TEXT, title: '設定', desc: '自動予約と空き通知を止めたり戻したりできるッポ' },
    { keyword: CARD_COMMAND_TEXT, title: '受付で見せるカード', desc: '利用者カードの画像を人数分出すッポ' },
    { keyword: CONTACT_COMMAND_TEXT, title: '電話でキャンセル', desc: '都営コートの電話番号だッポ。タップでかかるッポ' },
    { keyword: HELP_COMMAND_TEXT, title: 'この一覧', desc: '' },
  ];
}

// 合言葉の枡の幅。一番長い「きゃんせる」(5 文字)が収まる幅に全行そろえ、右の説明の頭を縦に揃える
const PILL_WIDTH = '92px';

// 合言葉を薄い枡に入れて出す(設定カードの pill と同じ見え方)。幅は固定・中央寄せ
function keywordPill(keyword: string): FlexBox {
  return {
    type: 'box',
    layout: 'vertical',
    width: PILL_WIDTH,
    backgroundColor: COLOR_PILL_BG,
    cornerRadius: '6px',
    paddingTop: '3px',
    paddingBottom: '3px',
    paddingStart: '4px',
    paddingEnd: '4px',
    contents: [text(keyword, { size: 'sm', weight: 'bold', color: COLOR_PILL_FG, align: 'center' })],
  };
}

function helpRow({ keyword, title, desc }: HelpRow, { first }: { first: boolean }): FlexBox {
  const right = [
    text(title, { size: 'sm', weight: 'bold', color: COLOR_TEXT, wrap: true }),
    ...(desc ? [text(desc, { size: 'xs', color: COLOR_SUB, wrap: true, margin: 'xs' })] : []),
  ];
  return {
    type: 'box',
    layout: 'horizontal',
    margin: first ? 'lg' : 'md',
    paddingTop: '4px',
    paddingBottom: '4px',
    spacing: 'md',
    // 行のどこを押してもその合言葉がグループに送られる(そのまま bot が反応する)
    action: { type: 'message', label: keyword, text: keyword },
    contents: [
      { type: 'box', layout: 'vertical', flex: 0, width: PILL_WIDTH, contents: [keywordPill(keyword)] },
      { type: 'box', layout: 'vertical', flex: 1, contents: right },
    ],
  };
}

// 「へるぷ」への返信カード
export function buildHelpFlex(rows: HelpRow[] = helpRows()): FlexMessage {
  const body: FlexComponent[] = [];
  rows.forEach((r, i) => {
    if (i > 0) body.push({ type: 'separator', color: COLOR_LINE, margin: 'md' });
    body.push(helpRow(r, { first: i === 0 }));
  });
  body.push(text('行をタップすると、その合言葉が送られるッポ', { size: 'xs', color: COLOR_MUTED, margin: 'xl', wrap: true }));
  return {
    type: 'flex',
    altText: helpText(rows).slice(0, 400),
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: COLOR_HEADER_BG,
        paddingAll: '14px',
        paddingStart: '16px',
        paddingEnd: '16px',
        contents: [text('📖 使い方', { color: '#FFFFFF', weight: 'bold', size: 'lg' })],
      },
      body: { type: 'box', layout: 'vertical', paddingAll: '16px', paddingTop: '4px', backgroundColor: '#FFFFFF', contents: body },
    },
  };
}

// テキスト版(Flex が 400 で弾かれたときの再送と altText)。1 合言葉 1 行
export function helpText(rows: HelpRow[] = helpRows()): string {
  return ['📖 使い方(グループで送る合言葉)', ...rows.map((r) => `${r.keyword}: ${r.title}`)].join('\n');
}

// 「へるぷ」への返信。予約サイトにも KV にも行かない
export function buildHelpReply(): Reply {
  const rows = helpRows();
  return { flex: buildHelpFlex(rows), text: helpText(rows) };
}
