// ============================================================
// 都の予約サイトの画面が持っているもの(ブラウザの中で実行する関数から触る分だけ)の型。
// src/reserve.ts・src/site-inpage.ts・server/server.ts の page.evaluate(…) に渡す関数は、Node ではなくサイトの画面の中で動く。
// そこで使うサイト側の変数・フォームは TypeScript の標準の型に無いので、ここに書いておく(型だけ。実行時には読み込まれない)。
// 中身はサイトの画面の作り(docs/site-notes.md)に合わせた約束で、サイトが変われば実行時に例外になる(reserve.ts が error として扱う)。
// ============================================================

interface Document {
  form1: HTMLFormElement; // どの画面にもある <form name="form1">(画面遷移はこのフォームの action を差し替えて送る)
}

interface Window {
  // サイトが読み込んでいる jQuery(Bootstrap のモーダルを閉じるのに使う)
  jQuery?: (element: Element) => { modal: (action: string) => void };
  // reCAPTCHA の JS(読み込まれたかどうかだけ見る)
  grecaptcha?: { execute?: unknown };
}

// サイトの JS が定義している、遷移先の URL
declare var gRsvWOpeHomeAction: string; // ホーム
declare var gRsvWTransUserAttestationEndAction: string; // ログアウト
