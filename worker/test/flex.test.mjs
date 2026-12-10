import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReservationFlex, buildCancelConfirmFlex, buildCancelResultFlex, cancelFailedText, buildPenaltyAlertFlex, jstNowHHMM, bubbleBytes, MAX_BUBBLE_BYTES, MAX_CAROUSEL_BYTES } from '../src/flex.ts';

const A = [
  { id: '2026000001', date: '2026-09-13', start: '11:00', end: '13:00', facility: '亀戸中央公園', status: '支払前' },
  { id: '2026000002', date: '2026-09-06', start: '09:00', end: '11:00', facility: '猿江恩賜公園', status: '支払済' },
];
const B = [{ id: '2026000003', date: '2026-09-21', start: '19:00', end: '21:00', facility: '猿江恩賜公園', status: '支払前' }];
const opts = { today: '2026-09-02' };
// 署名付き postback data の実物相当(約80文字)
const DATA = 'c|A|2026000123|20260918|1700|1900|大島小松川公園|3|1757200000.AAAAAAAAAAAAAAAAAAAAAA';

// Flex の木構造から text / span の文字列を全部集める
function texts(node, out = []) {
  if (Array.isArray(node)) node.forEach((n) => texts(n, out));
  else if (node && typeof node === 'object') {
    if ((node.type === 'text' || node.type === 'span') && typeof node.text === 'string') out.push(node.text);
    Object.values(node).forEach((v) => texts(v, out));
  }
  return out;
}
function find(node, pred, out = []) {
  if (Array.isArray(node)) node.forEach((n) => find(n, pred, out));
  else if (node && typeof node === 'object') {
    if (pred(node)) out.push(node);
    Object.values(node).forEach((v) => find(v, pred, out));
  }
  return out;
}
// 日付タイル。同じ幅の見えない箱(2 件目以降の左の空き)は背景色が無いので除く
const tiles = (msg) => find(msg.contents, (n) => n.width === '58px' && n.backgroundColor).map((n) => [texts(n).join(' '), n.backgroundColor]);
const pills = (msg) => find(msg.contents, (n) => n.action?.type === 'postback');

test('flex: 人ごとに 1 枚のカルーセル。ヘッダーは名前 + 件数(「現在」は出さない。2026-11-10)、行は日付昇順', () => {
  const msg = buildReservationFlex([{ label: '太郎', reservations: A }, { label: 'B', reservations: B }], opts);
  assert.equal(msg.type, 'flex');
  assert.equal(msg.altText, '📅 予約一覧 3件: 太郎 9/6(日) 9:00-11:00 猿江恩賜公園 ほか');
  assert.equal(msg.contents.type, 'carousel');
  assert.equal(msg.contents.contents.length, 2, '1 人 1 枚');
  const [a, b] = msg.contents.contents;
  assert.deepEqual(texts(a.header), ['太郎', '2件']);
  assert.deepEqual(texts(b.header), ['B', '1件']);
  const t = texts(a.body);
  assert.ok(t.indexOf('9:00 - 11:00') < t.indexOf('11:00 - 13:00'), '日付昇順(9/6 → 9/13)');
  assert.equal(t.includes('支払前') || t.includes('支払済'), false, '支払状況は表示しない');
  assert.deepEqual(tiles(msg)[0], ['9/6 日', '#FBE4E4'], '日付タイル');
  assert.equal(pills(msg).length, 0, 'cancelData が無ければボタンは出ない');
  for (const bubble of msg.contents.contents) {
    assert.equal(bubble.size, 'mega', 'カルーセル内のバブルは同じ幅');
    assert.equal(bubble.footer, undefined, 'フッターのリンクは置かない(2026-11-10)');
  }
  // 1 人だけならカルーセルにせずバブルそのまま
  const single = buildReservationFlex([{ label: 'A', reservations: A }], opts);
  assert.equal(single.contents.type, 'bubble');
  assert.deepEqual(texts(single.contents.header), ['A', '2件']);
});

test('flex: 日付タイルの色(日=赤 / 土=青 / 祝日=赤 / 平日=グレー)', () => {
  const reservations = [
    { date: '2026-09-06', start: '09:00', end: '11:00', facility: 'x' }, // 日
    { date: '2026-09-05', start: '09:00', end: '11:00', facility: 'x' }, // 土
    { date: '2026-09-21', start: '09:00', end: '11:00', facility: 'x' }, // 月(敬老の日)
    { date: '2026-09-24', start: '09:00', end: '11:00', facility: 'x' }, // 木
  ];
  const msg = buildReservationFlex([{ label: 'A', reservations }], opts);
  assert.deepEqual(tiles(msg), [
    ['9/5 土', '#E3EEFB'],
    ['9/6 日', '#FBE4E4'],
    ['9/21 月', '#FBE4E4'],
    ['9/24 木', '#EEF0F3'],
  ]);
});

