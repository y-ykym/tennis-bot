// ============================================================
// lib/ 全体で使う型。型だけのファイルなので、実行時には何も残らない
// (各ファイルは import type で読む。Node が型を消してそのまま動かす)
// ============================================================

// 監視対象の公園(lib/config.ts の PARKS の 1 件)
export interface Park {
  name: string; // サイト表記の公園名
  code: string; // サイトの公園コード(例 "1040")
  keyword: string; // 施設名との部分一致キーワード
  weekdayStartHours: number[]; // 平日に監視する開始時刻(時)。空なら平日は見ない
  priority: number; // 自動予約の優先順(小さいほど先)
  area?: string; // 都サイトの地域番号(施設一覧の選択肢。江東区 = 108)。全公園が同じ地域なら照会を地域でまとめて 1 本で取る(lib/scrape.ts)
}

// 予約者(2026-12-02 から普段は平日・土日祝とも A。B・C は「せってい」の追加枠で名義を選んだ枠だけ。2026-12-15)
export type Person = 'A' | 'B' | 'C';

// 照会間隔の時間帯 1 行(lib/config.ts の AUTO_BOOKING.POLL_SCHEDULE)
export interface PollScheduleRow {
  DAY?: number; // 毎月この日だけ(無ければ毎日)
  FROM: string; // JST "HH:MM"
  TO: string; // JST "HH:MM"
  POLL_INTERVAL_MS: number;
  MAX_BACKOFF_MS?: number; // 連続失敗でも間隔をこれより広げない
  STEP_TIMEOUT_MS?: number; // 自動予約で画面の移動を待つ上限(無ければ環境変数 STEP_TIMEOUT_MS)
}

// 空き枠(lib/scrape.ts が返す形)
export interface Slot {
  facility: string; // 施設名(サイト表記のまま。例 "猿江恩賜公園")
  date: string; // "YYYY-MM-DD"
  time: string; // 時間帯(例 "19:00-21:00")
  count: number; // 空き面数
}

// 「枠を指すもの」全般。空き枠・予約一覧の行・予約指示のどれでも受けられる形(lib/auto-rules.ts の slotKey を参照)
//   空き枠   { facility, date, time:'13:00-15:00' }
//   予約     { facility, date, start:'13:00' }
//   予約指示 { park:'1160', date, startHour:13 }
// 省略できる項目は、無い・null のどちらもありうる(JSON で受け取るため)
export interface SlotRef {
  park?: string | null; // 公園コード
  facility?: string | null; // 施設名
  date: string; // "YYYY-MM-DD"
  time?: string | null; // "HH:MM-HH:MM"
  start?: string | null; // "HH:MM"
  startHour?: number | null;
  person?: string | null; // 追加枠だけ: 予約する名義('A' | 'B' | 'C')。無ければ普段の名義(personFor。2026-12-15)
}

// その人の予定(都の予約一覧の行、またはテニスベアのイベント)
// どの項目も、無い・null がありうる(日付や開始時刻が読めなかった予定は、判定で無視される)
export interface Plan {
  date?: string | null; // "YYYY-MM-DD"
  start?: string | null; // "HH:MM"
  end?: string | null; // "HH:MM"。分からなければ空
  park?: string | null; // 公園コード。都営以外のコートなどは null
  facility?: string | null;
  source?: string | null; // 'tennisbear' ならテニスベアの予定
  label?: string | null; // 予約者の呼び名
  person?: string | null; // 'A' | 'B' | 'C'
}

// 除外一覧(Worker の KV の形)。allowSlots = 「せってい」の追加枠
export interface Exclusions {
  dates?: string[] | null;
  slots?: SlotRef[] | null;
  allowSlots?: SlotRef[] | null;
}

// 除外一覧を照合しやすい形にしたもの(中身は日付と枠キー)
export interface NormalizedExclusions {
  dates: Set<string>;
  slots: Set<string>;
  allowSlots: Set<string>;
  allowPersons: Map<string, Person>; // 追加枠の枠キー → 予約する名義(名義を選んだ枠だけ。2026-12-15)
}

// Worker の GET /auto/state の応答
export interface AutoState extends Exclusions {
  alive?: boolean | null; // Pi の最後の照会が最近か
  active?: boolean | null; // 自動予約が on か
  notifyEnabled?: boolean | null; // false = LINE の「つうちおふ」
  mode?: string | null; // 'on' | 'paused' | 'dry-run' | 'off'
}

// Worker の GET /auto/plans の応答。plans は取得の配線が無いとき null
export interface PlansResponse {
  plans?: Plan[] | null;
  failed?: unknown[] | null;
}

// Worker の POST /auto/tennisbear の応答
export interface TennisbearPlansResponse {
  configured?: boolean | null;
  events?: Plan[] | null;
}

// Worker の POST /auto/cancel の応答。status は 'success' | 'not_found' | 'mismatch' | 'failed' | 'unknown' | 'penalty' | 'auth_error'
export interface CancelResponse {
  status: string;
  reservation?: unknown;
}

// Worker の POST /auto/cancel-line の応答
export interface CancelLineResponse {
  status: string;
  reply?: Record<string, unknown> | null; // { text, flex? }
}

// 1 枠の振り分け結果(lib/auto-rules.ts の classifySlot)
export type SlotKind = 'auto' | 'penalty' | 'deadline' | 'excluded_date' | 'excluded_slot' | 'unknown_park';
export interface Classification {
  kind: SlotKind;
  reason: string;
  allowed?: boolean; // true = 追加枠(1 日の上限・場所の判定を掛けない)
  person?: Person; // 追加枠で名義を選んだ枠だけ: 予約する名義(2026-12-15)
}

// 予定との重なり・隣接(lib/auto-rules.ts の findPlaceConflict)
export type PlaceRelation = 'overlap' | 'before' | 'after';
export interface PlaceConflict<P extends Plan = Plan> {
  plan: P;
  relation: PlaceRelation;
  reason: string;
}

// 都サイトの取得で投げる Error。siteNotice = 「お知らせ」ページ(障害・メンテ)、transient = 一時的な失敗
export type SiteError = Error & { siteNotice?: boolean; transient?: boolean };

// LINE への送信で投げる Error
export type LineError = Error & { status?: number; quotaExceeded?: boolean };

// 取れなかった 公園×週(一覧 JSON の取り方では week は null)
export interface ScrapeFailure {
  park: Park;
  week: number | null;
  error: SiteError;
}

// 空き枠の配列。一部だけ取れなかったときは failures が付く
export type SlotList = Slot[] & { failures?: ScrapeFailure[] };

// セッションを持ち続ける取り手(createPersistentScraper / createListScraper の戻り値)
export type Scraper = (() => Promise<SlotList>) & { stats(): { sessions: number; created: number } };

// Cookie を持ち回る HTTP セッション(form があれば POST)。戻り値は応答の本文
export type SessionRequest = (pathname: string, form?: Record<string, string>, opts?: { skipInterval?: boolean }) => Promise<string>;

// LINE のメッセージ・Flex の部品の型は、LINE 公式の SDK(@line/bot-sdk)の型定義を使う(型だけ借りる。実行時には読み込まない)
