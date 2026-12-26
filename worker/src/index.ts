// ============================================================
// フェーズ1.5 予約確認ボット + フェーズ1.6 予約キャンセル + フェーズ4 ペナルティ予告アラート(Cloudflare Workers)
//
//   LINEグループで「よやく」と送る → LINEがこのWorkerの POST /webhook を呼ぶ
//   → 署名を検証 → 対象グループの「よやく」だけ拾う
//   → A・B それぞれの利用者番号で予約サイトにログインして予約一覧を取得(並行)
//   → 同時にテニスベアの「今後の予定」も取り(フェーズ5。TB_EMAIL_*/TB_PASS_* がある人だけ)、人ごとのカードで日付順に混ぜる
//   → §11.2 の形に整形して reply で返信(都の予約の行だけ「キャンセル」ボタン。§12)
//
//   一覧カードの「キャンセル」(postback) → 署名・期限を検証 → 確認カードを reply(サイトへは行かない)
//   確認カードの「はい」(postback)       → 署名・期限を検証 → その人でログイン → 一覧から予約番号で行を探し
//                                         日付・時刻・公園を照合 → 取消 POST(1回だけ)→ 結果を reply
//   空き通知の「<呼び名>で予約」(postback, data='book|<署名トークン>') → 自宅 PC の /book を叩いて予約フローを開始
//                                         → 「受け付けました」を reply(ブラウザは開かない。結果は PC が LINE にカードで push)
//   Cron(1 時間ごと)                    → 自宅 PC の生存確認 + 自動予約が働いているか + LINE の通数。異常のときだけ LINE に 1 回知らせ、復帰も知らせる(src/monitor.ts)
//   Cron(毎月 1 日 9:00 JST)             → 手動メンテ(ブラウザのイメージ再ビルド)のお知らせを LINE に
//   Cron(毎日 9:00 と 23:35 JST)         → 今日 23:59 までにキャンセルしないとペナルティ対象になる予約を
//                                         キャンセルボタン付きのカードで知らせる(フェーズ4。src/penalty-alert.ts)
//   フェーズ7(src/card.ts): 「うけつけ」→ 受付で見せる利用者カードの画像を人数分だけ返す(文章は添えない)。
//                          画像は KV に入れたスクショを GET /card/<A|B>.png?s=<署名> で返す。予約サイトには行かない
//   フェーズ8(src/contacts.ts): 「きゃんせる」→ 監視対象の都営コート 4 公園の公園名と電話番号のカード(行をタップで電話)。
//                          番号は src/courts.ts の台帳から。予約サイト・KV には行かない
//   フェーズ9(src/help.ts): 「へるぷ」→ この bot が反応する合言葉の一覧カード(行をタップでその合言葉を送る)。
//                          合言葉は各モジュールの定数から出す。予約サイト・KV には行かない
//   フェーズ10(src/event-notify.ts): Cron(月・木 20:00 JST)→ テニスベアの新着イベント(近くの 6 コート・土日祝・初中級)を
//                          日付ごとのカードで push。A・B の予定(都の予約 + テニスベアの参加予定)と重なる・隣接するものは除く。
//                          「いべんと」→ 同じ条件の全イベントを同じカードで reply
//   フェーズ11(src/calendar-sync.ts): 毎時 0 分の Cron で、A・B の予定(都の予約 + テニスベアの確定参加)を各自の Google カレンダーへ同期
//                          (追加・更新・削除。目印の無い予定には触らない)。Pi からの POST /auto/calendar-sync(予約成立の直後)と、
//                          キャンセル完了直後の 1 件削除(removeCalendarEvent)も。認証はサービスアカウント(src/gcal.ts)。
//                          テニススクール(GODAI)の受講予定は Pi が取って POST /auto/godai-lessons で届ける(Worker からは入れないため。2026-12-11)
//   フェーズ3(src/auto.ts): 「せってい」→ 設定メニューのカード(自動予約・空き通知の ON/OFF、除外日・除外枠、追加枠)。その「解除」「＋ 追加」(除外日・対象枠)と、対象枠の時間帯・コートの切り替え・「決定」(postback 'x|…')。
//                          /auto/state /auto/heartbeat /auto/exclusions(Pi・Actions からの署名付き API)。
//                          キャンセル成功時にその枠を除外枠として KV に記録する(LINE の返信より先に)
//
// 必要な Secrets(`wrangler secret put`。値はコードや設定ファイルに書かない):
//   LINE_CHANNEL_SECRET        Webhook署名の検証用
//   LINE_CHANNEL_ACCESS_TOKEN  reply送信用
//   LINE_GROUP_ID              受け付けるグループのID(C〜)
//   SITE_USER_A / SITE_PASS_A / LABEL_A   Aの利用者番号・パスワード・表示名
//   SITE_USER_B / LABEL_B                  B の利用者番号(利用者カード用)・表示名。SITE_PASS_B は登録しない
//                                          (登録すると毎時の同期などで B でもログインする。B・C で予約サイトに繋ぐのは予約と取消のときだけ。2026-12-26)
//   LABEL_C                                C の呼び名(無ければ「C」。B・C のパスワードは Pi の .env だけに置き、取消のときだけ Pi から受け取る)
//   TB_EMAIL_A / TB_PASS_A                 A のテニスベアのメールアドレス・パスワード(フェーズ5。未登録なら黙って飛ばす)
//   TB_EMAIL_B / TB_PASS_B                 B の同上
//   BOOKING_SIGNING_SECRET     「予約」ボタン(フェーズ2)・「キャンセル」ボタン(フェーズ1.6)・利用者カードの画像URL(フェーズ7)の署名鍵。KV BOOKING_KV も必要(wrangler.toml)
//   GCAL_CLIENT_EMAIL / GCAL_PRIVATE_KEY   Google サービスアカウントのメールと秘密鍵(フェーズ11。未登録なら同期しない)
//   GCAL_CALENDAR_ID_A / GCAL_CALENDAR_ID_B 書き先のカレンダー ID(= 各自の Gmail アドレス。B が未登録なら A だけ)
// 設定(wrangler.toml [vars]):
//   CANCEL_ENABLED             "1" のときキャンセルボタンを出し、postback を受け付ける
//   CALENDAR_SYNC              "off" のときフェーズ11 の同期を止める(既定 on)
//
// 方針:
//   - LINE には即座に 200 を返す(署名不一致だけ 401)。取得と返信は ctx.waitUntil() で応答後に続ける。
//     LINE は Webhook の応答を長く待ってくれず、応答前に処理していると接続を切られて
//     Worker ごと打ち切られる(実測: 予約サイトの取得に約20秒かかりキャンセルされた)ため
//   - waitUntil で応答後に処理できるのは Cloudflare の仕様で最長30秒。予約サイトは1通信 1〜4.5秒と
//     遅いので、取得は 25秒で打ち切り、再試行は開始10秒以内の失敗のみ、ログアウトは返信後に回す
//   - 取消の POST は絶対に再試行しない(成否不明のまま2回送らない)
//   - テニスベアは都と並行で取り、12 秒で打ち切る。失敗しても都の予約は普通に返し、カード末尾に 1 行だけ知らせる(§15.2)
//   - テニスベアの行にキャンセル用の署名を付けてはならない。署名(attachCancelData)は都の一覧だけに済ませてから合流する
//   - ログに利用者番号・パスワード・トークン・Cookie・グループID・表示名・予約番号は出さない
//   - このファイル(エントリポイント)から export してよいのは default と「関数」だけ。
//     文字列やオブジェクトの定数を export すると workerd がそれを別 Worker の入口とみなし、
//     `npm run dev` が "not of type 'function or ExportedHandler'" で起動しなくなる
//     (deploy は通ってしまうので気づきにくい)。定数は src/messages.ts などに置く
// ============================================================
import { verifySignature, pickCommandEvents, pickTextCommandEvents, pickPostbackEvents, replyText, replyMessages } from './line.ts';
import { fetchReservations, cancelReservation, AuthError } from './site.ts';
import { fetchTennisbearEvents, TennisbearAuthError } from './tennisbear.ts';
import { formatReply, MSG_FETCH_FAILED, MSG_NO_RESERVATIONS, jstTodayIso } from './format.ts';
import { buildReservationFlex, buildCancelConfirmFlex, buildCancelResultFlex, cancelFailedText, isPast, jstNowHHMM } from './flex.ts';
import { signCancelToken, verifyCancelToken, penaltyApplies } from './cancel-token.ts';
import { attachWeather } from './weather.ts';
import { handleBooking, startBooking, BOOK_POSTBACK_PREFIX, MSG_BOOK, bookSlotText, relayCancelToPi, relayReservationsToPi, relayRestToPi } from './booking.ts';
import { WATCH_PREFIX, TRANSFER_COMMAND_TEXT, MSG_TRANSFER_FAILED, buildTransferListReply, handleTransferPostback } from './godai-transfer.ts';
import { REST_PREFIX, REST_COMMAND_TEXT, MSG_REST_FAILED, buildRestListReply, handleRestPostback } from './godai-rest.ts';
import { runMonitor } from './monitor.ts';
import { handleAuto, parkCodeOf, addExcludedSlots, buildAutoSettingsReply, handleAutoPostback, handleAutoSwitchCommand, handleNotifySwitchCommand, AUTO_COMMAND_TEXT, AUTO_ON_TEXT, AUTO_OFF_TEXT, NOTIFY_ON_TEXT, NOTIFY_OFF_TEXT, AUTO_POSTBACK_PREFIX } from './auto.ts';
import { runPenaltyAlert, PENALTY_ALERT_CRONS, DEADLINE_CRON, endOfJstDaySec, DEFAULT_PENALTY_DAYS } from './penalty-alert.ts';
import { CARD_COMMAND_TEXT, buildCardReply, handleCardImage, MSG_CARD_FAILED } from './card.ts';
import { CONTACT_COMMAND_TEXT, buildContactReply, MSG_CONTACT_FAILED } from './contacts.ts';
import { HELP_COMMAND_TEXT, buildHelpReply, MSG_HELP_FAILED } from './help.ts';
import { EVENT_COMMAND_TEXT, EVENT_NOTIFY_CRON, buildEventReply, runEventNotify, MSG_EVENT_FAILED } from './event-notify.ts';
import { runCalendarSync, removeCalendarEvent, siteKey, KEEP_BEFORE_START_MS, jstMs } from './calendar-sync.ts';
import { activeGuests, calendarOwnerOf, hasNumber, loadGuestBookings, markGuestCancelled } from './guest-bookings.ts';
import { errorMessage, errorStatus, prop, str, toError } from './guard.ts';
import type { CancelTokenPayload } from './cancel-token.ts';
import type { CancelResult, CancelTarget, DeferLogout, Logout } from './site.ts';
import type { AllowPerson, Env, FlexMessage, Message, Person, PersonResult, Reply, SiteResult, TbFetchResult } from './types.ts';
import { MSG_CANCEL_EXPIRED, MSG_CANCEL_NOT_FOUND, MSG_CANCEL_MISMATCH, MSG_CANCEL_DECLINED, MSG_CANCEL_DISABLED, MSG_CANCEL_PENDING, MSG_CANCEL_RELAY_LOST, MSG_CANCEL_NEEDS_PI, MSG_AUTO_UNAVAILABLE, MSG_RESERVATIONS_PENDING, MSG_RESERVATIONS_RELAY_LOST } from './messages.ts';