test('flex: 片方0件・片方失敗は、それぞれのカードに表示', () => {
  const msg = buildReservationFlex([{ label: 'A', reservations: [] }, { label: 'B', error: new Error('x') }], opts);
  const [a, b] = msg.contents.contents;
  assert.deepEqual(texts(a.header), ['A', '0件']);
  assert.ok(texts(a.body).includes('予約はないッポ'));
  assert.deepEqual(texts(b.header), ['B', '取得失敗']);
  assert.equal(b.header.backgroundColor, '#6B7280', '失敗はグレーのヘッダー');
  assert.ok(texts(b.body).some((s) => s.includes('繋がらなかったッポ…')));
  assert.equal(msg.altText, '📅 予約一覧 0件');
});

test('flex: JSTの現在時刻', () => {
  assert.equal(jstNowHHMM(new Date('2026-09-02T15:30:00Z')), '00:30');
  assert.equal(jstNowHHMM(new Date('2026-09-02T06:05:00Z')), '15:05');
});

test('flex: 今日・明日の補足ラベルは公園名の行に付く', () => {
  const msg = buildReservationFlex(
    [{ label: 'A', reservations: [{ date: '2026-09-03', start: '09:00', end: '11:00', facility: '猿江恩賜公園' }] }],
    opts
  );
  const t = texts(msg.contents);
  assert.ok(t.includes('  明日'));
  assert.ok(t.indexOf('\n猿江恩賜公園') < t.indexOf('  明日'), '公園名の後ろ');
});

test('flex: キャンセルボタン(postback ピル)は cancelData がある行だけ。終了済みには付けない', () => {
  const reservations = [
    { id: '1', date: '2026-09-03', start: '09:00', end: '11:00', facility: '猿江恩賜公園', cancelData: DATA },
    { id: '2', date: '2026-09-02', start: '09:00', end: '11:00', facility: '亀戸中央公園', cancelData: DATA }, // 当日・終了
    { id: '3', date: '2026-09-05', start: '09:00', end: '11:00', facility: '大島小松川公園' }, // data 無し
  ];
  const msg = buildReservationFlex([{ label: 'A', reservations }], { today: '2026-09-02', nowHHMM: '12:00' });
  const p = pills(msg);
  assert.equal(p.length, 1);
  assert.deepEqual(p[0].action, { type: 'postback', label: 'キャンセル', data: DATA, displayText: '9/3 9:00 猿江恩賜公園 をキャンセル' });
  assert.ok(texts(msg.contents).includes('  終了'));
});

test('flex: 各カード 28,000 バイト・全体 49,000 バイト以内(15+15 行は全部載る / 26+26 行は減らして「…ほかN件」)', () => {
  const mk = (n) =>
    Array.from({ length: n }, (_, i) => ({
      id: String(2026000100 + i),
      date: `2026-${String(10 + Math.floor(i / 28)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`,
      start: '17:00',
      end: '19:00',
      facility: ['猿江恩賜公園', '亀戸中央公園', '大島小松川公園'][i % 3],
      cancelData: DATA,
    }));
  const total = (msg) => msg.contents.contents.reduce((n, b) => n + bubbleBytes(b), 0);
  const msg9 = buildReservationFlex([{ label: '太郎', reservations: mk(15) }, { label: 'B', reservations: mk(15) }], opts);
  assert.equal(pills(msg9).length, 30, '15+15 行は全部載る(以前の 1 枚 24 行の上限より増えた)');
  assert.equal(texts(msg9.contents).some((s) => s.startsWith('…ほか')), false);
  assert.ok(total(msg9) <= MAX_CAROUSEL_BYTES, `${total(msg9)} bytes`);

  const msg30 = buildReservationFlex([{ label: '太郎', reservations: mk(26) }, { label: 'B', reservations: mk(26) }], opts);
  for (const b of msg30.contents.contents) assert.ok(bubbleBytes(b) <= MAX_BUBBLE_BYTES, `${bubbleBytes(b)} bytes`);
  assert.ok(total(msg30) <= MAX_CAROUSEL_BYTES, `${total(msg30)} bytes`);
  const shown = pills(msg30).length;
  assert.ok(shown >= 30 && shown < 52, `表示行数 ${shown}`);
  assert.ok(texts(msg30.contents).some((s) => /^…ほか\d+件$/.test(s)));
});

