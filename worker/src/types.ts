// ============================================================
// Worker 全体で使う型。型だけのファイルなので、実行時には何も残らない(各ファイルは import type で読む)。
// LINE のメッセージ・Flex の部品の型は LINE 公式の SDK(@line/bot-sdk)、
// Workers の型(KVNamespace・ExecutionContext など)は公式の @cloudflare/workers-types を使う。
// ============================================================
import type { messagingApi } from '@line/bot-sdk'; // 型だけ借りる(実行時には読み込まない)

// LINE に送るメッセージ 1 件
export type Message = messagingApi.Message;
// Flex Message(カード)とその部品
export type FlexMessage = messagingApi.FlexMessage;
export type FlexBubble = messagingApi.FlexBubble;
export type FlexCarousel = messagingApi.FlexCarousel;
export type FlexBox = messagingApi.FlexBox;
export type FlexText = messagingApi.FlexText;
export type FlexSpan = messagingApi.FlexSpan;
export type FlexButton = messagingApi.FlexButton;
export type FlexSeparator = messagingApi.FlexSeparator;
export type FlexComponent = messagingApi.FlexComponent;
export type Action = messagingApi.Action;
// 文字の部品に足せる見た目の指定(各カードの text() の 2 番目の引数)
export type TextExtra = Omit<FlexText, 'type' | 'text'>;

// 合言葉への返信の中身。flex(カード)か messages(複数のメッセージ)があればそれを送り、
// 送れなかったときは text(文字だけの版)で送り直す
export interface Reply {
  text: string;
  flex?: FlexMessage;
  messages?: Message[];
}

// Worker の設定(wrangler.toml の [vars]・KV と、wrangler secret put で登録する Secrets)。
// 登録されていないことがあるので、どれも「無いかもしれない」として扱う(一覧は .dev.vars.example)
export interface Env {
  BOOKING_KV?: KVNamespace;
  // LINE
  LINE_CHANNEL_SECRET?: string;
  LINE_CHANNEL_ACCESS_TOKEN?: string;
  LINE_GROUP_ID?: string;
  // 予約サイト(A・B)
  SITE_USER_A?: string;
  SITE_PASS_A?: string;
  LABEL_A?: string;
  SITE_USER_B?: string;
  SITE_PASS_B?: string;
  LABEL_B?: string;
  LABEL_C?: string; // C の呼び名(追加枠の名義の表示だけ。C の利用者情報は Pi の .env だけに置く。2026-12-15)
  // テニスベア
  TB_EMAIL_A?: string;
  TB_PASS_A?: string;
  TB_EMAIL_B?: string;
  TB_PASS_B?: string;
  // Google カレンダー
  GCAL_CLIENT_EMAIL?: string;
  GCAL_PRIVATE_KEY?: string;
  GCAL_CALENDAR_ID_A?: string;
  GCAL_CALENDAR_ID_B?: string;
  CALENDAR_SYNC?: string; // 'on' | 'dry' | 'off'
  // 署名鍵・スイッチ
  BOOKING_SIGNING_SECRET?: string;
  CANCEL_ENABLED?: string; // '1' でキャンセルを受け付ける
  CANCEL_VIA_PI?: string;
  // 「よやく」を Pi 経由で取るか(2026-12-08)。'0' で止めて従来どおり Worker が直接取る
  RESERVATIONS_VIA_PI?: string;
}

// 予約者(平日 = B、土日祝 = A)
export type Person = 'A' | 'B';
// 追加枠で選べる名義(2026-12-15)。C は予約と取消だけ(予定は B のカレンダーへ。利用者カード・テニスベアは A・B のまま。2026-12-26)
export type AllowPerson = Person | 'C';

// 進行状況のログの出力先
export type Log = (msg: string) => void;

// コートの台帳の 1 件(courts.ts)
export interface Court {
  parkCode: string; // 都のサイトの公園コード
  name: string; // 都のサイト表記の公園名
  tbCodes: string[]; // テニスベアの place.code
  lat: number;
  lng: number;
  phone: string;
}

// 天気(weather.ts が予定の行に付ける)。unknown = 予報の範囲外
export interface Weather {
  unknown?: boolean;
  emoji?: string;
  label?: string; // 「晴れ」などの言葉
  tempC?: number | null;
  pop?: number | null; // 降水確率(%)
}