// 予約サイトからの取得全体の上限(waitUntil の30秒枠に返信の時間を残す)
const FETCH_BUDGET_MS = 25000;
// これより後に失敗した場合は再試行せず諦める(再試行しても30秒枠に収まらないため)
const RETRY_UNTIL_MS = 10000;
// フェーズ4 の Cron(9:00 / 23:35)は LINE の返信期限に縛られないので、待ち時間と再試行の期限を長めに取る。
// 2026-09-25 23:35 に予約サイトの応答が遅く、25 秒で A・B とも打ち切られて「確認できませんでした」を送った反省
// (Cloudflare の Cron は数分動けるため、90 秒待っても問題ない)
const CRON_FETCH_BUDGET_MS = 90000;
const CRON_RETRY_UNTIL_MS = 60000;
// Cron の 1 通信の上限(通常は site.ts の 15 秒)。2026-09-26 23:35 に 1 通信が 15 秒を 3 回連続で超えて B が失敗し
// 「確認できませんでした」を push した(A は 4 通信で 39 秒かかったが成功)。全体は上の 90 秒で打ち切られる
const CRON_REQUEST_TIMEOUT_MS = 40000;
// テニスベアの取得全体の上限(都より短く。遅れても都の予約は返す)
const TB_BUDGET_MS = 12000;
// GET /auto/plans(Actions が空き通知を送る直前に A・B の予定を取る。2026-09-27)の都の予約の待ち。LINE の返信期限に縛られないが、
// Actions 側(lib/auto-client.ts の PLANS_TIMEOUT_MS = 60 秒)が待ちきれる範囲に収める(1 通信 30 秒・全体 50 秒・再試行は 20 秒まで)
const PLANS_FETCH_BUDGET_MS = 50000;
const PLANS_RETRY_UNTIL_MS = 20000;
const PLANS_REQUEST_TIMEOUT_MS = 30000;
// フェーズ10 「いべんと」の返信で都の予約を待つ上限(検索・料金の取得と並行。30 秒枠に返信の時間を残す)
const EVENT_REPLY_SITE_BUDGET_MS = 20000;
// キャンセルボタン(kind='c')と「はい」(kind='y')の有効期限
const CANCEL_BUTTON_TTL_SEC = 60 * 60;
const CANCEL_CONFIRM_TTL_SEC = 10 * 60;
// 「いいえ」の postback data(署名不要)
const POSTBACK_NO = 'n';

// 予約サイトの利用者(Secrets が揃っている人)
interface SitePerson {
  slot: Person;
  label: string;
  userId: string;
  password: string;
}
// 取消を実行する人。B・C は Pi から取消のたびに届く利用者情報を使う
type CancelPerson = Omit<SitePerson, 'slot'> & { slot: AllowPerson };
// テニスベアの利用者(Secrets が揃っている人)
interface TbPerson {
  slot: Person;
  email: string;
  password: string;
}

// A・B の予約をまとめて取るときの指定
interface FetchAllOptions {
  budgetMs?: number | undefined; // 全体の上限
  retryUntilMs?: number | undefined; // これを過ぎたら再試行しない
  deferLogout?: DeferLogout | undefined;
  requestTimeoutMs?: number | undefined; // 1 通信の上限
  slots?: Person[] | undefined; // この人だけ取る(省略なら全員)
}

// 取消の対象(トークンから組む)
interface CancelReservationRef {
  id: string;
  date: string;
  start: string;
  end: string;
  facility: string;
}

// postback への返信。calendarRemove = 返信のあとに Google カレンダーから消す 1 件
type PostbackReply = Reply & { status?: string; calendarRemove?: { slot: Person; key: string } };