test('flex: フッターのリンク(予約サイトを開く・一覧を更新)は置かない(2026-11-10 本人決定)', () => {
  const msg = buildReservationFlex([{ label: 'A', reservations: A }], opts);
  assert.equal(msg.contents.footer, undefined);
  assert.equal(find(msg.contents, (n) => n.type === 'button').length, 0);
  // 取得失敗の案内はボタンではなく合言葉を指す
  const failed = buildReservationFlex([{ label: 'A', error: 'x' }, { label: 'B', reservations: A }], opts);
  assert.ok(texts(failed.contents.contents[0].body).some((s) => s.includes('もう一度「よやく」を送ってほしいクル')));
});

test('flex: 確認カード(ペナルティ警告あり/なし・ボタン2つ)', () => {
  const r = { id: '2026000123', date: '2026-09-18', start: '17:00', end: '19:00', facility: '大島小松川公園' };
  const msg = buildCancelConfirmFlex({ label: '太郎', reservation: r, penalty: true, penaltyDay: 3, yesData: 'Y', noData: 'n' }, { today: '2026-09-16' });
  const t = texts(msg.contents);
  assert.deepEqual(t.slice(0, 2), ['⚠️ キャンセルの確認', '10分以内'], '帯: 題 + 期限');
  assert.deepEqual(find(msg.contents.header, (n) => n.text === '10分以内').map((n) => [n.size, n.weight, n.color]), [['sm', 'bold', '#FFFFFF']], '期限は 14px・太字・白');
  assert.ok(t.includes('この予約をキャンセルするッポ？'));
  // 予約結果と同じ表(2026-11-10 本人指定)。予約者・日時・公園は太字、予約番号は細字
  const rows = find(msg.contents.body, (n) => n.type === 'box' && n.layout === 'horizontal').map((b) => [b.contents[0].text, b.contents[1].text, b.contents[1].weight]);
  assert.deepEqual(rows, [
    ['予約者', '太郎', 'bold'],
    ['日時', '9/18(金) 17:00-19:00', 'bold'],
    ['公園', '大島小松川公園', 'bold'],
    ['予約番号', '2026000123', undefined],
  ]);
  assert.equal(tiles(msg).length, 0, '日付タイルは使わない');
  assert.ok(t.some((s) => s.includes('利用日が3日以内だから')));
  assert.equal(t.some((s) => s.includes('支払')), false, '支払状況は出さない');
  assert.equal(t.some((s) => s.includes('取り消せません')), false);
  const pb = pills(msg).map((b) => b.action);
  assert.deepEqual(pb, [
    { type: 'postback', label: 'はい、キャンセルする', data: 'Y', displayText: 'はい' },
    { type: 'postback', label: 'いいえ', data: 'n', displayText: 'いいえ' },
  ]);
  assert.equal(msg.contents.footer.layout, 'vertical', 'ボタンは縦積み(省略されないように)');
  assert.equal(find(msg.contents, (n) => n.adjustMode === 'shrink-to-fit').length, 1, '題は縮小して1行に収める');
  assert.ok(bubbleBytes(msg.contents) < 4000);
  const noWarn = buildCancelConfirmFlex({ label: 'A', reservation: r, penalty: false, yesData: 'Y', noData: 'n' }, { today: '2026-09-02' });
  assert.equal(texts(noWarn.contents).some((s) => s.includes('ペナルティ')), false);
  assert.match(msg.altText, /^キャンセルの確認: 太郎 9\/18\(金\) 17:00-19:00 大島小松川公園$/);
});