// 都の予約 1 件(site.ts の parseReservations)。日付・時刻は画面から読めなければ null
export interface Reservation {
  id: string; // 予約番号
  date: string | null; // "YYYY-MM-DD"
  start: string | null; // "HH:MM"
  end: string | null; // "HH:MM"
  facility: string; // 公園名(サイト表記)
  purpose: string; // 種目
  status: string; // 支払状況
  index: number; // 一覧の何行目か(取消の送信に使う)
  penaltyDay: number | null; // 行ごとのペナルティ日数(サイトの penaltyday)
}

// テニスベアの予定 1 件(tennisbear.ts の normalizeEvent)
export interface TbEvent {
  source: 'tennisbear'; // 都の予約(source 無し)と見分ける印
  id: string;
  title: string;
  date: string; // "YYYY-MM-DD"(JST)
  start: string; // "HH:MM"
  end: string; // "HH:MM"。取れなければ ''
  facility: string; // コート名(place.name)
  placeCode: string; // テニスベアの施設 ID
  lat: number | null;
  lng: number | null;
  organizer: boolean;
  organizerName: string;
  tbStatus: string; // 参加状態の文言。無ければ ''
  tbStatusType: string;
}

// 「よやく」の 1 行に足される項目(同じ枠のテニスベアのイベント・天気)
export interface RowExtras {
  tbTitle?: string; // 同じ枠のテニスベアのイベント名(format.ts の mergeSameSlot)
  tbId?: string;
  tbStatus?: string;
  tbStatusType?: string;
  weather?: Weather | null;
  cancelData?: string; // 「キャンセル」ボタンの postback data(index.ts が付ける)
}

// 「よやく」の都の予約の行。テストや Pi からは一部の項目だけの行も来るので、id・日付・時刻・公園のほかは省ける
export interface SiteRow extends RowExtras {
  source?: undefined;
  id?: string;
  date: string | null;
  start: string | null;
  end?: string | null;
  facility: string;
  purpose?: string;
  status?: string;
  index?: number;
  penaltyDay?: number | null;
  title?: undefined;
  placeCode?: undefined;
}

// 「よやく」のテニスベアの行
export interface TbRow extends TbEvent {
  weather?: Weather | null;
  tbTitle?: undefined;
}

// 「よやく」の 1 行(都の予約か、テニスベアの予定)
export type Row = SiteRow | TbRow;

// 1 人ぶんのテニスベアの結果(取れたら events、失敗なら error)
export interface TennisbearResult {
  events?: TbRow[];
  error?: unknown;
}

// 「よやく」の 1 人ぶん(取れたら reservations、失敗なら error)
interface PersonBase {
  label: string; // 呼び名
  slot?: AllowPerson; // A か B(index.ts の fetchAllReservations が付ける)。B・C の控えから足した分は B か C
  tennisbear?: TennisbearResult | null;
}
export interface PersonOk extends PersonBase {
  reservations: SiteRow[];
  error?: undefined;
}
export interface PersonFailed extends PersonBase {
  error: Error;
  reservations?: undefined;
}
export type PersonResult = PersonOk | PersonFailed;

// ---- LINE の webhook(line.ts が中身を確かめて、この形のものだけを通す) ----

// グループで送られたテキスト(合言葉)
export interface TextCommandEvent {
  type: 'message';
  replyToken: string;
  message: { type: 'text'; text: string };
  source: { type: 'group'; groupId: string };
}

// グループで押されたボタン(postback)。params は日付選択などのときだけ付く(中身は使う側で確かめる)
export interface PostbackEvent {
  type: 'postback';
  replyToken: string;
  postback: { data: string; params?: unknown };
  source: { type: 'group'; groupId: string };
}

// LINE への送信で投げる Error(status = HTTP ステータス)
export type LineError = Error & { status?: number };

// push の送り先の関数(line.ts の pushText・pushMessages と、それを包んだもの)
export type PushFn<P> = (accessToken: string | undefined, to: string | undefined, payload: P) => Promise<void>;

// ---- index.ts が A・B ぶんまとめて取った結果(各機能に渡す形) ----

// 都の予約の取得結果 1 人ぶん(slot = A か B)
export type SiteResult = PersonResult & { slot: Person };

// テニスベアの取得結果 1 人ぶん(取れたら events、失敗なら error)
export type TbFetchResult = { slot: Person; events: TbEvent[]; error?: undefined } | { slot: Person; error: Error; events?: undefined };