// 取消の実行関数(テストで差し替える)
type CancelFn = typeof cancelReservation;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // 生存確認
    if (request.method === 'GET' && url.pathname === '/') {
      return new Response('ok', { status: 200 });
    }

    if (request.method === 'POST' && url.pathname === '/webhook') {
      return handleWebhook(request, env, ctx);
    }

    // フェーズ7 利用者カードのバーコード画像(LINE の Flex から参照される。署名付き)。src/card.ts
    const card = await handleCardImage(request, env);
    if (card) return card;

    // フェーズ3 自動予約の API(/auto/*。Pi と Actions から署名付きで)。src/auto.ts
    // /auto/plans(Actions が空き通知を絞るのに使う A・B の予定。2026-09-27)の取得関数はここで渡す(auto.ts → index.ts の循環 import を避ける)
    const auto = await handleAuto(request, env, ctx, {
      // /auto/cancel(Pi の「乗り換え」。上位の公園を予約できた後に、優先順の低い予約を 1 件取り消す。2026-11-22)
      cancelSite: ({ person, date, start, park, id }) => cancelForAuto(env, { person, date, start, park, id }),
      // /auto/cancel-line(LINE の取消「はい」を Pi 経由で。30 秒枠の外で最後まで見届ける。2026-11-24)
      cancelLine: (data, credentials) => cancelForLine(env, data, { credentials }),
      // /auto/reservations-line(「よやく」を Pi 経由で。30 秒枠の外で一覧を最後まで取る。2026-12-08)
      reservationsLine: () => reservationsForLine(env),
      fetchResults: () => fetchAllReservations(env, { budgetMs: PLANS_FETCH_BUDGET_MS, retryUntilMs: PLANS_RETRY_UNTIL_MS, requestTimeoutMs: PLANS_REQUEST_TIMEOUT_MS }),
      fetchTb: () => fetchAllTennisbear(env),
      // フェーズ11 /auto/calendar-sync(Pi が予約成立の直後に呼ぶ)。同期する人の分だけ都・テニスベアに取りに行く(slots)
      runSync: (opts) =>
        runCalendarSync(env, {
          ...opts,
          fetchResults: (slots) => fetchAllReservations(env, { budgetMs: PLANS_FETCH_BUDGET_MS, retryUntilMs: PLANS_RETRY_UNTIL_MS, requestTimeoutMs: PLANS_REQUEST_TIMEOUT_MS, slots }),
          fetchTb: (slots) => fetchAllTennisbear(env, { budgetMs: 30000, slots }),
        }),
    });
    if (auto) return auto;

    // フェーズ2 予約支援の玄関(/book の転送、自宅 PC の URL 登録、/warmup)。src/booking.ts
    const booking = await handleBooking(request, env, ctx);
    if (booking) return booking;

    return new Response('not found', { status: 404 });
  },

  // Cron Trigger(wrangler.toml [triggers])。自宅 PC の生存監視
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (!env.BOOKING_KV || !env.LINE_CHANNEL_ACCESS_TOKEN || !env.LINE_GROUP_ID) {
      console.error('[monitor] BOOKING_KV / LINE_CHANNEL_ACCESS_TOKEN / LINE_GROUP_ID が未設定です');
      return;
    }
    // フェーズ10: テニスベアの新着イベント(月・木 20:00)。A・B の予定と重なる・隣接するものは除いて push
    if (event.cron === EVENT_NOTIFY_CRON) {
      ctx.waitUntil(
        runEventNotify(env, {
          fetchResults: () => fetchAllReservations(env, { budgetMs: CRON_FETCH_BUDGET_MS, retryUntilMs: CRON_RETRY_UNTIL_MS, requestTimeoutMs: CRON_REQUEST_TIMEOUT_MS }),
          fetchTb: () => fetchAllTennisbear(env, { budgetMs: 30000 }),
        }).catch((e: unknown) => console.error(`[events] 失敗: ${errorMessage(e)}`))
      );
      return;
    }
    // フェーズ4: 今日 23:59 までにキャンセルしないとペナルティ対象になる予約を知らせる(朝 9:00 と 23:35)
    if (PENALTY_ALERT_CRONS.includes(event.cron)) {
      ctx.waitUntil(
        runPenaltyAlert(env, {
          kind: event.cron === DEADLINE_CRON ? 'deadline' : 'morning',
          fetchResults: () => fetchAllReservations(env, { budgetMs: CRON_FETCH_BUDGET_MS, retryUntilMs: CRON_RETRY_UNTIL_MS, requestTimeoutMs: CRON_REQUEST_TIMEOUT_MS }),
          attach: (results, opts) => attachCancelData(env, results, opts),
        }).catch((e: unknown) => console.error(`[alert] 送信に失敗: ${errorMessage(e)}`))
      );
      return;
    }
    ctx.waitUntil(runMonitor(env).catch((e: unknown) => console.error(`[monitor] 失敗: ${errorMessage(e)}`)));
    // フェーズ11: 毎時 0 分に A・B の予定を各自の Google カレンダーへ同期(都の予約 + テニスベアの確定参加。src/calendar-sync.ts)
    ctx.waitUntil(
      runCalendarSync(env, {
        reason: 'cron',
        fetchResults: (slots) => fetchAllReservations(env, { budgetMs: CRON_FETCH_BUDGET_MS, retryUntilMs: CRON_RETRY_UNTIL_MS, requestTimeoutMs: CRON_REQUEST_TIMEOUT_MS, slots }),
        fetchTb: (slots) => fetchAllTennisbear(env, { budgetMs: 30000, slots }),
      }).catch((e: unknown) => console.error(`[gcal] 失敗: ${errorMessage(e)}`))
    );
  },
} satisfies ExportedHandler<Env>;

const cancelEnabled = (env: Env): boolean => env.CANCEL_ENABLED === '1' && !!env.BOOKING_SIGNING_SECRET;

async function handleWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (!env.LINE_CHANNEL_SECRET || !env.LINE_CHANNEL_ACCESS_TOKEN || !env.LINE_GROUP_ID) {
    console.error('Secrets(LINE_CHANNEL_SECRET / LINE_CHANNEL_ACCESS_TOKEN / LINE_GROUP_ID)が未設定です');
    return new Response('server misconfigured', { status: 500 });
  }

  // 署名検証は「生の本文」で行う必要があるため、JSONに解釈する前に文字列で読む
  const rawBody = await request.text();
  const ok = await verifySignature(env.LINE_CHANNEL_SECRET, rawBody, request.headers.get('x-line-signature'));
  if (!ok) {
    console.warn('署名不一致のリクエストを拒否しました');
    return new Response('invalid signature', { status: 401 });
  }

  const targets = pickCommandEvents(rawBody, env.LINE_GROUP_ID);
  const autoCommands = pickTextCommandEvents(rawBody, env.LINE_GROUP_ID, [AUTO_COMMAND_TEXT, AUTO_ON_TEXT, AUTO_OFF_TEXT, NOTIFY_ON_TEXT, NOTIFY_OFF_TEXT]);
  const cardCommands = pickTextCommandEvents(rawBody, env.LINE_GROUP_ID, [CARD_COMMAND_TEXT]);
  const contactCommands = pickTextCommandEvents(rawBody, env.LINE_GROUP_ID, [CONTACT_COMMAND_TEXT]);
  const helpCommands = pickTextCommandEvents(rawBody, env.LINE_GROUP_ID, [HELP_COMMAND_TEXT]);
  const eventCommands = pickTextCommandEvents(rawBody, env.LINE_GROUP_ID, [EVENT_COMMAND_TEXT]);
  const restCommands = pickTextCommandEvents(rawBody, env.LINE_GROUP_ID, [REST_COMMAND_TEXT]);
  const transferCommands = pickTextCommandEvents(rawBody, env.LINE_GROUP_ID, [TRANSFER_COMMAND_TEXT]);
  const postbacks = pickPostbackEvents(rawBody, env.LINE_GROUP_ID);
  console.log(`webhook受信: 対象イベント ${targets.length}件, せってい ${autoCommands.length}件, うけつけ ${cardCommands.length}件, きゃんせる ${contactCommands.length}件, へるぷ ${helpCommands.length}件, いべんと ${eventCommands.length}件, postback ${postbacks.length}件`);

  // 取得と返信は応答後に続ける(即座に200を返さないとLINE側に切られる)
  for (const ev of targets) {
    ctx.waitUntil(replyReservations(env, ev.replyToken));
  }
  for (const ev of autoCommands) {
    ctx.waitUntil(replyAutoSettings(env, ev.replyToken, ev.message.text.trim()));
  }
  // フェーズ7: バーコード画像の URL に自分自身の origin が必要なので、Webhook を受けた URL から取る
  for (const ev of cardCommands) {
    ctx.waitUntil(replyUserCard(env, ev.replyToken, new URL(request.url).origin));
  }
  // フェーズ8: 台帳の電話番号を返すだけ(サイト・KV に行かない)
  for (const ev of contactCommands) {
    ctx.waitUntil(replyContacts(env, ev.replyToken));
  }
  // フェーズ9: 合言葉の一覧を返すだけ(サイト・KV に行かない)
  for (const ev of helpCommands) {
    ctx.waitUntil(replyHelp(env, ev.replyToken));
  }
  // フェーズ10: テニスベアを検索し、A・B の予定と突き合わせてから返す(都の予約の取得と並行)
  for (const ev of eventCommands) {
    ctx.waitUntil(replyEvents(env, ev.replyToken));
  }
  // GODAI のお休み(2026-12-11): KV に控えた受講予定をカードで返すだけ(GODAI には行かない)
  for (const ev of restCommands) {
    ctx.waitUntil(replyRestList(env, ev.replyToken));
  }
  // GODAI の「空いたら振替」(2026-12-11): 見張り中の枠のカードを返すだけ(GODAI には行かない)
  for (const ev of transferCommands) {
    ctx.waitUntil(replyRestList(env, ev.replyToken, { build: buildTransferListReply, failText: MSG_TRANSFER_FAILED, tag: 'transfer' }));
  }
  for (const ev of postbacks) {
    ctx.waitUntil(handlePostback(env, ev.replyToken, ev.postback.data, ev.postback.params));
  }

  return new Response('ok', { status: 200 });
}