test('flex: 結果カード(成功=緑・打ち消し線 / 失敗=グレー・サイト確認の案内)', () => {
  const r = { id: '2026000123', date: '2026-09-18', start: '17:00', end: '19:00', facility: '大島小松川公園' };
  const ok = buildCancelResultFlex({ ok: true, label: '太郎', reservation: r });
  const t = texts(ok.contents);
  assert.deepEqual(texts(ok.contents.header), ['✅ キャンセルしたッポ'], '時刻は出さない(2026-11-10)');
  const rows = find(ok.contents.body, (n) => n.type === 'box' && n.layout === 'horizontal').map((b) => [b.contents[0].text, b.contents[1].text, b.contents[1].decoration]);
  assert.deepEqual(rows, [
    ['予約者', '太郎', undefined],
    ['日時', '9/18(金) 17:00-19:00', 'line-through'],
    ['公園', '大島小松川公園', 'line-through'],
    ['予約番号', '2026000123', undefined],
  ]);
  assert.ok(t.includes('2026000123'));
  assert.equal(ok.contents.header.backgroundColor, '#15803D');
  assert.equal(find(ok.contents, (n) => n.decoration === 'line-through').length, 2, '取り消した日時と公園');
  assert.equal(ok.contents.footer, undefined, 'フッターのリンクは置かない(2026-11-10)');
  const ng = buildCancelResultFlex({ ok: false, label: '太郎', reservation: r });
  const t2 = texts(ng.contents);
  assert.equal(t2[0], 'キャンセルできなかったッポ…');
  assert.ok(t2.some((s) => s.includes('予約サイトで状態を確認')));
  assert.equal(ng.contents.header.backgroundColor, '#6B7280');
  assert.equal(ng.contents.footer, undefined);
  // 取消を送っていない(ログイン途中で時間切れ)と、送ったが結果不明を分けて伝える(2026-11-24)
  const notSent = texts(buildCancelResultFlex({ ok: false, status: 'not_sent', label: '太郎', reservation: r }).contents);
  assert.ok(notSent.some((s) => s.includes('取消はされていないッポ')));
  const unknown = texts(buildCancelResultFlex({ ok: false, status: 'unknown', label: '太郎', reservation: r }).contents);
  assert.ok(unknown.some((s) => s.includes('取消されているかもしれないッポ')));
  assert.match(cancelFailedText('not_sent'), /^キャンセルできなかったッポ… .*取消はされていないッポ/);
  assert.match(cancelFailedText('failed'), /予約サイトで状態を確認/);
});

// ---- フェーズ4 ペナルティ予告アラートのカード ----
test('buildPenaltyAlertFlex: 23:35 版は見出しが変わり、取得失敗した人の断り書きと行数上限が付く', () => {
  const r = (over = {}) => ({ id: '1', date: '2026-09-21', start: '09:00', end: '11:00', facility: '猿江恩賜公園', cancelData: 'c|A|x', ...over });
  const rows = Array.from({ length: 18 }, (_, i) => ({ label: i % 2 ? 'B' : '太郎', reservation: r({ id: String(i) }) }));

  const morning = buildPenaltyAlertFlex({ rows: [{ label: '太郎', reservation: r() }], kind: 'morning' });
  assert.deepEqual(texts(morning.contents.header), ['⏰ 今日中にキャンセル'], '見出し右の時刻は出さない(題が切れるため)');
  const mt = texts(morning.contents);
  assert.ok(mt.includes('⏰ 今日中にキャンセル'));
  assert.ok(mt.includes('今日 23:59 までなら、ペナルティなしで取り消せるッポ'));
  assert.equal(mt.some((s) => s.includes('日付が変わると')), false, '同じ内容の ⚠ 枠は置かない(2026-11-10)');
  assert.equal(morning.contents.footer, undefined, 'フッターのリンクは置かない');
  assert.equal(find(morning.contents, (n) => n.type === 'postback').length, 1);

  const night = buildPenaltyAlertFlex({ rows, kind: 'deadline', failedLabels: ['B'] });
  const nt = texts(night.contents);
  assert.ok(nt.includes('⏰ まもなく期限(23:59)'));
  assert.ok(nt.some((s) => s.includes('まもなく期限だッポ')));
  assert.ok(nt.some((s) => s.includes('…ほか3件')), '15行を超えた分はまとめる');
  assert.ok(nt.some((s) => s.includes('B は予約サイトに繋がらず確認できていないッポ')));
  assert.ok(bubbleBytes(night.contents) <= MAX_BUBBLE_BYTES);
});

// ---- フェーズ5 テニスベアの合流(§15) ----
const TB = [
  { source: 'tennisbear', id: '1621297', title: 'ストローク多め練', date: '2026-09-22', start: '19:00', end: '21:00', facility: '亀戸中央公園テニスコート', organizer: false },
  { source: 'tennisbear', id: '2', title: '朝練', date: '2026-09-08', start: '09:00', end: '11:00', facility: '', organizer: true },
];

