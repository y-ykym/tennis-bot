// ============================================================
// 都のサイトが画面に埋め込むエラー文言の読み取り(booking の予約・Worker の取消で共通)。
// 2026-12-03 に booking/src/reserve.ts から移した。きっかけ: 12/2 21:24 の乗り換えの取消で、サイトが完了画面ではなく
// 予約一覧(prwha1000)を返して取り消されなかったが、断った理由の文言を記録しておらず原因が分からなかった。
// ============================================================

// 画面に埋め込まれたサイト側のエラー文言を読む。
// サイトは失敗時に同じ画面を再表示し、<body onload="…errorMsg(&quot;文言&quot;, 0)…"> または showAlert(…) で文言を出す
// (モーダル表示なので page.on('dialog') では拾えない)。本文(innerText)の先頭は全ページ共通の非表示モーダル
// 「ご利用環境 × 対応ブラウザ …」なので、本文から理由を切り出すと誤る(2026-10-26 / 11-01 に「予約」後の
// 「エラーが発生しました。(施設予約に失敗しました。)」= 先を越された が error と記録され、無駄にやり直していた)。
// 戻り値: 文言(HTML エンティティと <BR> を戻したもの)。無ければ ''
export function siteErrorMessage(html: string | null | undefined): string {
  // 文言の中に引用符は入らない前提で、引用符を含まない範囲だけを取る(通常の確認画面は errorMsg(&quot;&quot;, 0) と空なので '' になる)
  const m = String(html || '').match(/(?:errorMsg|showAlert)\((?:&quot;|["'])((?:(?!&quot;)[^"'\n]){0,200})(?:&quot;|["'])\s*[,)]/);
  const text = m?.[1];
  if (!text || !text.trim()) return '';
  return text
    .replace(/&lt;BR\s*\/?&gt;|<BR\s*\/?>/gi, ' ')
    .replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ').trim();
}