// Flex(1 件)またはメッセージの配列を reply し、形式不備(400)ならテキスト版で再送する。
// それ以外(401等)は再送しても無駄なので投げる
async function replyFlexOrText(env: Env, replyToken: string, message: Message | Message[], fallbackText: string): Promise<void> {
  try {
    await replyMessages(env.LINE_CHANNEL_ACCESS_TOKEN, replyToken, Array.isArray(message) ? message : [message]);
  } catch (e) {
    if (errorStatus(e) !== 400) throw e;
    console.error(`返信が400のためテキストで再送: ${errorMessage(e)}`);
    await replyText(env.LINE_CHANNEL_ACCESS_TOKEN, replyToken, fallbackText);
  }
}

// 予約一覧を取得して reply する(waitUntil 内で実行。例外は全て握ってログに出す)
async function replyReservations(env: Env, replyToken: string, { viaPi = relayReservationsToPi }: { viaPi?: typeof relayReservationsToPi | null | undefined } = {}): Promise<void> {
  const started = Date.now();
  const logouts: Logout[] = [];
  let reply: Reply | null = null;
  let budgetMs = FETCH_BUDGET_MS;
  // 自宅の Pi が動いていれば Pi に任せる(2026-12-08。取消と同じ仕組み)。ここは waitUntil の 30 秒で打ち切られ、
  // 都サイトが遅い夜(1 通信 4〜7 秒)は一覧を取りきれず「繋がりませんでした」になっていた。Pi は /auto/reservations-line
  // (30 秒の上限が無い)で最後まで取り、20 秒で取れなければ一覧を LINE に push する
  if (viaPi && env.RESERVATIONS_VIA_PI !== '0' && env.BOOKING_KV) {
    const relayed = await viaPi(env, crypto.randomUUID());
    console.log(`[reservations] Pi に依頼: ${relayed.status} (${Date.now() - started}ms)`);
    if (relayed.status === 'done' && relayed.reply?.text) reply = relayed.reply;
    else if (relayed.status === 'pending') reply = { text: MSG_RESERVATIONS_PENDING };
    else if (relayed.status === 'lost') reply = { text: MSG_RESERVATIONS_RELAY_LOST };
    // offline(Pi が止まっている・繋がらない)は、ここで取る(残り時間で)
    else budgetMs = Math.max(1000, FETCH_BUDGET_MS - (Date.now() - started));
  }
  try {
    reply ??= await buildReservationReply(env, { budgetMs, deferLogout: (fn) => logouts.push(fn) });
  } catch (e) {
    console.error(`予約一覧の作成に失敗: ${errorMessage(e)}`);
    reply = { text: MSG_FETCH_FAILED };
  }
  try {
    if (reply.flex) await replyFlexOrText(env, replyToken, reply.flex, reply.text);
    else await replyText(env.LINE_CHANNEL_ACCESS_TOKEN, replyToken, reply.text);
    console.log(`返信しました (${Date.now() - started}ms)`);
  } catch (e) {
    console.error(`返信に失敗 (${Date.now() - started}ms): ${errorMessage(e)}`);
  }
  // 返信を優先し、予約サイトからのログアウトは最後に行う(30秒枠を超えたら打ち切られても構わない)
  await Promise.allSettled(logouts.map((fn) => fn()));
}

// フェーズ7: 利用者カードを reply する。予約サイトには行かないので速い(waitUntil 内。例外は全て握ってログに出す)
async function replyUserCard(env: Env, replyToken: string, origin: string): Promise<void> {
  const started = Date.now();
  let reply: Reply;
  try {
    reply = await buildCardReply(env, origin);
  } catch (e) {
    console.error(`利用者カードの作成に失敗: ${errorMessage(e)}`);
    reply = { text: MSG_CARD_FAILED };
  }
  try {
    if (reply.messages) await replyFlexOrText(env, replyToken, reply.messages, reply.text);
    else await replyText(env.LINE_CHANNEL_ACCESS_TOKEN, replyToken, reply.text);
    console.log(`利用者カードを返信しました (${Date.now() - started}ms)`);
  } catch (e) {
    console.error(`利用者カードの返信に失敗 (${Date.now() - started}ms): ${errorMessage(e)}`);
  }
}

// フェーズ8: コートの連絡先を reply する(waitUntil 内。例外は全て握ってログに出す)
async function replyContacts(env: Env, replyToken: string): Promise<void> {
  const started = Date.now();
  let reply: Reply;
  try {
    reply = buildContactReply();
  } catch (e) {
    console.error(`連絡先カードの作成に失敗: ${errorMessage(e)}`);
    reply = { text: MSG_CONTACT_FAILED };
  }
  try {
    if (reply.flex) await replyFlexOrText(env, replyToken, reply.flex, reply.text);
    else await replyText(env.LINE_CHANNEL_ACCESS_TOKEN, replyToken, reply.text);
    console.log(`連絡先を返信しました (${Date.now() - started}ms)`);
  } catch (e) {
    console.error(`連絡先の返信に失敗 (${Date.now() - started}ms): ${errorMessage(e)}`);
  }
}

// フェーズ10: 条件に合うイベントの一覧を reply する(waitUntil 内。例外は全て握ってログに出す)。
// 都の予約の取得は返信の時間を残して 20 秒で打ち切る(取れなくてもカードは返し、1 行添える)
async function replyEvents(env: Env, replyToken: string): Promise<void> {
  const started = Date.now();
  const logouts: Logout[] = [];
  let reply: Reply;
  try {
    reply = await buildEventReply(env, {
      fetchResults: () => fetchAllReservations(env, { budgetMs: EVENT_REPLY_SITE_BUDGET_MS, deferLogout: (fn) => logouts.push(fn) }),
      fetchTb: () => fetchAllTennisbear(env),
    });
  } catch (e) {
    console.error(`[events] 一覧の作成に失敗: ${errorMessage(e)}`);
    reply = { text: MSG_EVENT_FAILED };
  }
  try {
    if (reply.messages) await replyFlexOrText(env, replyToken, reply.messages, reply.text);
    else await replyText(env.LINE_CHANNEL_ACCESS_TOKEN, replyToken, reply.text);
    console.log(`[events] 返信しました (${Date.now() - started}ms)`);
  } catch (e) {
    console.error(`[events] 返信に失敗 (${Date.now() - started}ms): ${errorMessage(e)}`);
  }
  await Promise.allSettled(logouts.map((fn) => fn()));
}

// GODAI のお休み: これからの受講予定のカードを reply する(waitUntil 内。例外は全て握ってログに出す)
// 「ふりかえ」の見張りのカードも同じ形なので、作る関数を差し替えて使う
async function replyRestList(
  env: Env,
  replyToken: string,
  { build = buildRestListReply, failText = MSG_REST_FAILED, tag = 'rest' }: { build?: (env: Env) => Promise<Reply>; failText?: string; tag?: string } = {}
): Promise<void> {
  const started = Date.now();
  let reply: Reply;
  try {
    reply = await build(env);
  } catch (e) {
    console.error(`[${tag}] 一覧の作成に失敗: ${errorMessage(e)}`);
    reply = { text: failText };
  }
  try {
    if (reply.flex) await replyFlexOrText(env, replyToken, reply.flex, reply.text);
    else await replyText(env.LINE_CHANNEL_ACCESS_TOKEN, replyToken, reply.text);
    console.log(`[${tag}] 一覧を返信しました (${Date.now() - started}ms)`);
  } catch (e) {
    console.error(`[${tag}] 一覧の返信に失敗 (${Date.now() - started}ms): ${errorMessage(e)}`);
  }
}