test('flex: テニスベアの参加状態は時間の右にオレンジのラベル(キャンセルピルと同じ形・押せない)。状態なし(普通の参加)は何も足さない。終了済みは薄いグレー', () => {
  const waiting = { ...TB[0], tbStatus: 'キャンセル待ち', tbStatusType: 'tagGreen' };
  const joined = { ...TB[1], tbStatus: '', tbStatusType: '' };
  const msg = buildReservationFlex([{ label: 'A', reservations: [], tennisbear: { events: [waiting, joined] } }], opts);
  const pill = (root, label) => find(root, (n) => n.type === 'box' && n.cornerRadius === 'xl' && texts(n).join('') === label);
  const [st, ...more] = pill(msg.contents, 'キャンセル待ち');
  assert.ok(st, 'ラベルが出る');
  assert.equal(more.length, 0, 'ラベルは 1 つだけ(朝練には付かない)');
  assert.equal(st.backgroundColor, '#FFEDD5');
  assert.equal(st.contents[0].color, '#C2410C');
  assert.equal(st.action, undefined, '押せない(行全体の uri アクションだけ)');
  assert.equal(st.paddingAll, '6px');
  // ラベルは時間の右(時間の行 = [時間テキスト, ラベル])。イベント名以降は別のテキストで、幅を圧迫しない
  const timeRow = find(msg.contents, (n) => n.type === 'box' && n.layout === 'horizontal' && n.contents?.[1] === st)[0];
  assert.ok(timeRow);
  assert.deepEqual(texts(timeRow.contents[0]), ['19:00 - 21:00']);
  const column = find(msg.contents, (n) => n.type === 'box' && n.layout === 'vertical' && n.contents?.[0] === timeRow)[0];
  assert.equal(column.flex, 1);
  const restText = column.contents[1];
  assert.equal(restText.type, 'text');
  assert.ok(restText.wrap && restText.lineSpacing === '5px');
  assert.equal(restText.contents[0].text, '🐻 ストローク多め練', '2 段目の先頭は改行なしで始まる');
  assert.ok(texts(restText).join('').includes('\n亀戸中央公園テニスコート'));
  assert.ok(!texts(column).join('').includes('キャンセル待ち') || texts(column).join('').indexOf('キャンセル待ち') < texts(column).join('').indexOf('🐻'), '本文には重ねて出さない');
  // 状態の無い 🐻 の行は従来どおり 1 つのテキスト(時間 + 改行 + 🐻 イベント名)
  const plain = find(msg.contents, (n) => n.type === 'text' && n.contents?.[0]?.text === '9:00 - 11:00')[0];
  assert.ok(plain && plain.contents[1].text === '\n🐻 朝練');
  // 「中止」だけ濃いグレー(2026-10-02 本人決定。色種別 tagDarkGray でも文言「中止」でも)。それ以外の文言はオレンジ
  const callOff = buildReservationFlex([{ label: 'A', reservations: [], tennisbear: { events: [{ ...TB[0], tbStatus: '中止', tbStatusType: 'tagDarkGray' }] } }], opts);
  assert.equal(pill(callOff.contents, '中止')[0].backgroundColor, '#E5E7EB');
  assert.equal(pill(callOff.contents, '中止')[0].contents[0].color, '#374151');
  const callOff2 = buildReservationFlex([{ label: 'A', reservations: [], tennisbear: { events: [{ ...TB[0], tbStatus: '中止', tbStatusType: '' }] } }], opts);
  assert.equal(pill(callOff2.contents, '中止')[0].backgroundColor, '#E5E7EB');
  const applying = buildReservationFlex([{ label: 'A', reservations: [], tennisbear: { events: [{ ...TB[0], tbStatus: '承認待ち', tbStatusType: 'tagOrange' }] } }], opts);
  assert.equal(pill(applying.contents, '承認待ち')[0].backgroundColor, '#FFEDD5');
  // 終了済みの行は薄いグレーのラベル
  const past = buildReservationFlex([{ label: 'A', reservations: [], tennisbear: { events: [{ ...waiting, date: '2026-09-02', start: '08:00', end: '10:00' }] } }], { today: '2026-09-02', nowHHMM: '12:00' });
  const pp = pill(past.contents, 'キャンセル待ち')[0];
  assert.equal(pp.backgroundColor, '#F3F4F6');
  assert.equal(pp.contents[0].color, '#B0B5BD');
  // 都の予約とまとまった行(tbTitle)でも 🐻 イベント名の右に出る
  const site = [{ id: '2026000009', date: '2026-09-22', start: '19:00', end: '21:00', facility: '大島小松川公園', status: '支払済' }];
  const ev = { source: 'tennisbear', id: '1621297', title: 'ストローク多め練', date: '2026-09-22', start: '19:00', end: '21:00', facility: '大島小松川公園Ａ', placeCode: '0100010020', tbStatus: '承認待ち', tbStatusType: 'tagOrange' };
  const merged = buildReservationFlex([{ label: 'A', reservations: site, tennisbear: { events: [ev] } }], opts);
  const mt = texts(merged.contents).join('');
  assert.ok(mt.indexOf('\n🐻 ストローク多め練') < mt.indexOf('  承認待ち'), 'まとまった行は右端がキャンセルピルなので、🐻 イベント名の右に文字で出す');
  assert.equal(pill(merged.contents, '承認待ち').length, 0, 'まとまった行にはラベルを置かない(キャンセルピルと並ばない)');
});

