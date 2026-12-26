// ============================================================
// booking/(Pi の予約支援サーバー・自動予約)全体で使う型。型だけのファイルなので、実行時には何も残らない
// (各ファイルは import type で読む。Node が型を消してそのまま動かす)。lib/ と共通の型は lib/types.ts にある
// ============================================================
import type { Browser, BrowserContext, Page } from 'playwright';
import type { ScriptStash } from './confirm-scripts.ts';
import type { messagingApi } from '@line/bot-sdk';
import type { CancelResponse, Person, Plan, PlansResponse, Slot, SlotList, SlotRef, TennisbearPlansResponse } from '../../lib/types.ts';

// ---- 共通の小物 ----

export type Log = (message: string) => void;

// タイマーの差し替え口(テストが偽物を渡す)
export type TimerHandle = ReturnType<typeof setTimeout>;
export interface Timers {
  setTimeout: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout: (handle: TimerHandle) => void;
}

// LINE に送るメッセージ(LINE 公式の型を借りる)
export type LineMessage = messagingApi.Message;
export type FlexMessage = messagingApi.FlexMessage;

// 予約サイトの利用者情報(server が環境変数から作る)
export interface Credentials {
  userId: string;
  password: string;
}
// 環境変数から読んだままの利用者情報(未設定かもしれない)
export interface MaybeCredentials {
  userId?: string | undefined;
  password?: string | undefined;
}
// 呼び名つき(カードとログに出す)
export interface LabeledCredentials extends Credentials {
  label: string;
}

// ---- 予約一覧(src/reservation-list.ts) ----

// 予約の確認・取消画面(prwha1000)の 1 行
export interface Reservation {
  id: string; // 予約番号
  date: string | null; // "YYYY-MM-DD"。読めなければ null
  start: string | null; // "HH:MM"
  end: string | null;
  facility: string; // 公園名(サイト表記)
  fee: string;
  status: string; // 支払状況
}

// ---- 予約の実行(src/reserve.ts・src/site-inpage.ts) ----

// 予約する枠(reserve() の第 1 引数)
export interface ReserveSlot {
  park: string; // 公園コード(4 桁)
  date: string; // "YYYY-MM-DD"
  startHour: number; // 開始時刻(時)
  people?: number;
  vacant?: number | string | null; // 空き照会で分かっている面数(あれば週データの再確認を飛ばす)
}

// 検索結果の hidden 一式(先取りしたもの。1 公園分)
export interface SearchEntry {
  park: string;
  instCd: string;
  facility: string;
  fields: Record<string, string>;
  date: string; // 検索した日(JST "YYYY-MM-DD")
  at?: number; // 取れた時刻(src/search-cache.ts が付ける)
}

// 先に起こしたブラウザが取っておいたもの(src/site-inpage.ts の prefetchInPage の戻り値)
export interface Prefetched {
  ok?: boolean;
  loginFields: Record<string, string> | null;
  loginRecaptcha: boolean;
  search: SearchEntry | null;
  searches: Record<string, SearchEntry> | null;
  message?: string;
}

// ブラウザ内の手続き(inPageFlow)に渡す枠
export interface InPageSlot {
  park: string;
  date: string;
  startHour: number;
  vacant?: number | null;
  tzoneNo?: string | null;
}
export interface InPageArgs {
  slot: InPageSlot;
  credentials: Credentials;
  withList?: boolean;
  prefetched?: Prefetched | null;
}
// 通信ごとの所要(ms)。キーは loginPage・login・search・week・select・list
export type StepTimes = Record<string, number>;
export interface InPageSuccess {
  ok: true;
  applyFields: Record<string, string>;
  facility: string;
  vacant: number;
  skippedWeek: boolean;
  skippedLoginPage: boolean;
  skippedSearch: boolean;
  listHtml: string | null;
  steps: StepTimes;
}
export interface InPageFailure {
  ok: false;
  status: 'auth_error' | 'taken' | 'error';
  message: string;
  steps: StepTimes;
}
export type InPageResult = InPageSuccess | InPageFailure;

// 予約の実行の結果コード(src/reserve.ts の冒頭に意味がある)。conflict・skipped は自動予約(src/auto-runner.ts)が足す
export type ReserveStatus = 'success' | 'dry_run' | 'abandoned' | 'taken' | 'duplicate' | 'rejected' | 'auth_error' | 'error' | 'capped' | 'conflict' | 'skipped';