// フェーズ9: 使い方(合言葉の一覧)を reply する(waitUntil 内。例外は全て握ってログに出す)
async function replyHelp(env: Env, replyToken: string): Promise<void> {
  const started = Date.now();
  let reply: Reply;
  try {
    reply = buildHelpReply();
  } catch (e) {
    console.error(`使い方カードの作成に失敗: ${errorMessage(e)}`);
    reply = { text: MSG_HELP_FAILED };
  }
  try {
    if (reply.flex) await replyFlexOrText(env, replyToken, reply.flex, reply.text);
    else await replyText(env.LINE_CHANNEL_ACCESS_TOKEN, replyToken, reply.text);
    console.log(`使い方を返信しました (${Date.now() - started}ms)`);
  } catch (e) {
    console.error(`使い方の返信に失敗 (${Date.now() - started}ms): ${errorMessage(e)}`);
  }
}

// Secrets から取得対象の一覧を組む(未登録の人は飛ばす)
export function configuredPeople(env: Env): SitePerson[] {
  const people: { slot: Person; label: string; userId: string | undefined; password: string | undefined }[] = [
    { slot: 'A', label: env.LABEL_A || 'A', userId: env.SITE_USER_A, password: env.SITE_PASS_A },
    { slot: 'B', label: env.LABEL_B || 'B', userId: env.SITE_USER_B, password: env.SITE_PASS_B },
  ];
  return people.filter((p): p is SitePerson => !!p.userId && !!p.password);
}

// 呼び名(予約サイトの利用者情報が無くても出せる)
const labelOf = (env: Env, slot: AllowPerson): string => (slot === 'A' ? env.LABEL_A : slot === 'B' ? env.LABEL_B : env.LABEL_C) || slot;

// 「よやく」に B・C で取った予約を足す(2026-12-26)。予約サイトには行かず、Pi から届いた控え(guest-bookings.ts)から出す。
// 予約サイトから取れた人(results)と同じ予約番号のものは重ねない
export async function addGuestResults(env: Env, results: PersonResult[], now: number = Date.now()): Promise<void> {
  const guests = activeGuests(await loadGuestBookings(env, now));
  for (const slot of ['B', 'C'] as const) {
    const listed = results.find((r) => r.slot === slot);
    const rows = guests
      .filter((g) => g.person === slot && !listed?.reservations?.some((r) => r.id === g.id))
      .map((g) => ({ id: g.id, date: g.date, start: g.start, end: g.end, facility: g.facility, penaltyDay: DEFAULT_PENALTY_DAYS }));
    if (!rows.length) continue;
    if (listed?.reservations) listed.reservations.push(...rows);
    else results.push({ slot, label: labelOf(env, slot), reservations: rows });
  }
}

// テニスベアの取得対象(フェーズ5)。TB_EMAIL_*/TB_PASS_* が揃っている人だけ。都の利用者番号が無い人は「よやく」のカードが無いので対象外
export function configuredTennisbear(env: Env): TbPerson[] {
  const people: { slot: Person; email: string | undefined; password: string | undefined }[] = [
    { slot: 'A', email: env.TB_EMAIL_A, password: env.TB_PASS_A },
    { slot: 'B', email: env.TB_EMAIL_B, password: env.TB_PASS_B },
  ];
  return people.filter((p): p is TbPerson => !!p.email && !!p.password);
}

// 一覧の各予約に「キャンセル」ボタン用の署名付き data を付ける(終了済みの予約には付けない)
export async function attachCancelData<T extends PersonResult>(
  env: Env,
  results: T[],
  { today = jstTodayIso(), nowHHMM = jstNowHHMM(), now = Date.now(), exp: expOverride }: { today?: string | undefined; nowHHMM?: string | undefined; now?: number | undefined; exp?: number | undefined } = {}
): Promise<T[]> {
  if (!cancelEnabled(env)) return results;
  // 既定は 60 分。フェーズ4 のアラートは「今日 23:59 まで」を渡す(0 時を過ぎるとペナルティ対象になるため)
  const exp = expOverride ?? Math.floor(now / 1000) + CANCEL_BUTTON_TTL_SEC;
  for (const p of results) {
    if (p.error || !p.slot) continue;
    for (const r of p.reservations) {
      if (!r.id || !r.date || !r.start || !r.end || isPast(r, today, nowHHMM)) continue;
      try {
        r.cancelData = await signCancelToken(env.BOOKING_SIGNING_SECRET, {
          kind: 'c',
          person: p.slot,
          id: r.id,
          date: r.date,
          start: r.start,
          end: r.end,
          facility: r.facility,
          penaltyDay: r.penaltyDay ?? '',
          exp,
        });
      } catch (e) {
        console.warn(`キャンセルボタンの署名に失敗(ボタン無しで続行): ${errorMessage(e)}`);
      }
    }
  }
  return results;
}

