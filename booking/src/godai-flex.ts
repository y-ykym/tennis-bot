// ============================================================
// テニススクール(GODAI)の振替の結果カード(Flex Message。2026-12-12 本人依頼。それまでは文字だけの知らせ)。
//
//   buildTransferResultFlex(status, slot, source, { paid }) → カード(知らせない結果は null)
//
//   形は自動予約の結果カード(result-flex.ts)と同じ: 帯の色 = してほしいこと(緑: 良い知らせ / 琥珀: 対応が要る / 灰: うまくいかなかった)、
//   1 件の明細は表(振替先・コーチを太字)、赤は理由だけ、注意は薄い琥珀の箱。説明文は置かない。
//   通知に出る文字(altText)は、これまでの文字だけの知らせ(lib/godai-transfer.ts の transferResultText)そのまま。
// ============================================================
import { CANCEL_FEE_YEN, shortDate, sourceText, transferResultText, noLeftText, watchSlotText } from '../../lib/godai-transfer.ts';
import type { WatchSlot } from '../../lib/godai-transfer.ts';
import { restSlotText } from '../../lib/godai-rest.ts';
import { cardParts } from './result-flex.ts';
import type { FlexMessage } from './types.ts';
import type { messagingApi } from '@line/bot-sdk';

type FlexComponent = messagingApi.FlexComponent;
const { header, body, row, COLOR_OK, COLOR_FAIL, COLOR_ACT, COLOR_REASON } = cardParts;

const noteBox = (text: string): FlexComponent => ({
  type: 'box',
  layout: 'vertical',
  margin: 'md',
  backgroundColor: '#FFF7E6',
  cornerRadius: 'md',
  paddingAll: '10px',
  contents: [{ type: 'text', text, size: 'sm', color: '#8A4B00', wrap: true }],
});

// 結果ごとの帯(題・色)と、理由・お願い
function look(status: string, lesson: string): { title: string; color: string; reason?: string; ask?: string } | null {
  switch (status) {
    case 'done':
      return { title: '🔁 振替が完了だッポー！', color: COLOR_OK };
    case 'dry':
      return { title: '🔁 (お試し)確認画面まで進めたッポ', color: COLOR_FAIL, reason: '登録はしていないッポ' };
    case 'already':
      return { title: '🔁 見張りを解除したッポ', color: COLOR_FAIL, reason: 'もう受講予定に入っているッポ' };
    case 'source_closed':
      return { title: '🔁 見張りを解除したッポ', color: COLOR_FAIL, reason: '振替元の回の 1 時間前を過ぎたッポ' };
    case 'no_source':
      return { title: '🔁 振り替えられなかったッポ…', color: COLOR_FAIL, reason: lesson ? '振替元の回を選べなかったッポ…' : 'お休みの分(振替残)が無かったッポ…' };
    case 'unknown':
      return { title: '🔁 振替を確かめてほしいクル', color: COLOR_ACT, reason: '登録を送ったけど、結果を確かめられなかったッポ…', ask: 'スクールのマイページで確かめてほしいクル' };
    case 'failed':
      return { title: '🔁 振り替えられなかったッポ…', color: COLOR_FAIL, reason: '3 回失敗したッポ…', ask: 'スクールのマイページから操作してほしいクル' };
    default:
      return null;
  }
}

// お休みの分(振替残)が 0 回になって外した見張り。何枠あっても 1 枚(通数を増やさない)
export function buildNoLeftFlex(slots: WatchSlot[]): FlexMessage {
  return {
    type: 'flex',
    altText: noLeftText(slots).replaceAll('\n', ' / ').slice(0, 400),
    contents: {
      type: 'bubble',
      size: 'mega',
      header: header('🔁 見張りを解除したッポ', null, COLOR_FAIL),
      body: body([...slots.map((s) => row('振替先', watchSlotText(s), { strong: true })), row('理由', 'お休みの分(振替残)がもう無いッポ', { strong: true, color: COLOR_REASON })]),
    },
  };
}

export function buildTransferResultFlex(status: string, s: WatchSlot, source = '', { paid = false }: { paid?: boolean } = {}): FlexMessage | null {
  const lesson = sourceText(s);
  const l = look(status, lesson);
  if (!l) return null;
  const from = lesson ? `${lesson} の回` : source ? `${shortDate(source)} のお休みの分` : status === 'done' ? '' : 'お休みの分';
  const rows: FlexComponent[] = [
    row('振替先', restSlotText({ date: s.date, start: s.start, name: '' }).trim(), { strong: true }),
    s.coach ? row('コーチ', s.coach, { strong: true }) : row('クラス', s.name, { strong: true }),
    ...(from ? [row('振替元', from)] : []),
    ...(l.reason ? [row('理由', l.reason, { strong: true, color: COLOR_REASON })] : []),
    ...(l.ask ? [noteBox(l.ask)] : []),
    ...(status === 'done' && paid ? [noteBox(`⚠ 取り消すと ${CANCEL_FEE_YEN} 円かかるッポ(前日・当日のため)`)] : []),
  ];
  return {
    type: 'flex',
    altText: transferResultText(status, s, source, { paid }).replaceAll('\n', ' / ').slice(0, 400),
    contents: { type: 'bubble', size: 'mega', header: header(l.title, null, l.color), body: body(rows) },
  };
}