test('flex(§15): テニスベアの行は 🐻 イベント名 + コート名、都の行と日付順に混ざり、キャンセルボタンは付かない', () => {
  const site = A.map((r) => ({ ...r, cancelData: DATA }));
  const msg = buildReservationFlex([{ label: '太郎', reservations: site, tennisbear: { events: TB } }], opts);
  assert.equal(msg.contents.type, 'bubble');
  assert.deepEqual(texts(msg.contents.header), ['太郎', '4件'], '件数はテニスベア込み');
  assert.deepEqual(
    tiles(msg).map(([t]) => t),
    ['9/6 日', '9/8 火', '9/13 日', '9/22 火'],
    '日付順に混ざる(9/6 都 → 9/8 🐻 → 9/13 都 → 9/22 🐻)'
  );
  const t = texts(msg.contents.body);
  assert.ok(t.includes('\n🐻 ストローク多め練'));
  assert.ok(t.includes('\n亀戸中央公園テニスコート'), 'コート名はイベント名の下');
  assert.ok(t.includes('\n🐻 朝練'));
  assert.equal(t.filter((s) => s.includes('主催')).length, 0, '主催の印は付けない');
  assert.equal(pills(msg).length, 2, 'キャンセルボタンは都の 2 行だけ');
  assert.equal(t.some((s) => s.includes('テニスベアの取得に失敗')), false);
  assert.equal(msg.altText, '📅 予約一覧 4件: 太郎 9/6(日) 9:00-11:00 猿江恩賜公園 ほか');
});

test('flex(§15): テニスベアの cancelData は無視する(万一混ざってもボタンにしない)', () => {
  const msg = buildReservationFlex([{ label: 'A', reservations: [], tennisbear: { events: [{ ...TB[0], cancelData: DATA }] } }], opts);
  assert.equal(pills(msg).length, 0);
  assert.equal(msg.altText, '📅 予約一覧 1件: A 9/22(火) 19:00-21:00 🐻 ストローク多め練');
});

test('flex(§15): テニスベアの行は行全体がイベント詳細ページへの uri アクション(都の行には付かない・ID が無ければ付かない)', () => {
  const site = A.map((r) => ({ ...r, cancelData: DATA }));
  const msg = buildReservationFlex([{ label: 'A', reservations: site, tennisbear: { events: TB } }], opts);
  const links = find(msg.contents, (n) => n.action?.type === 'uri' && n.type === 'box' && n.layout === 'horizontal');
  assert.deepEqual(
    links.map((n) => n.action.uri).sort(),
    ['https://www.tennisbear.net/event/1621297/info', 'https://www.tennisbear.net/event/2/info'],
    'テニスベアの 2 行だけ。URL は「いべんと」の行と同じ /event/{id}/info'
  );
  assert.ok(links.every((n) => texts(n).some((t) => t.includes('🐻'))), 'リンクが付くのは 🐻 の行だけ');
  assert.equal(pills(msg).length, 2, '都の行のキャンセルボタンはそのまま');
  // 終了済みのテニスベアの行にも付ける(ページは残っている)。ID が無い行には付けない
  const past = buildReservationFlex([{ label: 'A', reservations: [], tennisbear: { events: [{ ...TB[0], date: '2026-09-02', start: '08:00', end: '10:00' }, { ...TB[1], id: '' }] } }], { today: '2026-09-02', nowHHMM: '12:00' });
  const pastLinks = find(past.contents, (n) => n.action?.type === 'uri' && n.type === 'box' && n.layout === 'horizontal');
  assert.deepEqual(pastLinks.map((n) => n.action.uri), ['https://www.tennisbear.net/event/1621297/info']);
});

test('flex(§15): テニスベアだけ失敗 → 都の予約は普通に出し、カード末尾に小さく 1 行', () => {
  const msg = buildReservationFlex([{ label: 'A', reservations: A, tennisbear: { error: new Error('x') } }, { label: 'B', reservations: B }], opts);
  const [a, b] = msg.contents.contents;
  assert.deepEqual(texts(a.header), ['A', '2件']);
  const last = texts(a.body).at(-1);
  assert.equal(last, '🐻 テニスベアの取得に失敗したッポ…');
  assert.equal(texts(b.body).some((s) => s.includes('テニスベア')), false, 'B には出ない');
  // 都が 0 件でも黙って「予約はありません」だけにしない
  const zero = buildReservationFlex([{ label: 'A', reservations: [], tennisbear: { error: new Error('x') } }], opts);
  assert.deepEqual(texts(zero.contents.body), ['予約はないッポ', '🐻 テニスベアの取得に失敗したッポ…']);
});