// A・B の予約一覧を並行取得する。全体で budgetMs(既定 FETCH_BUDGET_MS)を超えたら打ち切り、
// 開始から retryUntilMs(既定 RETRY_UNTIL_MS)を過ぎたら再試行しない。Cron からは両方とも長めに渡す。
// 戻り値: [{ slot, label, reservations } | { slot, label, error }](利用者が未設定なら空配列)
//   slots: ['A'] のように渡すとその人だけ取る(フェーズ11 の直後の同期用。省略なら全員)
export async function fetchAllReservations(env: Env, { budgetMs = FETCH_BUDGET_MS, retryUntilMs = RETRY_UNTIL_MS, deferLogout, requestTimeoutMs, slots }: FetchAllOptions = {}): Promise<SiteResult[]> {
  const started = Date.now();
  const people = configuredPeople(env).filter((p) => !Array.isArray(slots) || slots.includes(p.slot));
  if (people.length === 0) {
    if (!Array.isArray(slots)) console.error('SITE_USER_A / SITE_PASS_A が未設定です');
    return [];
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  try {
    const settled = await Promise.allSettled(
      people.map((p) =>
        fetchReservations(
          { userId: p.userId, password: p.password },
          {
            signal: controller.signal,
            log: (msg) => console.log(`[${p.slot}] ${msg}`),
            retryUntil: started + retryUntilMs,
            deferLogout,
            requestTimeoutMs,
          }
        )
      )
    );
    // people と settled は同じ並び・同じ長さ(r が無いことはない。if (!r) は型のため)
    return people.flatMap((p, i): SiteResult[] => {
      const r = settled[i];
      if (!r) return [];
      if (r.status === 'fulfilled') return [{ slot: p.slot, label: p.label, reservations: r.value }];
      const reason: unknown = r.reason;
      const kind = reason instanceof AuthError ? '認証エラー' : controller.signal.aborted ? 'タイムアウト' : 'エラー';
      console.error(`[${p.slot}] 取得失敗(${kind}): ${errorMessage(reason)}`);
      return [{ slot: p.slot, label: p.label, error: toError(reason) }];
    });
  } finally {
    clearTimeout(timer);
  }
}

// テニスベアの今後の予定を A・B ぶん並行取得する(フェーズ5)。全体で budgetMs を超えたら打ち切る。
// 戻り値: [{ slot, events } | { slot, error }](未登録の人は含めない)。例外は投げず、失敗はその人の error に入れる
export async function fetchAllTennisbear(
  env: Env,
  { budgetMs = TB_BUDGET_MS, fetchEvents = fetchTennisbearEvents, slots }: { budgetMs?: number | undefined; fetchEvents?: typeof fetchTennisbearEvents | undefined; slots?: Person[] | undefined } = {}
): Promise<TbFetchResult[]> {
  const people = configuredTennisbear(env).filter((p) => !Array.isArray(slots) || slots.includes(p.slot));
  if (people.length === 0) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  try {
    const settled = await Promise.allSettled(
      people.map((p) => fetchEvents({ email: p.email, password: p.password }, { signal: controller.signal, log: (msg) => console.log(`[tb:${p.slot}] ${msg}`) }))
    );
    // people と settled は同じ並び・同じ長さ(r が無いことはない。if (!r) は型のため)
    return people.flatMap((p, i): TbFetchResult[] => {
      const r = settled[i];
      if (!r) return [];
      if (r.status === 'fulfilled') return [{ slot: p.slot, events: r.value }];
      const reason: unknown = r.reason;
      const kind = reason instanceof TennisbearAuthError ? '認証エラー' : controller.signal.aborted ? 'タイムアウト' : 'エラー';
      console.error(`[tb:${p.slot}] 取得失敗(${kind}): ${errorMessage(reason)}`);
      return [{ slot: p.slot, error: toError(reason) }];
    });
  } finally {
    clearTimeout(timer);
  }
}

// 都の一覧(results)に、同じ人のテニスベアの結果を p.tennisbear として添える(§15.2)。
//   { events } なら予定あり(0 件もありうる)、{ error } なら取得失敗、登録が無い人には何も付けない。
//   都の reservations 配列には混ぜない(キャンセルの署名・フェーズ4 の対象にしないため。混ぜるのは表示側 format.ts / flex.ts)
export function mergeTennisbear<T extends SiteResult>(results: T[], tb: TbFetchResult[]): T[] {
  for (const p of results) {
    const t = tb.find((x) => x.slot === p.slot);
    if (!t) continue;
    p.tennisbear = t.error ? { error: t.error } : { events: t.events };
  }
  return results;
}

// 「よやく」への返信内容を組む。都の予約とテニスベアの予定を並行で取り、人ごとに合流する。
// 戻り値: { text }(全員失敗・全員0件はテキストのみ)または { flex, text }(Flex + 400時のテキスト版)
//   フェーズ6: 最後に天気を添える(weather.ts)。取れなくても天気なしで一覧は必ず返す
//   fetchSite / fetchTb / fetchWeather はテストで差し替える
export async function buildReservationReply(
  env: Env,
  {
    budgetMs = FETCH_BUDGET_MS,
    deferLogout,
    fetchSite = fetchAllReservations,
    fetchTb = fetchAllTennisbear,
    addWeather = attachWeather,
    retryUntilMs,
    requestTimeoutMs,
  }: { budgetMs?: number | undefined; deferLogout?: DeferLogout | undefined; fetchSite?: typeof fetchAllReservations | undefined; fetchTb?: typeof fetchAllTennisbear | undefined; addWeather?: typeof attachWeather | undefined; retryUntilMs?: number | undefined; requestTimeoutMs?: number | undefined } = {}
): Promise<Reply> {
  const [site, tb] = await Promise.all([
    fetchSite(env, { budgetMs, deferLogout, ...(retryUntilMs !== undefined ? { retryUntilMs } : {}), ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}) }),
    fetchTb(env).catch((e: unknown): TbFetchResult[] => {
      console.error(`[tb] 取得に失敗: ${errorMessage(e)}`);
      return [];
    }),
  ]);
  mergeTennisbear(site, tb);
  const results: PersonResult[] = [...site];
  try {
    await addGuestResults(env, results);
  } catch (e) {
    console.error(`[reservations] B・C の予約の控えを読めませんでした: ${errorMessage(e)}`);
  }
  if (results.length === 0) return { text: MSG_FETCH_FAILED };
  // 署名は都の予約(reservations)にだけ付く。テニスベアの予定は p.tennisbear に分けてあるので、キャンセルボタンは付かない
  await attachCancelData(env, results);
  // 天気は「あれば嬉しい」情報。attachWeather は中で失敗を握りつぶすが、念のためここでも守る
  try {
    await addWeather(results, { today: jstTodayIso(), log: (m) => console.log(`[weather] ${m}`) });
  } catch (e) {
    console.error(`[weather] ${errorMessage(e)}`);
  }
  const text = formatReply(results);
  if (text === MSG_FETCH_FAILED || text === MSG_NO_RESERVATIONS) return { text };
  return { flex: buildReservationFlex(results), text };
}

// ---- フェーズ3 「せってい」(bot の設定メニュー) ----
// command: 「せってい」(表示のみ)/「じどうおん」「じどうおふ」(自動予約の ON/OFF)/「つうちおん」「つうちおふ」(空き通知カードの ON/OFF)。
//   ON/OFF の 4 つはカードの「ON にする」「OFF にする」ボタン(message アクション)からも送られる
async function replyAutoSettings(env: Env, replyToken: string, command: string = AUTO_COMMAND_TEXT): Promise<void> {
  const started = Date.now();
  try {
    if (!env.BOOKING_SIGNING_SECRET || !env.BOOKING_KV) {
      await replyText(env.LINE_CHANNEL_ACCESS_TOKEN, replyToken, MSG_AUTO_UNAVAILABLE);
      return;
    }
    const reply =
      command === AUTO_ON_TEXT ? await handleAutoSwitchCommand(env, true)
      : command === AUTO_OFF_TEXT ? await handleAutoSwitchCommand(env, false)
      : command === NOTIFY_ON_TEXT ? await handleNotifySwitchCommand(env, true)
      : command === NOTIFY_OFF_TEXT ? await handleNotifySwitchCommand(env, false)
      : await buildAutoSettingsReply(env);
    // 設定の返信は必ずカード(flex)つき。型の上では無いこともあるので、無ければ文字だけで返す
    if (reply.flex) await replyFlexOrText(env, replyToken, reply.flex, reply.text);
    else await replyText(env.LINE_CHANNEL_ACCESS_TOKEN, replyToken, reply.text);
    console.log(`[auto] 設定カードを返信しました (${Date.now() - started}ms)`);
  } catch (e) {
    console.error(`[auto] 設定カードの返信に失敗 (${Date.now() - started}ms): ${errorMessage(e)}`);
  }
}

// ---- フェーズ1.6 キャンセル ----

// 自動予約の「乗り換え」の取消(/auto/cancel)。確認カードは無い(Pi が上位の公園を予約できた直後に頼む)。
// 予約番号があればそれで、無ければ 日付・開始時刻・公園コード で一覧の行を探す。除外枠への登録は auto.ts 側
const AUTO_CANCEL_BUDGET_MS = 45000;
export async function cancelForAuto(
  env: Env,
  { person, date, start, park, id }: { person: string; date: string; start: string; park: string; id?: string | null | undefined },
  { cancel = cancelReservation }: { cancel?: CancelFn | undefined } = {}
): Promise<CancelResult> {
  const p = configuredPeople(env).find((x) => x.slot === person);
  if (!p) throw new AuthError(`${person} の利用者情報が未設定です`);
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AUTO_CANCEL_BUDGET_MS);
  try {
    return await cancel(
      { userId: p.userId, password: p.password },
      { id, date, start, matchFacility: (facility: string) => parkCodeOf(facility) === park } satisfies CancelTarget,
      { signal: controller.signal, log: (msg) => console.log(`[cancel:auto:${p.slot}] ${msg}`), retryUntil: started + 20000 }
    );
  } finally {
    clearTimeout(timer);
  }
}

const slotText = (t: CancelTokenPayload): string => `${t.person} ${t.date} ${t.start} ${t.facility}`;