// 診断(結果に diag として付く。記録 auto-events.jsonl に残る)。項目の意味は src/auto-events.ts の冒頭
export interface ReserveDiag {
  warmAgeSec?: number | null;
  topAtMs?: number;
  steps?: StepTimes;
  sessionSearchedPark?: boolean;
  failedAtMs?: number;
  topSkipped?: boolean;
  skipped?: string[];
  selectedAtMs?: number;
  confirmAtMs?: number;
  filledAtMs?: number;
  recaptchaReadyAtMs?: number;
  confirmJs?: { started: number; used: number; failed: number; readyMs: number | null }; // 確認画面の JS の同時取り寄せ(2026-12-01)
  applySent?: boolean;
  applyAtMs?: number;
  respondedAtMs?: number;
  listAfterMs?: number;
  logoutMs?: number;
  totalMs?: number;
  // ここから下は server・auto-runner が足す
  path?: 'fast' | 'fast2' | 'ui';
  warm?: boolean;
  elapsedMs?: number | undefined;
  firstError?: string | undefined;
  firstMs?: number | undefined;
  secondError?: string | undefined;
  secondMs?: number | undefined;
  skippedRetry?: 'gone';
  retryNow?: number;
  firstDiag?: ReserveDiag | undefined;
  listSkipped?: boolean;
}

// 予約の実行の結果
export interface ReserveResult {
  status: ReserveStatus;
  message?: string | undefined;
  elapsedMs?: number | undefined;
  diag?: ReserveDiag;
  reservationsBefore?: Reservation[]; // 予約の前に見た一覧(options.reservationList)
  reservationsAfter?: Reservation[]; // 成立の後に見た一覧(options.listAfter)
  reservationNo?: string;
  fee?: string;
  facility?: string;
  dateText?: string | null;
  timeText?: string;
  verifiedByList?: boolean;
  recaptcha?: 'v2_challenge' | 'v3_ok';
  notified?: boolean; // 自動予約が見送りのとき、空き通知カードを送ったか
}

// 予約一覧を見た直後に呼ぶ関数(中止するなら { status, message } を返す)
export type BeforeApply = (info: { reservations: Reservation[] }) => Promise<{ status?: ReserveStatus; message?: string } | null> | { status?: ReserveStatus; message?: string } | null;

// 人間に画面を渡すときに渡す情報(onConfirm / onChallenge)
export interface HandoffInfo {
  page: Page;
  facility: string;
  dateLabel: string;
  slot: ReserveSlot;
  people: string;
  challenge?: boolean;
}

// 読み込みを止めるものの切り替え(src/reserve.ts の route)
export type Phase = 'top' | 'confirm' | 'ui';

// 起動したブラウザの束(launchBrowserForReserve の戻り値。src/browser-warmer.ts が topLoadedAt・prefetched を足す)
export interface BrowserBundle {
  browser: Browser | null;
  context: BrowserContext;
  page: Page;
  blocked?: { assets: number; pageFiles: number }; // 止めた数(assets: 画像等、pageFiles: JS・CSS)
  scripts?: ScriptStash; // 確認画面の JS の同時取り寄せ(src/confirm-scripts.ts)
  setPhase: (phase: Phase) => void;
  close: () => Promise<void>;
  topLoadedAt?: number | null;
  prefetched?: Prefetched | null;
}

// ブラウザの起動オプション
export interface LaunchOptions {
  headless?: boolean;
  channel?: string | undefined;
  userDataDir?: string | null;
  launchArgs?: string[];
  viewport?: { width: number; height: number } | null;
}

// reserve() のオプション(意味は src/reserve.ts の冒頭)
export interface ReserveOptions extends LaunchOptions {
  dryRun?: boolean;
  log?: Log;
  debugDir?: string | null;
  onChallenge?: ((info: HandoffInfo) => Promise<void>) | null;
  onConfirm?: ((info: HandoffInfo) => Promise<void>) | null;
  fastInPage?: boolean;
  humanize?: boolean;
  reservationList?: boolean;
  listAfter?: boolean;
  searches?: Record<string, SearchEntry | null | undefined> | null;
  warm?: BrowserBundle | null;
  beforeApply?: BeforeApply | null;
  stepTimeoutMs?: number | null; // 画面の移動などを待つ上限(無ければ環境変数 STEP_TIMEOUT_MS)
}

// ---- 予約の行列(src/booking-queue.ts) ----

export type JobKind = 'manual' | 'auto';
export type JobOutcome<R> = { ok: true; result: R } | { ok: false; error: unknown };

// ---- 自動予約(src/auto-runner.ts・src/auto-state.ts) ----

// 自動予約の候補(lib/auto-rules.ts の planAutoBooking が作る形 + 記録用の時刻)
export type Candidate = Slot & {
  key: string; // 枠キー
  park: string; // 公園コード
  startHour: number | null;
  person: Person;
  seenAt?: number; // 見つけた照会の開始
  pollMs?: number | null; // その照会の所要
  queuedAt?: number; // 行列へ入れた時刻
  crossFrom?: Person; // 名義を替えた乗り換えの、元の名義
};

// 除外枠・追加枠(Worker の除外一覧の 1 件。at・reason は Worker が付ける)
export type ExclusionSlot = SlotRef & { end?: string | null; reason?: unknown; at?: unknown };
// Pi が持つ除外一覧の写し(at = 受け取った時刻)
export interface ExclusionsCopy {
  dates: string[];
  slots: ExclusionSlot[];
  allowSlots: ExclusionSlot[];
  at: number;
}