test('flex(§15): 都だけ失敗 → 「繋がらなかったッポ…」の下にテニスベアの予定を出す(ヘッダーは従来どおり取得失敗)', () => {
  const msg = buildReservationFlex([{ label: 'A', error: new Error('x'), tennisbear: { events: TB } }], opts);
  const t = texts(msg.contents.body);
  assert.deepEqual(texts(msg.contents.header), ['A', '取得失敗']);
  assert.equal(msg.contents.header.backgroundColor, '#6B7280');
  assert.ok(t[0].includes('繋がらなかったッポ…'));
  assert.ok(t.indexOf('\n🐻 朝練') > 0 && t.indexOf('\n🐻 朝練') < t.indexOf('\n🐻 ストローク多め練'));
  assert.equal(pills(msg).length, 0);
  assert.equal(msg.altText, '📅 予約一覧 2件: A 9/8(火) 9:00-11:00 🐻 朝練 ほか');
});

test('flex(§15): テニスベアの行も 30KB 制限の行数調整に入る(「…ほかN件」)', () => {
  const mk = (n) =>
    Array.from({ length: n }, (_, i) => ({
      source: 'tennisbear',
      id: String(i),
      title: `イベント${i}`,
      date: `2026-${String(10 + Math.floor(i / 28)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`,
      start: '19:00',
      end: '21:00',
      facility: '亀戸中央公園テニスコート',
    }));
  const msg = buildReservationFlex([{ label: 'A', reservations: A, tennisbear: { events: mk(40) } }], opts);
  assert.ok(bubbleBytes(msg.contents) <= MAX_BUBBLE_BYTES);
  assert.ok(texts(msg.contents).some((s) => /^…ほか\d+件$/.test(s)));
});

// ---- 同じ日付を 1 つのタイルにまとめる(2026-09-17 変更) ----
test('flex: 同じ日の予定は 1 つの日付タイルの右に時間順で縦に並ぶ。キャンセルボタンは予定ごと、罫線は日と日の間だけ', () => {
  const reservations = [
    { id: '2', date: '2026-09-23', start: '15:00', end: '17:00', facility: '大島小松川公園', cancelData: DATA },
    { id: '1', date: '2026-09-22', start: '13:00', end: '15:00', facility: '猿江恩賜公園', cancelData: DATA },
    { id: '3', date: '2026-09-25', start: '09:00', end: '11:00', facility: '大島小松川公園', cancelData: DATA },
    { id: '4', date: '2026-09-25', start: '11:00', end: '13:00', facility: '大島小松川公園', cancelData: DATA },
  ];
  const TBX = [
    { source: 'tennisbear', id: 'a', title: 'ストローク多め練', date: '2026-09-22', start: '19:00', end: '21:00', facility: '大島小松川公園Ａ' },
    { source: 'tennisbear', id: 'b', title: 'ストローク多め練', date: '2026-09-23', start: '19:00', end: '21:00', facility: '大島小松川公園Ａ' },
  ];
  const msg = buildReservationFlex([{ label: '太郎', reservations, tennisbear: { events: TBX } }], { today: '2026-09-17', nowHHMM: '12:00' });
  assert.deepEqual(texts(msg.contents.header), ['太郎', '6件'], '件数は予定の数のまま');
  assert.deepEqual(tiles(msg).map(([t]) => t), ['9/22 火', '9/23 水', '9/25 金'], 'タイルは日ごとに 1 つ');
  assert.equal(pills(msg).length, 4, 'キャンセルボタンは都の 4 件ぶん');
  assert.equal(find(msg.contents.body, (n) => n.type === 'separator').length, 2, '罫線は日と日の間(2 本)だけ');
  // 9/22 のまとまり: 13:00(都・ボタン付き)→ 19:00(🐻・ボタン無し)の順に 1 行ずつ
  const day22 = find(msg.contents.body, (n) => n.margin === 'xl' && n.layout === 'vertical')[0];
  assert.equal(day22.contents.length, 2, '2 件ぶんの行');
  const [line1, line2] = day22.contents;
  // 1 件目の左が日付タイル(背景色あり)、2 件目の左は同じ幅の見えない箱
  assert.equal(line1.contents[0].backgroundColor, '#FBE4E4', '1 件目の左に日付タイル(9/22 は国民の休日なので赤)');
  assert.equal(line1.contents[0].width, '58px');
  assert.equal(line2.contents[0].backgroundColor, undefined, '2 件目の左は空き箱');
  assert.equal(line2.contents[0].width, '58px', '時間の開始位置は 1 件目と揃う');
  assert.equal(line1.alignItems, 'flex-start', 'タイルの上端を 1 件目の時間の行に揃える');
  assert.ok(texts(line1).includes('13:00 - 15:00') && pills(line1).length === 1);
  assert.ok(texts(line2).includes('19:00 - 21:00') && texts(line2).includes('\n🐻 ストローク多め練') && pills(line2).length === 0);
  assert.equal(line2.margin, 'xl', '同じ日の 2 件目は 16px 空ける(罫線は引かない)');
});