// postback を処理して reply する(waitUntil 内。例外は全て握ってログに出す)
async function handlePostback(env: Env, replyToken: string, data: string, params: unknown): Promise<void> {
  const started = Date.now();
  const logouts: (() => Promise<unknown>)[] = [];
  try {
    const reply = await buildPostbackReply(env, data, {
      deferLogout: (fn) => logouts.push(fn),
      params,
      // 「せってい」の追加枠で日を選んだとき、予約済みの時間帯を選べなくするために A・B の都の予約一覧を見る(2026-11-03。返信の時間を残して 20 秒で打ち切る)
      fetchResults: () => fetchAllReservations(env, { budgetMs: EVENT_REPLY_SITE_BUDGET_MS, deferLogout: (fn) => logouts.push(fn) }),
    });
    if (!reply) return; // 無視するべき postback(署名不正など)
    if (reply.flex) await replyFlexOrText(env, replyToken, reply.flex, reply.text);
    else await replyText(env.LINE_CHANNEL_ACCESS_TOKEN, replyToken, reply.text);
    console.log(`[cancel] 返信しました (${Date.now() - started}ms)`);
    // フェーズ11: 取消できた予約は Google カレンダーからも消す(返信のあと。失敗しても次の毎時の同期で消える)
    const remove = reply.calendarRemove;
    if (remove) logouts.push(() => removeCalendarEvent(env, remove.slot, remove.key));
  } catch (e) {
    console.error(`[cancel] 処理に失敗 (${Date.now() - started}ms): ${errorMessage(e)}`);
  }
  await Promise.allSettled(logouts.map((fn) => fn()));
}

// postback data から返信内容を決める。戻り値: { text } | { flex, text } | null(無視)
//   params: LINE の postback.params(日付ピッカーで選んだ日 { date })。cancel: 取消の実行関数(テストで差し替える)
export async function buildPostbackReply(
  env: Env,
  data: string,
  {
    deferLogout,
    now = Date.now(),
    budgetMs = FETCH_BUDGET_MS,
    params = null,
    cancel = cancelReservation,
    fetchResults = null,
    cancelViaPi = relayCancelToPi,
    restViaPi = relayRestToPi,
  }: {
    deferLogout?: DeferLogout | undefined;
    now?: number | undefined;
    budgetMs?: number | undefined;
    params?: unknown;
    cancel?: CancelFn | undefined;
    fetchResults?: (() => Promise<SiteResult[]>) | null | undefined;
    cancelViaPi?: typeof relayCancelToPi | null | undefined;
    restViaPi?: typeof relayRestToPi | undefined;
  } = {}
): Promise<PostbackReply | null> {
  if (data === POSTBACK_NO) return { text: MSG_CANCEL_DECLINED };
  // GODAI のお休み(確認カード・「はい」・「いいえ」)。キャンセル機能の ON/OFF とは独立
  if (data.startsWith(REST_PREFIX)) return handleRestPostback(env, data, { now, relay: restViaPi });
  // GODAI の「空いたら振替」(日付を選んだ・見張りに追加・解除)
  if (data.startsWith(WATCH_PREFIX)) return handleTransferPostback(env, data, params, { now });
  // フェーズ3 「せってい」カードのボタン(除外日の追加・解除、除外枠の解除)
  if (data.startsWith(AUTO_POSTBACK_PREFIX)) {
    if (!env.BOOKING_SIGNING_SECRET || !env.BOOKING_KV) return { text: MSG_AUTO_UNAVAILABLE };
    return handleAutoPostback(env, data, params, { now, fetchResults });
  }
  // 空き通知の予約ボタン(フェーズ2)。キャンセル機能の ON/OFF とは独立
  if (data.startsWith(BOOK_POSTBACK_PREFIX)) {
    if (!env.BOOKING_SIGNING_SECRET || !env.BOOKING_KV) return { text: MSG_BOOK.offline('', '') };
    const { status, payload } = await startBooking(env, data.slice(BOOK_POSTBACK_PREFIX.length));
    // 呼び名(LABEL_A / LABEL_B)。無ければ A・B のまま
    const label = payload?.person === 'A' ? env.LABEL_A : payload?.person === 'B' ? env.LABEL_B : undefined;
    const who = payload ? str(label || payload.person || '') : '';
    console.log(`[book] ${status}${payload ? `: ${str(payload.date)} ${str(payload.startHour)}時 park=${str(payload.park)}` : ''}`);
    return { text: (MSG_BOOK[status] || MSG_BOOK.error)(who, payload ? bookSlotText(payload) : '') };
  }
  if (!cancelEnabled(env)) {
    console.warn('[cancel] 停止中のため postback を無視せず案内を返します');
    return { text: MSG_CANCEL_DISABLED };
  }
  const token = await verifyCancelToken(env.BOOKING_SIGNING_SECRET, data, now);
  if (!token) {
    console.warn('[cancel] 署名不正の postback を無視しました');
    return null;
  }
  if (token.expired) {
    console.log(`[cancel] 期限切れ (${token.kind}): ${slotText(token)}`);
    return { text: MSG_CANCEL_EXPIRED };
  }
  const person = configuredPeople(env).find((p) => p.slot === token.person);
  // B・C の利用者情報は Worker に置かない(Pi が取消のたびに渡す。2026-12-26)。A が無いのは設定もれ
  if (!person && token.person === 'A') {
    console.error(`[cancel] ${token.person} の利用者情報が未設定です`);
    return { text: MSG_CANCEL_DISABLED };
  }
  const reservation = { id: token.id, date: token.date, start: token.start, end: token.end, facility: token.facility };

  // 1段階目: 確認カード(サイトへはアクセスしない)
  if (token.kind === 'c') {
    const today = jstTodayIso(new Date(now));
    const penalty = penaltyApplies(token.date, token.penaltyDay, today);
    // 「はい」の期限は 10 分。ただし今はペナルティ対象でなく、日付が変われば対象になる予約(= 今日 23:59 が無料の期限)は
    // 今日中で切る。0 時をまたいで「はい」を押し、知らないうちにペナルティ 1 点を負う事故を防ぐ(フェーズ4)
    const tomorrow = jstTodayIso(new Date(now + 86400000));
    const becomesPenaltyTomorrow = !penalty && penaltyApplies(token.date, token.penaltyDay ?? DEFAULT_PENALTY_DAYS, tomorrow);
    const yesData = await signCancelToken(env.BOOKING_SIGNING_SECRET, {
      ...token,
      kind: 'y',
      penaltyDay: token.penaltyDay ?? '',
      exp: Math.min(Math.floor(now / 1000) + CANCEL_CONFIRM_TTL_SEC, becomesPenaltyTomorrow ? endOfJstDaySec(now) : Infinity),
    });
    console.log(`[cancel] 確認カード: ${slotText(token)}${penalty ? ' (ペナルティ対象)' : ''}`);
    return {
      flex: buildCancelConfirmFlex({ label: labelOf(env, token.person), reservation, penalty, penaltyDay: token.penaltyDay ?? 3, yesData, noData: POSTBACK_NO }),
      text: 'キャンセルの確認カードを表示できなかったッポ… 「よやく」からやり直してほしいクル',
    };
  }

  // 2段階目: 取消を実行。
  // 自宅の Pi が動いていれば Pi に任せる(2026-11-24)。ここ(LINE の webhook)は waitUntil の 30 秒で打ち切られるため、都サイトが混む夜は
  // 取消を送る前に時間切れになったり、送った直後に打ち切られて成否がわからなくなったりした。Pi は Worker の /auto/cancel-line
  // (普通のリクエストなので 30 秒の上限が無い)を呼んで最後まで見届け、20 秒で終わらなければ結果を LINE に push する
  if (cancelViaPi && (env.CANCEL_VIA_PI !== '0' || !person) && env.BOOKING_KV) {
    const relayStarted = Date.now();
    const relayed = await cancelViaPi(env, data);
    console.log(`[cancel] Pi に依頼: ${relayed.status}: ${slotText(token)} (${Date.now() - relayStarted}ms)`);
    if (relayed.status === 'done' && relayed.reply?.text) return relayed.reply;
    if (relayed.status === 'pending') return { text: MSG_CANCEL_PENDING };
    if (relayed.status === 'lost') return { text: MSG_CANCEL_RELAY_LOST };
    // offline(Pi が止まっている・繋がらない)は、ここで取り消す(残り時間で)
    budgetMs = Math.max(1000, budgetMs - (Date.now() - relayStarted));
  }
  if (!person) return { text: MSG_CANCEL_NEEDS_PI };
  const reply = await executeCancel(env, token, person, reservation, { budgetMs, retryUntilMs: RETRY_UNTIL_MS, deferLogout, now, cancel });
  return reply;
}

