// ============================================================
// 高速経路(ブラウザ内版): サイトのトップページを開いたブラウザの「中」で、fetch を使って
// ログイン → 空き検索 → 週データ → 枠の選択 まで進める。UI 操作(クリック・入力・描画待ち)を省いて速くする。
//
//   page.evaluate(inPageFlow, { slot, credentials, withList, prefetched }) → { ok: true, applyFields, facility, vacant, skippedWeek, skippedLoginPage, skippedSearch, listHtml?, steps: 通信ごとの所要 ms }
//                                                                          | { ok: false, status: 'auth_error'|'taken'|'error', message, steps }
//   prefetched(省略可): 先に起こしてあるブラウザで prefetchInPage() が取っておいたもの
//     { loginFields, loginRecaptcha, search: { park, instCd, facility, fields }, searches: { [park]: 同 } }。
//     loginFields があればログイン画面(1 往復 3〜4.5 秒)を飛ばしていきなりログインを送る(鍵 loginJKey は 9 分後も有効。2026-10-25 実測)。
//     searches[slot.park](または search.park が slot.park と同じ)があれば検索(1 往復 4〜5.5 秒)も飛ばす(検索時の日付が今日でも
//     先の日付の枠を選べる。2026-10-25 実測)。検索条件はセッションに残りログインをまたぐが、サーバーは枠選択・確認画面で
//     「セッションの最後の検索」を見ていない: 先取りを 1160 → 1040 の順にした後、1160 の hidden で検索を飛ばして
//     大島小松川の確認画面に到達した(2026-11-01 実測)。なので全公園分を先取りしてどれでも飛ばせる(WARM_PRESEARCH_PARK)
//   slot.vacant / slot.tzoneNo(省略可): 空き照会で分かっている面数と時間帯番号。両方あれば週データ JSON(1 往復 約 10 秒)を取らず、
//     その値で枠を選ぶ(フェーズ3 の自動予約)。無ければ従来どおり週データで空きを確かめてから選ぶ(LINE の「よやく」)。
//     2026-10-25〜11-01 は使っていなかった: サーバーは枠選択 Ajax でも確認画面でも空きを検証しない(akiNum=0 を送ったときだけ
//     { selectNum: 0, selectState: 0, akiNum: 0 } で断る。1 以上なら空きでないセルでも選べて確認画面に到達する)ので、
//     先に取られていた回に「予約」送信まで進み、その応答が未確認だったため。2026-11-01 に応答が判明(確認画面の再表示 +
//     onload の errorMsg「施設予約に失敗しました」→ reserve.ts が taken にする)し、自動予約では server.ts が渡すようになった。
//     ログインと週データを同時に投げる案は不可(週データが 0 バイトで返る。2026-11-01 実測 2 回)
//   withList: true のとき、枠が選べた後に「予約の確認・取消」画面(prwha1000)を取って listHtml に入れて返す
//   (フェーズ3: 予約する前にその利用日の予約件数を数えるため。Node 側で reservation-list.ts の parseReservations に渡す。
//    ログイン直後ではなく枠選択の後に取るのは、先に取られていた回に 1 往復(約 5 秒)を省くため。2026-10-25)
//
// Node 側の HTTP ではなくブラウザ内で行う理由:
//   Cloud Run では Node の HTTP とブラウザの通信が別の出口(IP)になり得て、予約サイトのロードバランサが
//   セッションを別ノードに振ってしまう(「システム異常が発生しました」)。ブラウザ1つに通信主体をまとめると、
//   実機で成功している全ブラウザ方式と同じ条件になる。
//
// この関数はブラウザで実行されるため、Node の API や外側の変数は使えない(自己完結)。
// TypeScript の型は Node が読み込むときに消えるので、ブラウザへ送られる中身(関数の文字列)は型なしの JavaScript になる。
// サイトから受け取った JSON(週データ・枠の選択の応答)は unknown で受け、関数の中の prop / isList で確かめながら読む
// (src/guard.ts の関数はブラウザの中から呼べないので、同じ確認を中に書いてある)。
// 通信の内訳は docs/site-notes.md「フェーズ1.5 追加調査」「フェーズ2 追加調査」を参照。書き込みは枠の選択まで。
// ============================================================
import type { InPageArgs, InPageFailure, InPageResult, Prefetched, SearchEntry, StepTimes } from './types.ts';