test('flex: 同じ日に終了済みとこれからの予定が混ざれば、タイルは通常色・終了した枝だけグレー。全部終了ならタイルもグレー', () => {
  const reservations = [
    { id: '1', date: '2026-09-02', start: '09:00', end: '11:00', facility: '亀戸中央公園', cancelData: DATA }, // 終了
    { id: '2', date: '2026-09-02', start: '17:00', end: '19:00', facility: '猿江恩賜公園', cancelData: DATA }, // これから
  ];
  const msg = buildReservationFlex([{ label: 'A', reservations }], { today: '2026-09-02', nowHHMM: '12:00' });
  assert.deepEqual(tiles(msg), [['9/2 水', '#EEF0F3']], '平日の通常色');
  assert.equal(pills(msg).length, 1, 'ボタンはこれからの 1 件だけ');
  const t = texts(msg.contents.body);
  assert.ok(t.includes('  終了') && t.includes('  今日'));
  const allPast = buildReservationFlex([{ label: 'A', reservations }], { today: '2026-09-02', nowHHMM: '20:00' });
  assert.deepEqual(tiles(allPast), [['9/2 水', '#F3F4F6']], '全部終了ならグレー');
  assert.equal(pills(allPast).length, 0);
});

test('flex: 「…ほかN件」は予定の数で数える(同じ日にまとめても上限の意味は変わらない)', () => {
  const same = Array.from({ length: 30 }, (_, i) => ({ id: String(i), date: '2026-10-01', start: `${String(6 + (i % 16)).padStart(2, '0')}:00`, end: '23:00', facility: '大島小松川公園', cancelData: DATA }));
  const msg = buildReservationFlex([{ label: 'A', reservations: same }, { label: 'B', reservations: same }], opts);
  for (const b of msg.contents.contents) assert.ok(bubbleBytes(b) <= MAX_BUBBLE_BYTES, `${bubbleBytes(b)} bytes`);
  assert.equal(tiles(msg).length, 2, '1 人 1 日なのでタイルは 1 人 1 個');
  assert.ok(texts(msg.contents).some((s) => /^…ほか\d+件$/.test(s)));
});

test('flex: 同じ枠を都で予約しテニスベアでも募集している行は 1 行にまとめ、キャンセルボタンは残す', () => {
  const site = [{ id: '2026000123', date: '2026-09-22', start: '19:00', end: '21:00', facility: '大島小松川公園', status: '支払前', cancelData: DATA }];
  const ev = { source: 'tennisbear', id: '1621297', title: 'ストローク多め練', date: '2026-09-22', start: '19:00', end: '21:00', facility: '大島小松川公園Ａ', placeCode: '0100010020', organizer: true };
  const msg = buildReservationFlex([{ label: 'A', reservations: site, tennisbear: { events: [ev] } }], opts);
  assert.deepEqual(texts(msg.contents.header), ['A', '1件'], '2 行に見せず 1 件と数える');
  assert.deepEqual(tiles(msg).map(([t]) => t), ['9/22 火'], '日付タイルも 1 つ');
  const t = texts(msg.contents.body);
  assert.ok(t.includes('\n大島小松川公園'), '土台は都の行(公園名は都の表記)');
  assert.ok(t.includes('\n🐻 ストローク多め練'), 'テニスベアのイベント名も残す');
  assert.equal(pills(msg).length, 1, '都の予約なのでキャンセルボタンは付く');
  // 2026-10-13: まとめた行(主催イベント)もタップで詳細ページを開く。キャンセルピルと取り合わないよう文字の部分にだけ付ける
  const links = find(msg.contents, (n) => n.action?.type === 'uri' && n.type === 'text' && texts(n).some((x) => x.includes('🐻')));
  assert.deepEqual(links.map((n) => n.action.uri), ['https://www.tennisbear.net/event/1621297/info']);
  assert.equal(find(msg.contents, (n) => n.action?.type === 'uri' && n.type === 'box' && n.layout === 'horizontal').length, 0, '行全体には付けない');
});