// 状態ファイル(auto-state.json)の中身
export interface AttemptInfo {
  status: string;
  at: number;
  errors?: number;
}
export interface SeenInfo {
  key?: string;
  at: number;
  facility?: string;
  date?: string;
  time?: string;
  baseline?: boolean;
}
// 自分(この Pi)が自動予約した枠
export interface OwnEntry {
  key: string;
  date: string;
  person?: string | null;
  id?: string | null;
  start?: string | null;
  end?: string | null;
  park?: string | null;
  facility?: string | null;
  at?: number | null;
}
export interface AutoStateData {
  known: string[];
  attempted: Record<string, AttemptInfo>;
  own: OwnEntry[];
  seen: Record<string, SeenInfo>;
  updatedAt: number | null;
  [extra: string]: unknown; // 知らない項目はそのまま持ち回る(保存のときも残す)
}
export interface AutoStateStore {
  needsBaseline: () => boolean;
  knownKeys: () => Set<string>;
  setKnown: (keys: string[]) => void;
  setSeen: (entries: (SeenInfo & { key: string })[]) => void;
  seenInfo: (key: string) => SeenInfo | null;
  attemptStatus: (key: string) => string | null;
  attemptInfo: (key: string) => AttemptInfo | null;
  markAttempt: (key: string, status: string) => void;
  addOwn: (entry: OwnEntry) => void;
  removeOwn: (key: string) => void;
  own: () => OwnEntry[];
  prune: (todayIso?: string) => void;
  // 手元の予約一覧(auto-runner の siteList)。ファイルにも残し、再起動の後も使えるようにする(2026-11-30)
  siteList: () => SiteList | null;
  setSiteList: (list: SiteList | null) => void;
  save: () => void;
  snapshot: () => unknown;
}

// 手元に持つ都の予約(1 件)。addedAt は成立などでその場で足した分
export interface ListedReservation {
  date: string;
  start: string;
  end: string;
  park: string | null;
  facility: string;
  addedAt?: number;
}
export interface SiteList {
  at: number; // 取りに行った時刻
  byPerson: Record<string, ListedReservation[]>;
}

// その日の予約(手元の一覧の行・サイトの一覧の行・名義を替えて取った分をまとめて扱う形)
export interface DayReservation extends Plan {
  id?: string | undefined;
  addedAt?: number;
}

// テニスベアの予定(使い回す分)
export interface TennisbearCache {
  configured: boolean;
  events: Plan[];
  at: number;
}

// 記録(auto-events.jsonl)の書き手
export interface EventLog {
  file?: string;
  append: (event: Record<string, unknown>) => void;
}

// 自動予約が Worker に頼むこと(server が lib/auto-client.ts の関数をつなぐ)
export interface WorkerApi {
  heartbeat: (payload: unknown) => Promise<unknown>; // 応答(除外一覧・スイッチ)は src/guard.ts で確かめる
  addExcludedSlots: (slots: ExclusionSlot[]) => Promise<unknown>;
  dropAllowedSlots?: (slots: { date: string; person?: string }[]) => Promise<unknown>;
  tennisbear?: (person: Person) => Promise<TennisbearPlansResponse | null | undefined>;
  plans?: () => Promise<PlansResponse | null | undefined>;
  cancel?: (target: { person: string; date: string; start: string; park: string; id?: string }) => Promise<CancelResponse | null | undefined>;
  calendarSync?: (person: Person) => void;
  guestBooked?: (booking: { person: string; id: string; date: string; start: string; park: string }) => unknown; // B・C で取れたことを知らせる(待たない。2026-12-26)
}

// 候補 1 件の予約の実行(server が reserve() につなぐ)
export type BookFn = (candidate: Candidate, opts: { credentials: LabeledCredentials; beforeApply: BeforeApply; stillVacant: () => boolean; skipList: boolean; stepTimeoutMs: number | null }) => Promise<ReserveResult>;

// 予約の行列のうち、自動予約が使う分
export interface QueueApi {
  submit: (job: { id: string; kind: JobKind; meta?: unknown; run: () => Promise<unknown> }, opts?: { requeue?: boolean }) => { status: 'started' | 'queued' | 'duplicate' };
  waiting: () => unknown[];
  isBusy: () => boolean;
}

// 1 周期の要約(tick の戻り値。テスト用)
export interface TickSummary {
  skipped?: string;
  consecutiveFailures?: number;
  baseline?: boolean;
  known?: number;
  newSlots?: number;
  planned?: number;
  reason?: string;
  error?: string;
}

export type ScrapeFn = () => Promise<SlotList>;

// ---- LINE の予約ボタン(src/token.ts・server) ----

// 予約ボタンのトークンの中身(server が src/guard.ts の isBookingPayload で確かめてから使う)
export interface BookingPayload {
  park: string;
  date: string;
  startHour: number | string;
  people?: unknown;
  person?: unknown;
  vacant?: unknown;
  exp?: unknown;
  auto?: unknown;
}