export async function inPageFlow({ slot, credentials, withList = false, prefetched = null }: InPageArgs): Promise<InPageResult> {
  const dec = new TextDecoder('shift_jis');
  const ymd = slot.date.replace(/-/g, '');
  const startTime = Number(slot.startHour) * 100;
  // 通信ごとの所要(ms)。どの通信が遅いかを後から見るため(2026-11-24。通信は増やさない・時間を書き残すだけ)。
  // キー: loginPage(ログイン画面)・login(ログイン)・search(検索)・week(週データ)・select(枠の選択)・list(予約一覧)。飛ばした通信は入らない
  const steps: StepTimes = {};
  const fail = (status: InPageFailure['status'], message: string): InPageFailure => ({ ok: false, status, message, steps }); // 失敗でも、そこまでの通信の所要を返す
  const timed = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const t = Date.now();
    try {
      return await run();
    } finally {
      steps[name] = Date.now() - t;
    }
  };

  // サイトの JSON を読むための小さな確認(項目を 1 つ読む・配列か・文字にする)
  const prop = (v: unknown, key: string): unknown => (typeof v === 'object' && v !== null ? Reflect.get(v, key) : undefined);
  const isList = (v: unknown): v is unknown[] => Array.isArray(v);
  const str = (v: unknown): string => String(v);

  async function req(path: string, form?: URLSearchParams | Record<string, string>) {
    const init: RequestInit = {
      method: form ? 'POST' : 'GET',
      headers: form ? { 'content-type': 'application/x-www-form-urlencoded' } : {},
      credentials: 'include',
      redirect: 'manual',
    };
    if (form) init.body = form instanceof URLSearchParams ? form.toString() : new URLSearchParams(form).toString();
    const res = await fetch(path, init);
    const body = dec.decode(await res.arrayBuffer());
    return { status: res.status, type: res.type, body };
  }
  const pageId = (html: string) => (html.slice(0, 500).match(/<!-- (\w+\.jsp) -->/) || [])[1] || null;
  const hiddenValue = (html: string, name: string) => (html.match(new RegExp(`name="${name}"[^>]*value="([^"]*)"`)) || [])[1] ?? null;
  const decodeEntities = (s: string) =>
    s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  function hiddenFields(html: string): Record<string, string> {
    const out: Record<string, string> = {};
    const re = /<input[^>]*type="hidden"[^>]*>/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      const name = (m[0].match(/name="([^"]*)"/) || [])[1];
      if (!name) continue;
      out[name] = decodeEntities((m[0].match(/value="([^"]*)"/) || [])[1] ?? '');
    }
    return out;
  }

  try {
    // 1. ログイン画面(loginJKey を含む hidden 一式)。先に取ってあればそれを使う
    let loginFields: Record<string, string>;
    let loginRecaptcha = false;
    const preLogin = prefetched && prefetched.loginFields && prefetched.loginFields.loginJKey ? prefetched : null;
    const skippedLoginPage = !!preLogin;
    if (preLogin && preLogin.loginFields) {
      loginFields = preLogin.loginFields;
      loginRecaptcha = !!preLogin.loginRecaptcha;
    } else {
      const loginPage = await timed('loginPage', () => req('/web/rsvWTransUserLoginAction.do', { displayNo: 'pawab2000', displayNoFrm: 'pawab2000' }));
      if (loginPage.status !== 200 || pageId(loginPage.body) !== 'pawab2100.jsp' || !hiddenValue(loginPage.body, 'loginJKey')) {
        return fail('error', `ログイン画面が想定外です (HTTP ${loginPage.status}, ${pageId(loginPage.body) || '不明'})`);
      }
      loginFields = hiddenFields(loginPage.body);
      loginRecaptcha = /gRecaptchaActive\s*=\s*true/.test(loginPage.body);
    }
    if (loginRecaptcha) return fail('error', 'ログイン画面で reCAPTCHA が有効のため fetch ではログインできません');

    // 2. ログイン(ブラウザの submitLogin() と同じ送信内容)
    const form = new URLSearchParams(loginFields);
    form.set('userId', credentials.userId);
    form.set('password', credentials.password);
    for (const ch of credentials.password) form.append('loginCharPass', ch);
    const home = await timed('login', () => req('/web/rsvWUserAttestationLoginAction.do', form));
    if (home.type === 'opaqueredirect' || home.status === 0 || (home.status >= 300 && home.status < 400)) {
      return fail('auth_error', 'ログインが受け付けられませんでした(利用者番号の形式・パスワードを確認)');
    }
    if (pageId(home.body) === 'pawab2100.jsp') {
      const alert = (home.body.match(/showAlert\(["']([^"']{1,120})/) || [])[1] || '';
      if (/データ通信|時間をあけ|再度操作/.test(alert)) return fail('error', `ログイン時にサイトの一時エラー: ${alert}`);
      // 理由の文言が無いままログイン画面に戻された = サイト側の不調の可能性が高い(2026-09-17 に Worker では通るのに Pi だけ拒否された)。
      // auth_error にすると 6 時間止まるので、ここでは error にして UI 操作の経路で 1 回やり直す(本当にパスワード誤りなら UI 側で alert が出て auth_error になる)
      if (!alert) return fail('error', 'ログイン画面に戻されました(理由の表示なし。サイトの一時的な不調の可能性。UI 操作でやり直す)');
      return fail('auth_error', `ログインが拒否されました(利用者番号・パスワード・カード有効期限を確認) ${alert}`);
    }
    if (!home.body.includes('gRsvWTransUserAttestationEndAction);')) return fail('error', `ログイン後の画面が想定外です (${pageId(home.body) || '不明'})`);

    // 3. 空き検索(週表示画面。hidden 一式を控える)。同じ公園を先に検索してあれば飛ばす(枠選択・確認画面に要るのは hidden 一式だけ。2026-11-01 実測)
    let instCd: string;
    let facility: string;
    let weekFields: Record<string, string>;
    const preSearch: SearchEntry | null | undefined =
      (prefetched && prefetched.searches && prefetched.searches[slot.park]) ||
      (prefetched && prefetched.search && prefetched.search.park === slot.park ? prefetched.search : null);
    const skippedSearch = !!(preSearch && preSearch.instCd && preSearch.fields);
    if (preSearch && skippedSearch) {
      instCd = preSearch.instCd;
      facility = preSearch.facility || slot.park;
      weekFields = preSearch.fields;
    } else {
      const week = await timed('search', () =>
        req('/web/rsvWOpeInstSrchVacantAction.do', {
          displayNo: 'pawab2000',
          daystarthome: slot.date,
          daystart: slot.date,
          selectPpsClPpscd: '1000_1030',
          selectPpsClsCd: '1000',
          selectPpsCd: '1030',
          selectAreaBcd: slot.park,
          selectBldCd: '',
          selectIcd: '0',
          dayofweekClearFlg: '1',
          timezoneClearFlg: '1',
        })
      );
      const found = hiddenValue(week.body, 'selectInstCd');
      if (pageId(week.body) !== 'prwrc2000.jsp' || hiddenValue(week.body, 'selectBldCd') !== slot.park || !found) {
        return fail('error', `検索結果画面が想定外です (${pageId(week.body) || '不明'}, 公園=${hiddenValue(week.body, 'selectBldCd')})`);
      }
      instCd = found;
      facility = decodeEntities(hiddenValue(week.body, 'selectBldName') || '') || slot.park;
      weekFields = hiddenFields(week.body);
    }

    // 4. 対象セル(空き面数・終了時刻・時間帯番号)。空き照会で分かっていれば週データ JSON(約 10 秒)は取らない
    let cell: Record<string, unknown> | null = null;
    let tzoneNo: unknown = null;
    const skippedWeek = slot.vacant != null && Number(slot.vacant) >= 1 && !!slot.tzoneNo;
    if (skippedWeek) {
      // 枠は 2 時間固定(終了 = 開始 + 2 時間)。時間帯番号は reserve.ts の HOUR_TO_TZ
      cell = { startTime, endTime: startTime + 200, rsvNum: Number(slot.vacant), selectNum: 0 };
      tzoneNo = slot.tzoneNo;
    } else {
      let json: unknown;
      try {
        json = JSON.parse(
          (await timed('week', () => req('/web/rsvWOpeInstSrchVacantAjaxAction.do', { displayNo: 'prwrc2000', useDay: ymd, bldCd: slot.park, instCd, transVacantMode: '0', clearFlag: '0' }))).body
        );
      } catch {
        json = {};
      }
      // 形が違う(result が配列でない・行や枠が空・枠の一覧が配列でない)ときも、取れなかったときと同じ error にする
      // (書き換え前は、壊れた行に当たった所で例外 → error になっていた。壊れた行を飛ばして先へ進むことはしない)
      const rows = prop(json, 'result');
      if (!isList(rows)) return fail('error', '週データが取得できませんでした(セッション未認識の可能性)');
      for (const row of rows) {
        if (row == null) return fail('error', '週データの形が想定外です(行が空)');
        const cells = prop(row, 'timeResult');
        if (cells && typeof cells === 'object' && !isList(cells)) return fail('error', '週データの形が想定外です(枠の一覧が配列でない)');
        for (const c of isList(cells) ? cells : []) {
          if (c == null) return fail('error', '週データの形が想定外です(枠が空)');
          if (String(prop(c, 'useDay')) === ymd && Number(prop(c, 'startTime')) === startTime) {
            cell = { startTime: prop(c, 'startTime'), endTime: prop(c, 'endTime'), rsvNum: prop(c, 'rsvNum'), selectNum: prop(c, 'selectNum'), alt: prop(c, 'alt') };
            tzoneNo = prop(row, 'tzoneNo');
          }
        }
      }
      if (!cell) return fail('error', `対象の枠 ${ymd} ${slot.startHour}時 が週データにありません`);
      if (cell.alt !== '空き' || Number(cell.rsvNum) < 1) return fail('taken', `その枠は空きではありませんでした(${str(cell.alt)})`);
    }

    // 5. 枠の選択(setReserv() と同じ Ajax)
    let sel: unknown;
    try {
      sel = JSON.parse(
        (
          await timed('select', () =>
            req('/web/rsvWOpeInstReservAjaxAction.do', {
              displayNo: 'prwrc2000',
              bldCd: slot.park,
              instCd,
              useDay: ymd,
              startTime: str(cell.startTime),
              endTime: str(cell.endTime),
              tzoneNo: str(tzoneNo),
              akiNum: str(cell.rsvNum),
              selectNum: str(cell.selectNum ?? 0),
            })
          )
        ).body
      );
    } catch {
      sel = {};
    }
    if (Number(prop(sel, 'selectNum')) !== 1) {
      // akiNum=0 で選ぼうとするとサーバーは { selectNum: 0, selectState: 0, akiNum: 0 } で断る(2026-10-25 実測。週データで面数 0 と分かった直後に起きうる)
      if (Number(prop(sel, 'selectNum')) === 0 && Number(prop(sel, 'selectState')) === 0 && Number(prop(sel, 'akiNum')) === 0) {
        return fail('taken', 'その枠は空きではありませんでした(枠の選択が断られました)');
      }
      return fail('error', `枠の選択が反映されませんでした (${JSON.stringify(sel).slice(0, 120)})`);
    }

    // 6. (フェーズ3)予約の確認・取消画面を取る(この人の予約一覧。件数の上限判定と、手放した枠の検出に使う)。枠が選べた後に取る
    let listHtml: string | null = null;
    if (withList) {
      const displayNo = hiddenValue(home.body, 'displayNo') || 'pawab2000';
      const list = await timed('list', () => req('/web/rsvWGetCancelRsvDataAction.do', { displayNo, displayNoFrm: displayNo }));
      if (pageId(list.body) !== 'prwha1000.jsp' && !list.body.includes('id="rsvacceptlist"')) {
        return fail('error', `予約一覧画面が想定外です (${pageId(list.body) || '不明'})`);
      }
      listHtml = list.body;
    }

    // 予約内容確認画面へ進む POST の値(checkSelect() が送るもの: 週表示画面の hidden 一式 + applyFlg=1)
    const applyFields = { ...weekFields, daystart: slot.date, applyFlg: '1', selectSize: str(prop(sel, 'selectState') ?? 1) };
    return { ok: true, applyFields, facility, vacant: Number(cell.rsvNum), skippedWeek, skippedLoginPage, skippedSearch, listHtml, steps };
  } catch (e) {
    const m = prop(e, 'message');
    return fail('error', `ブラウザ内 fetch でエラー: ${m ? str(m) : str(e)}`);
  }
}

// ログイン済みのブラウザの中で「予約の確認・取消」画面(prwha1000)を fetch して HTML を返す(画面は遷移させない)。
// UI 操作の経路(reserve.ts の fastInPage=false)でフェーズ3 の件数判定に使う。ブラウザ内で実行されるので自己完結
export async function fetchReservationListInPage(): Promise<string> {
  const displayNo = document.querySelector<HTMLInputElement>('input[name="displayNo"]')?.value || 'pawab2000';
  const res = await fetch('/web/rsvWGetCancelRsvDataAction.do', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ displayNo, displayNoFrm: displayNo }).toString(),
    credentials: 'include',
    redirect: 'manual',
  });
  return new TextDecoder('shift_jis').decode(await res.arrayBuffer());
}