// 取消を 1 件実行して、返信の中身({ status, text, flex?, calendarRemove? })を返す。
// LINE の「はい」(上の buildPostbackReply。30 秒枠)と、Pi 経由の /auto/cancel-line(時間の上限なし)で共用
async function executeCancel(
  env: Env,
  token: CancelTokenPayload,
  person: CancelPerson,
  reservation: CancelReservationRef,
  { budgetMs, retryUntilMs, deferLogout, now = Date.now(), cancel = cancelReservation }: { budgetMs: number; retryUntilMs: number; deferLogout: DeferLogout | undefined; now?: number | undefined; cancel?: CancelFn | undefined }
): Promise<PostbackReply & { status: string }> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  let result: { status: CancelResult['status'] | 'not_sent' };
  try {
    result = await cancel(
      { userId: person.userId, password: person.password },
      // B・C の控えの公園名は台帳の名前なので、公園コードで照合する。予約番号が無ければ日時と公園で行を探す
      person.slot === 'A' ? reservation : { ...reservation, id: hasNumber(token.id) ? token.id : undefined, matchFacility: (f: string) => parkCodeOf(f) === parkCodeOf(token.facility) },
      { signal: controller.signal, log: (msg) => console.log(`[cancel:${person.slot}] ${msg}`), retryUntil: started + retryUntilMs, deferLogout }
    );
  } catch (e) {
    const kind = e instanceof AuthError ? '認証エラー' : controller.signal.aborted ? 'タイムアウト' : 'エラー';
    console.error(`[cancel] 取消に失敗(${kind}): ${errorMessage(e)}`);
    // 例外になるのはログイン〜一覧の段階だけ(取消 POST の失敗は unknown で返る)= 取消は送っていない
    result = { status: 'not_sent' };
  } finally {
    clearTimeout(timer);
  }
  console.log(`[cancel] 結果 ${result.status}: ${slotText(token)} (${Date.now() - started}ms)`);

  // B・C の控えに取り消した印を付ける。「見つからない」も、もう無い予約なので控えとカレンダーから外す
  // (開始の 3 時間前を過ぎていれば、窓口の受付で一覧から消えただけかもしれないので残す)
  const gone = result.status === 'success' || (result.status === 'not_found' && person.slot !== 'A' && now < jstMs(token.date, token.start) - KEEP_BEFORE_START_MS);
  if (gone && person.slot !== 'A') {
    try {
      await markGuestCancelled(env, { person: token.person, id: token.id }, now);
    } catch (e) {
      console.error(`[cancel] B・C の予約の控えを直せませんでした: ${errorMessage(e)}`);
    }
  }
  const calendarRemove = gone && token.id ? { calendarRemove: { slot: calendarOwnerOf(person.slot), key: siteKey(token.id) } } : {};
  if (result.status === 'not_found') return { status: result.status, text: MSG_CANCEL_NOT_FOUND, ...calendarRemove };
  if (result.status === 'mismatch') return { status: result.status, text: MSG_CANCEL_MISMATCH };
  const ok = result.status === 'success';
  // フェーズ3: 人が意図して手放した枠は、空きとして再出現しても自動予約しない(除外枠)。Pi の次の照会(1 分)より先に KV へ載せるため、返信の前に書く
  if (ok && env.BOOKING_KV) {
    try {
      await addExcludedSlots(env, [{ facility: token.facility, date: token.date, start: token.start, end: token.end, reason: 'cancel' }], now);
    } catch (e) {
      console.error(`[auto] 除外枠の登録に失敗(取消自体は成功): ${errorMessage(e)}`);
    }
  }
  return {
    status: result.status,
    flex: buildCancelResultFlex({ ok, status: result.status, label: person.label, reservation }),
    text: ok
      ? `キャンセルしたッポ: ${person.label} ${token.date} ${token.start}-${token.end} ${token.facility}`
      : cancelFailedText(result.status),
    // フェーズ11: 返信のあとにカレンダーから消す 1 件(handlePostback が使う)
    ...calendarRemove,
  };
}

// Pi 経由の取消(POST /auto/cancel-line { data: 「はい」の postback data })。時間の上限が無いので、混む夜でも最後まで見届ける。
// 戻り値 { status, reply: { text, flex? } | null }。reply が null のときは何も送らない(署名不正)。カレンダーの削除とログアウトは after で返す
const PI_CANCEL_BUDGET_MS = 100000;
const PI_CANCEL_RETRY_UNTIL_MS = 60000;
// Pi 経由の「よやく」(POST /auto/reservations-line)。時間の上限が無いので、Cron と同じく長めに待つ(1 通信 40 秒・全体 90 秒)。
// ログアウトは応答の後(after)
export async function reservationsForLine(env: Env, { build = buildReservationReply }: { build?: typeof buildReservationReply | undefined } = {}): Promise<{ status: string; reply: Reply; after: Logout[] }> {
  const started = Date.now();
  const after: Logout[] = [];
  let reply: Reply;
  try {
    reply = await build(env, { budgetMs: CRON_FETCH_BUDGET_MS, retryUntilMs: CRON_RETRY_UNTIL_MS, requestTimeoutMs: CRON_REQUEST_TIMEOUT_MS, deferLogout: (fn) => after.push(fn) });
  } catch (e) {
    console.error(`[reservations-line] 一覧の作成に失敗: ${errorMessage(e)}`);
    reply = { text: MSG_FETCH_FAILED };
  }
  console.log(`[reservations-line] ${reply.flex ? 'カード' : '文字'}で返します (${Date.now() - started}ms)`);
  return { status: 'done', reply: reply.flex ? { text: reply.text, flex: reply.flex } : { text: reply.text }, after };
}

// B・C の利用者情報。Pi が取消の依頼(署名付き)に添えて渡す。Worker には保存せず、ログにも出さない(2026-12-26)
function guestPersonOf(env: Env, slot: AllowPerson, credentials: unknown): CancelPerson | null {
  const userId = prop(credentials, 'userId');
  const password = prop(credentials, 'password');
  if (slot === 'A' || typeof userId !== 'string' || !userId || typeof password !== 'string' || !password) return null;
  return { slot, label: labelOf(env, slot), userId, password };
}

export async function cancelForLine(
  env: Env,
  data: unknown,
  { now = Date.now(), cancel = cancelReservation, credentials }: { now?: number | undefined; cancel?: CancelFn | undefined; credentials?: unknown } = {}
): Promise<{ status: string; reply: { text: string; flex?: FlexMessage } | null; after: (() => Promise<unknown>)[] }> {
  if (!cancelEnabled(env)) return { status: 'disabled', reply: { text: MSG_CANCEL_DISABLED }, after: [] };
  const token = await verifyCancelToken(env.BOOKING_SIGNING_SECRET, str(data || ''), now);
  if (!token || token.kind !== 'y') {
    console.warn('[cancel] /auto/cancel-line: 署名不正のため無視しました');
    return { status: 'invalid', reply: null, after: [] };
  }
  if (token.expired) return { status: 'expired', reply: { text: MSG_CANCEL_EXPIRED }, after: [] };
  const person = configuredPeople(env).find((p) => p.slot === token.person) ?? guestPersonOf(env, token.person, credentials);
  if (!person) return { status: 'disabled', reply: { text: MSG_CANCEL_DISABLED }, after: [] };
  const reservation = { id: token.id, date: token.date, start: token.start, end: token.end, facility: token.facility };
  const after: (() => Promise<unknown>)[] = [];
  const r = await executeCancel(env, token, person, reservation, {
    budgetMs: PI_CANCEL_BUDGET_MS,
    retryUntilMs: PI_CANCEL_RETRY_UNTIL_MS,
    deferLogout: (fn) => after.push(fn),
    now,
    cancel,
  });
  const remove = r.calendarRemove;
  if (remove) after.push(() => removeCalendarEvent(env, remove.slot, remove.key));
  return { status: r.status, reply: { text: r.text, ...(r.flex ? { flex: r.flex } : {}) }, after };
}