// 予約内容確認画面へ進むフォームを、サイトの画面上に作って送信する(ブラウザ内で実行)
export function submitApplyForm(fields: Record<string, string>): void {
  const f = document.createElement('form');
  f.method = 'post';
  f.action = '/web/rsvWOpeReservedApplyAction.do';
  f.acceptCharset = 'Shift_JIS';
  for (const [k, v] of Object.entries(fields)) {
    const i = document.createElement('input');
    i.type = 'hidden';
    i.name = k;
    i.value = v;
    f.appendChild(i);
  }
  document.body.appendChild(f);
  f.submit();
}

// 先に起こしてあるブラウザの中で、予約の手続きの最初の 2 往復を前もって済ませておく(src/browser-warmer.ts が 8 分おきに呼ぶ。2026-10-25)。
//   page.evaluate(prefetchInPage, { park, parks, date })
//     → { ok, loginFields, loginRecaptcha, search: { park, instCd, facility, fields, date } | null, searches: { [park]: 同 }, message }
//   - 検索(park も parks も空なら行わない): parks(複数)は順に検索して searches に公園ごとに入れる。search は最後に取れたもの
//     (2026-11-01。サーバーは枠選択・確認画面で「セッションの最後の検索」を見ないので、どの公園の分でも検索を飛ばせる)。
//     date は今日でよい(先の日付の枠も選べる)
//   - ログイン画面: loginJKey を含む hidden 一式。9 分後も有効
//   順番は 検索 → ログイン画面(実測した順)。ログインはしない。ブラウザで実行されるので自己完結
export async function prefetchInPage({ park = null, parks = null, date }: { park?: string | null; parks?: string[] | null; date: string }): Promise<Prefetched & { ok: boolean; searches: Record<string, SearchEntry>; message: string }> {
  const dec = new TextDecoder('shift_jis');
  const searches: Record<string, SearchEntry> = {};
  const out: Prefetched & { ok: boolean; searches: Record<string, SearchEntry>; message: string } = { ok: false, loginFields: null, loginRecaptcha: false, search: null, searches, message: '' };
  const parkList = (Array.isArray(parks) && parks.length ? parks : park ? [park] : []).map((p) => String(p || '').trim()).filter(Boolean);
  async function req(path: string, form: Record<string, string>) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
      credentials: 'include',
      redirect: 'manual',
      signal: AbortSignal.timeout(20000), // 先取りは急がない代わりに、固まって予約の開始を止めないよう 20 秒で諦める
    });
    return { status: res.status, body: dec.decode(await res.arrayBuffer()) };
  }
  const pageId = (html: string) => (html.slice(0, 500).match(/<!-- (\w+\.jsp) -->/) || [])[1] || null;
  const hiddenValue = (html: string, name: string) => (html.match(new RegExp(`name="${name}"[^>]*value="([^"]*)"`)) || [])[1] ?? null;
  const decodeEntities = (s: string) =>
    s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  function hiddenFields(html: string): Record<string, string> {
    const o: Record<string, string> = {};
    const re = /<input[^>]*type="hidden"[^>]*>/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      const name = (m[0].match(/name="([^"]*)"/) || [])[1];
      if (name) o[name] = decodeEntities((m[0].match(/value="([^"]*)"/) || [])[1] ?? '');
    }
    return o;
  }
  try {
    for (const p of parkList) {
      const week = await req('/web/rsvWOpeInstSrchVacantAction.do', {
        displayNo: 'pawab2000',
        daystarthome: date,
        daystart: date,
        selectPpsClPpscd: '1000_1030',
        selectPpsClsCd: '1000',
        selectPpsCd: '1030',
        selectAreaBcd: p,
        selectBldCd: '',
        selectIcd: '0',
        dayofweekClearFlg: '1',
        timezoneClearFlg: '1',
      });
      const instCd = hiddenValue(week.body, 'selectInstCd');
      if (pageId(week.body) === 'prwrc2000.jsp' && hiddenValue(week.body, 'selectBldCd') === p && instCd) {
        out.search = { park: p, instCd, facility: decodeEntities(hiddenValue(week.body, 'selectBldName') || '') || p, fields: hiddenFields(week.body), date };
        out.searches[p] = out.search;
      } else {
        out.message += `検索結果画面が想定外 (公園 ${p}: ${pageId(week.body) || '不明'}, 公園=${hiddenValue(week.body, 'selectBldCd')}) `;
      }
    }
    const loginPage = await req('/web/rsvWTransUserLoginAction.do', { displayNo: 'pawab2000', displayNoFrm: 'pawab2000' });
    if (loginPage.status === 200 && pageId(loginPage.body) === 'pawab2100.jsp' && hiddenValue(loginPage.body, 'loginJKey')) {
      out.loginFields = hiddenFields(loginPage.body);
      out.loginRecaptcha = /gRecaptchaActive\s*=\s*true/.test(loginPage.body);
    } else {
      out.message += `ログイン画面が想定外 (HTTP ${loginPage.status}, ${pageId(loginPage.body) || '不明'}) `;
    }
    out.ok = !!out.loginFields;
  } catch (e) {
    const m: unknown = typeof e === 'object' && e !== null ? Reflect.get(e, 'message') : undefined;
    out.message += `ブラウザ内 fetch でエラー: ${String(m ? m : e)}`;
  }
  return out;
}
