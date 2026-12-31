# 都立公園スポーツ施設予約システム 調査メモ (2026-08-31 Chrome DevToolsで調査)

## 【現行実装】ブラウザ不要のJSON API

週表示カレンダーはページ遷移後にJSON APIから描画されており、素のHTTP(Cookie持ち回り)だけで取得できる。
lib/scrape.js はこの方式で実装している(Playwright不使用。依存もNode標準機能のみ)。

1. `GET /web/index.jsp` — セッションCookie(JSESSIONID)取得。メンテナンス中はこの応答に検索画面が含まれない
2. `POST /web/rsvWOpeInstSrchVacantAction.do` — 検索条件をセッションに載せる(公園ごとに1回)
   - `displayNo=pawab2000` `daystart=YYYY-MM-DD` `selectPpsClPpscd=1000_1030` `selectPpsClsCd=1000`
     `selectPpsCd=1030` `selectAreaBcd=<公園コード>` `dayofweekClearFlg=1` `timezoneClearFlg=1`
   - 応答HTMLのhiddenから `selectInstCd`(施設コード。例 猿江=10400030)と `selectBldName`(施設名)を取る
   - **これを飛ばしていきなり3を叩くとエラー画面(HTML)が返る**(セッション状態が前提)
3. `POST /web/rsvWOpeInstSrchVacantAjaxAction.do` — 1週間分の空き状況JSON
   - `displayNo=prwrc2000` `useDay=YYYYMMDD` `bldCd=<公園>` `instCd=<施設>` `transVacantMode=0` `clearFlag=0`
   - 週送りはブラウザだと `transVacantMode=4` だが、`useDay` を+7日して `mode=0` で取り直す方が簡単
   - `result[].timeResult[]` に7日分のセル: `alt`("空き"=画面の🟣 / "予約あり" / "保守日")、
     `rsvNum`(空き面数)、`startTime`/`endTime`(900, 1100 等の時刻コード)、`useDay`(YYYYMMDD)
   - 週表示のHTML(td.available等)はこのJSONから `createWeekInfo()` が生成しているので、両者は常に一致する

注意:
- レスポンスは **Shift_JIS(Windows-31J)**。`TextDecoder('shift_jis')` でデコードする(JSONも同様のcontent-typeで返る)
- CSRFトークン等は無し。Cookieだけで動く
- **一時的な502がわりと出る**(観測では数十リクエストに1回程度)。公園単位で新セッションからリトライすれば回復する
- 502のほかに、**セッションを認識しないまま200が返る**パターンもある: 検索POSTへの応答が
  「公園未指定」状態の空き状況画面(hiddenの `selectBldCd`/`selectInstCd` が空)になる。
  ロードバランサ配下でセッションが引けないノードに当たる系の症状と思われ、これも新セッションでのリトライで回復する。
  検索応答の `selectBldCd` が期待した公園コードかを必ず検証すること
- **同じセッションに同時に 2 本以上の週 JSON 要求を投げてはいけない**(2026-10-25 実測、猿江で 4 週同時)。
  片方しか処理されず、残りは **HTTP 200・`content-type: application/octet-stream`・中身 0 バイト** で返る。
  週ごとに**別のセッション**(それぞれ top → 検索 → 週)なら 4 本同時でも全部正しく返り、順番取りと結果が一致した
- **セッションは使い回せる**: 検索を載せたセッションで、60 秒後にもう一度(別の `useDay` でも)週 JSON を取れた。
  放置で切れるのは 10 分(§セッション寿命)。これを使ってフェーズ3 の Pi は「公園 × 週 = 12 本のセッションを持ち続け、
  毎回は週 JSON だけを 12 本同時に取る」方式にした(lib/scrape.js の `createPersistentScraper`。2026-12-31 に削除。1 回の照会 約 50 秒 → 約 10 秒)
- 1 通信あたりの所要(2026-10-25 18 時台、自宅回線): top 3〜5 秒、検索 3〜5 秒、週 JSON 8〜9 秒。速さはほぼ都サイトの応答待ち

### 予約手続きの往復の実測と省略(2026-10-25 19 時台、Pi から。予約は押していない)

- 1 通信: トップ 5〜9 秒・ログイン画面 3〜4・ログイン 4〜5・予約一覧 5.5・検索 4〜5.5・**週 JSON 9.5〜10(最大)**・枠選択 3〜4.5・
  確認画面 POST 5.7(HTTP)/14.5(ブラウザ、reCAPTCHA 等の読み込み込み)。高速経路の dry-run は確認画面まで 66 秒
- **トップページ(index.jsp)は飛ばせない**: Cookie 無しでいきなりログイン画面 POST を叩くとエラー画面(`pawfa1000.jsp`)
- **週 JSON は飛ばせる**: 枠選択 Ajax に `startTime`・`endTime(=開始+200)`・`tzoneNo`(時間帯で固定。reserve.ts の HOUR_TO_TZ)・
  `akiNum`(照会時の面数)を渡せば通り、確認画面(`prwea1000.jsp`)に到達した。サーバーは `akiNum` を検証せず、応答の `akiNum` は
  入力 −1(選択)/+1(解除)を返すだけ(選択 3→2、解除 3→4 と返った)
- **サーバーは枠選択 Ajax でも確認画面でも空きを検証しない**: 空きでないセル(`alt=予約あり`、面数 0)でも `akiNum=1` を送れば
  `selectNum: 1` で選べ、確認画面(`prwea1000.jsp`)に到達した(19:35 の dry-run)。`akiNum=0` を送ったときだけ
  `{"divFldFg":3,"selectNum":0,"selectState":0,"akiNum":0}` で断られる(19:12 の試行。これを「空きの検証」と誤解しかけた)。
  空きの検証は最後の「予約」送信(`rsvWInstRsvApplyAction`)だけと考えられる。その応答は未確認(本物の予約になるので試していない)。
  → **週 JSON の省略は見送り**(先に取られていた回に「予約」まで押しに行くことになるため)。実装(`slot.vacant`)は残すが server.ts は渡さない
- 確認画面からは `POST /web/rsvWOpeReservedApplyBackAction.do`(確認画面の hidden 一式)で週表示画面に戻れる(サイトの「キャンセル」と同じ)
- ログアウトの `waitForNavigation`(load 待ち)は毎回 15 秒で時間切れになっていた(応答自体は 4.7 秒)。応答待ちに変更
- **ブラウザでのページ読み込みの内訳(2026-10-25 19:45、Pi、画像・フォント・チャットボットは遮断済み)**:
  - トップ `index.jsp`: 文書 5.4 秒のあと CSS 3 本 + JS 12 本(1 本 4.7〜17 秒。同じホストへは同時 6 本までなので後ろの JS が待たされる)で
    **DOMContentLoaded 22.5 秒**。JS・CSS を止めると **4.0 秒**。高速経路は fetch と form しか使わないので止めてよい
    (ログインボタンの判定 `[onclick*="gRsvWTransUserLoginAction"]` と `document.form1` は HTML だけで足りる)
  - 確認画面 `prwea1000`: 文書 5.0 秒のあと CSS 3 本(4.3〜5 秒)+ JS 9 本(jquery 4.5、jquery-barcode 4.3、paw_bsui 4.6、
    paw_errormsg/paw_doaction/paw_common/paw_l100/prwea1000 7.7〜8.0、Google の recaptcha api.js 0.4)で **DOMContentLoaded 12.8 秒**、
    さらに gstatic の recaptcha__ja.js(4.3 秒)が済んで `grecaptcha.execute` が使えるまで +4.3 秒。
    `checkTextValue`(予約ボタン)・`showConfirm`・`jQuery` はサイトの JS が要る。CSS 3 本と jquery-barcode を止めれば同時接続が空き約 3 秒の短縮見込み
  - 反映: `reserve.ts` の `launchBrowserForReserve` が phase('top' / 'confirm' / 'ui')で止めるものを切り替える。
    ブラウザを先に起こしてトップまで開いておく `src/browser-warmer.ts`(8 分おきに読み直し)も同日に追加
  - 確認画面の JS のうち `paw_l100.js`(Cookie・検索条件の保存の補助。28 KB)は `prwea1000.js`・`paw_common.js`・`paw_bsui.js` から参照されない。
    止めると同じホストへの JS が 6 本になり同時接続(6 本)に収まる: **DOMContentLoaded 12.8 → 6.5 秒**(22:10 実測。`grecaptcha` も 0.7 秒で使えた)。
    必要なのは jquery・paw_bsui(showConfirm の modal 代替)・paw_errormsg・paw_doaction・paw_common(showAlert / chk*)・prwea1000(checkTextValue)
  - **検索条件はログインをまたいで残る**(22:05 実測): 匿名でトップ → 検索(公園 X)→ ログイン画面 → ログイン → (検索せず)枠選択 Ajax → 確認画面に到達。
    トップを読み直しても残る。別の公園の枠を検索し直さずに選ぶと Ajax が `{"ErrManager":{"message":"システム異常が発生しました。"}}`
    → 先起こしのブラウザで「最も出やすい公園(猿江)」を検索しておけば、猿江の候補はログイン後の検索(4〜5.5 秒)を省ける
  - **ログイン画面の鍵(`loginJKey`)は 9 分後も有効**(22:08〜22:17 実測。トップ → ログイン画面 → 9 分放置 → ログイン成功)
    → 先起こしのブラウザでログイン画面も取っておけば、本番はいきなりログイン送信から始められる(3〜4.5 秒短縮。8 分おきの読み直しに合わせて取り直す)
  - ログイン直後のホーム(`pawab2000`)に自分の予約一覧は無い(日付はお知らせのもの)。一覧(`prwha1000`)の往復は省けない
  - 月表示の Ajax(`getMonthInfoAjax`)は日ごとの空き状況アイコン(全て空き等)の要約で、時間帯ごとの面数は返さない。照会には使えない
  - JS・CSS の応答ヘッダは `Cache-Control: private, no-store, no-cache, must-revalidate, max-age=0`(ETag は `W/"<サイズ>-<更新時刻>"`)で、
    ブラウザは毎回取り直す。**JS 8 本を手元に控えて差し込む案は実装して計測したが不採用(本人判断、2026-10-25)**:
    確認画面の表示が 9.5 → 7.0 秒(JS は同時に読まれるので 1 本ずつの遅さは積み上がらない)しか縮まず、
    サイトが JS を更新した日に古い JS で動く故障の種が増えるため。再提案しない(commit 8c9ff003b を revert)
- 反映: 予約一覧は枠選択の後に取る(先に取られていた回は取らない)。ログアウトは応答待ちだけ(3〜4 秒)。週 JSON は従来どおり取る

---

以下はブラウザ(DevTools)での画面調査の記録。HTML構造の話はPlaywright実装時代の参考情報だが、
画面遷移・コード類・ハマりどころはAPI方式でも前提知識として有効。

## 入口URL

- **https://kouen.sports.metro.tokyo.lg.jp/web/index.jsp が現行の正しい入口**(2023年リニューアル版のSPA風JSPサイト。旧URLのまま新システムに置き換わっており、リダイレクトやエラーは出ない)
- `yoyaku.sports.metro.tokyo.lg.jp` 系は使わない
- 空き状況の照会はログイン不要。ホーム画面の「空き状況検索」フォームから直接カレンダーまで到達できる

## 画面遷移

1. **ホーム** `GET /web/index.jsp`
   - 利用日: `input#daystart-home` (`type=date`, name=`daystarthome`) — `YYYY-MM-DD` でfill可能
   - 種目: `select#purpose-home` — **テニス（人工芝）= value `1000_1030`**(テニス（ハード）は `1000_1020`)
   - 公園: `select#bname-home` — 種目選択のchangeイベント(`changePurpose()`)で有効化・選択肢投入されるので、目的のoptionが現れるまで待つこと
     - **猿江恩賜公園 = `1040` / 亀戸中央公園 = `1050` / 大島小松川公園 = `1160` / 木場公園 = `1060`**(旧システムの05/06/24から変更されている。木場は 2026-11-05 追加、施設コード `10600010`)
     - 種目ごとの公園一覧は `POST /web/rsvWTransFavorite2InfoBuildAjaxAction.do`(`displayNo=prwre1000&selectPpsdCd=1000&selectPpsCd=1030&selectAreaCd=0`)の JSON `results[].bcd/bcdNm` で取れる(ログイン不要。2026-11-05 確認)
   - 検索ボタン: `button#btn-go` → `POST /web/rsvWOpeInstSrchVacantAction.do` へ画面遷移
2. **空き状況画面(施設ごと)** `rsvWOpeInstSrchVacantAction.do`
   - 「１ヶ月空き表示」(`table#month-info`、初期は非表示・0行)と「１週間空き表示」(`table#week-info`)がある。**週表示は初期状態で展開済み**
   - 週表示は指定した利用日を1列目として7日分(列=日付、行=時間帯)
   - hiddenフォームに現在の状態が入っている: `form1.selectBldName`(公園名)、`form1.selectInstCd`(施設コード 例 `10400030`)、`form1.viewDay1`〜`viewDay7`(表示中の7日分 `YYYYMMDD`)

## 週表示カレンダー (`table#week-info`) の構造

- 行: ヘッダ行 + 時間帯6行。時間帯は **9時/11時/13時/15時/17時/19時 開始の2時間枠**(行見出し `th` は「　９時」のような全角表記)
- セルは全て `td` に **`id="YYYYMMDD_NN"`**(NN=時間帯インデックス 10,20,...,60)が付く → 日付はここから取れる(列ヘッダを読む必要なし)
- **空きセル**: `td.available` かつ中身が
  - `img[alt="空き"]`(`calendar_available_outline.svg`。画面上は🟣の丸)
  - `.calendar-availability span` に空き面数の数字
  - hidden input 3つ:
    - `input#A_YYYYMMDD_NN` = **空き面数**
    - `input#S_...` = 選択状態
    - `input#P_...` = `施設コード_YYYYMMDD_開始時刻_0`(例 `10400030_20260902_900_0` → 9:00開始)
- 空き以外のセル: `img[alt="予約あり"]`(グレー)、`img[alt="保守日"]` など。alt属性で区別できる
- **セルをクリックすると未ログインalert(`showAlert(msgNotLoggedIn)`)が出る予約導線なので、スクレイピングでは絶対にクリックしない**(読むだけ)

## 週送り

- 「<<前週 / <前日 / 次日> / 次週>>」はhrefなしの`a`要素で、`onclick="getWeekInfoAjax(4,0,0)"`(4=次週)による **Ajax更新(ページ遷移なし)**
- 更新完了は `#week-info` 内の `td` のidが翌週の日付(`現在の先頭日+7日`)に変わることで検知できる(`td[id^="YYYYMMDD_"]` をwaitForSelector)
- ローディング表示は `#loadingweek` / `#loadedweek` のdisplay切替

## ハマりどころ(自動化時の競合)

- **検索(`doSearch`)が送信に使うのは `#bname-home` ではなく、同期先の `#bname`(こだわり検索モーダル側)と hidden `#selectAreaBcd`**。同期は `#bname-home` のonchange(`filterInst3`)が行う
- 種目変更(`changePurpose`)は **500ms遅延(`gWaitTime`)+Ajax** で公園セレクトを**丸ごと再構築**する(`isProcessing1` フラグで多重実行防止)。タイミングが悪いと公園の選択が `0` に戻され、**公園未指定のまま検索が通ってしまう**(`doSearch` の検証は `$('#bname').val() < 1` なので val がnullだと素通りする)。結果画面に「「公園：」を選択して下さい。」と出て空のカレンダーになる
  - 対策: 公園選択後に `#bname-home` / `#bname` / `#selectAreaBcd` の3つが目的のvalueになったのを確認してから検索ボタンを押す。到達後も `form1.selectBldCd` が期待の公園コードか検証する
- 週テーブル(`#week-info`)の中身は**遷移直後はまだ無く、Ajaxで注入される**。`#loadedweek` が表示状態(ローディング中は `#loadingweek` と入れ替わる)になり、`td[id]` が現れてからパースすること

## その他の注意

- 公園を変えるには週表示画面の公園コンボは使えない(検索した1公園しか選択肢に出ない)ため、**公園ごとにホームから検索し直す**のが確実
- メンテナンス中の応答は 2026-09-27 時点で一度も記録が無い(お知らせ・ご利用ガイド・JS にもメンテの仕組みは無い。想定外遷移は 200 の「不正な画面遷移」エラー画面、Ajax の失敗は JSON の `ErrManager.message`)。Pi は想定外の応答の最新 1 件を `/var/lib/booking/last-scrape-failure.html` に残す(`SCRAPE_LAST_FAILURE_FILE`)。本物のメンテナンスが来たらこれを見て判定を作る。2026-10-13 時点で残っていたのは単発の Ajax 失敗(`ErrManager.message`「データ通信を正しく行うことができませんでした。時間をあけ再度操作を行って下さい。」、label `<公園>-week3-empty`)で、メンテではなかった。照会の失敗は `fetch failed`(回線)と単発の `HTTP 502` だけ
- 日付・種目・公園はid/valueで指定できるため日本語ロケール非依存。曜日表記(pc-text/sp-text)もパースには使わない

---

# フェーズ1.5 追加調査: ログインと予約一覧 (2026-09-02 Chrome DevTools + HTTP直叩きで調査)

「よやく」ボット(Cloudflare Workers)が使う、ログイン → 予約の確認 → ログアウトの流れ。
**読み取り専用。キャンセル(`rsvWCancelRsvAction.do` / `selectCancel=1`)は絶対に送らない。**

## 全体像

1. `GET /web/index.jsp` — セッションCookie(JSESSIONID)取得(フェーズ1と同じ)
2. `POST /web/rsvWTransUserLoginAction.do` — ログイン画面(`pawab2100.jsp`)を表示。**hiddenの `loginJKey`(128桁・表示ごとに変わる)を取る**
   - body: `displayNo=pawab2000&displayNoFrm=pawab2000`
3. `POST /web/rsvWUserAttestationLoginAction.do` — ログイン実行。成功するとログイン後ホーム(`pawab2000.jsp`、ヘッダーに「マイメニュー」「利用者カード表示」)が200で返る
4. `POST /web/rsvWGetCancelRsvDataAction.do` — 予約の確認・取消画面(`prwha1000.jsp`)。ここに予約一覧が **サーバ描画のHTML** で入っている(Ajax無し)
   - body: `displayNo=pawab2000&displayNoFrm=pawab2000`(直前画面のdisplayNo)
5. `POST /web/rsvWTransUserAttestationEndAction.do` — ログアウト(`displayNo=prwha1000&displayNoFrm=prwha1000`)。ログアウト後ホームが返る
   - ログアウト直後にホームの Ajax(お気に入り取得)が失敗して「データ通信を正しく行うことができませんでした」の alert が出ることがあるが、ログアウト自体は完了している

文字コードは全て **Shift_JIS(Windows-31J)**、`content-type: text/html;charset=Windows-31J`。CSRFトークンは無く、`loginJKey` だけがページ由来の値。

## ログインの詳細(`pawab2100.jsp` + `js/pawab2100.js` の `submitLogin()`)

- 入力項目: `userId`(半角数字8桁・`type=tel`)、`password`(最大24文字)
- hidden: `fcflg`(空)、`displayNo=pawab2100`、`loginJKey`
- **ブラウザはパスワードを1文字ずつ `loginCharPass` という hidden に分解して追加してから送る**(`loginCharPass=a&loginCharPass=b&...` の形)。自動化でも同じ形で送る
- 送信先: `POST /web/rsvWUserAttestationLoginAction.do`。フォーム(form1)の hidden 一式 + `userId` + `password` + `loginCharPass`×N
- reCAPTCHA: 組み込みはあるが `var gRecaptchaActive = false;` で **現在は無効**。有効化されると `recaptchaToken` が必要になり自動ログイン不可 → ログイン画面でこの変数を確認して true ならエラー扱いにする
- MFA(多要素認証): 設定画面 `rsvWTransSetMfaAction.do` は存在するが、**2026-09-02 の実機ログイン(利用者A)では認証コード等の追加画面は出なかった**
- 成功判定: 応答HTMLに `loginJKey` が無く、「マイメニュー」(`gRsvWTransMenuAction`)と `利用者カード表示` ボタンが含まれる
- 失敗時: ログイン画面(`pawab2100.jsp`)が再表示され、hidden のエラーメッセージを `showAlert()` で出す(例: 「パスワードは10桁以上で入力して下さい。…」)
- ログイン画面は約5分(`gTimerValue = 300`)で `rsvWTransUserAttestationEndAction.do` へタイムアウト遷移する
- **未ログインで手順4を叩いてもエラーにならず、ホーム画面(`pawab2000.jsp`)が200で返る**。応答の `<!-- prwha1000.jsp -->` コメント(または `id="rsvacceptlist"`)で画面種別を必ず確認する

## 予約一覧の構造(`prwha1000.jsp`)

- `<table id="rsvacceptlist" class="table sp-block-table">` の `<tbody>` に **1予約=1行**(`<tr>`)
- 各行の列: 予約番号 / 利用日 / 時間 / 公園・施設 / 設備予約 / 支払状況 / キャンセル(ボタン) / 使用券ダウンロード
- 各行には詳細モーダル(`<div class="modal" id="rsvDetailN">`)が埋め込まれ、その中の `<table class="mx-auto">` が **項目名付きで一番解析しやすい**:

  ```html
  <tr><th scope="row">予約番号</th><td>2026000001</td></tr>
  <tr><th scope="row">利用日</th><td><span class="dow-sunday">9月6日(日曜)</span>2026年</td></tr>
  <tr><th scope="row">時間</th><td>19時00分～21時00分</td></tr>
  <tr><th scope="row">公園・施設</th><td>猿江恩賜公園&nbsp;テニス（人工芝）</td></tr>
  <tr><th scope="row">利用目的</th><td>テニス（人工芝）</td></tr>
  <tr><th scope="row">利用人数</th><td>1人</td></tr>
  <tr><th scope="col">設備予約</th><td>あり</td></tr>
  <tr><th scope="col">支払状況</th><td>支払前</td></tr>
  <tr><th scope="col">施設利用料金</th><td>3,600円</td></tr>
  ```

- 機械可読な hidden も行ごとにある: `useday0=20260906`(YYYYMMDD)、`stime0=1900`(開始時刻コード)、`penaltyday0=3`。終了時刻は hidden に無いので「時間」列(`19時00分～21時00分`)から取る
- 利用日の `<span>` は日曜・祝日で `class="dow-sunday"`、平日は class 無し(土曜は未確認。パースには使わない)
- 「状態」列は無い。この画面に載るのは **有効な(キャンセルされていない)予約のみ** で、キャンセル済みは消える想定。「支払状況」(支払前/支払済 等)が唯一の状態情報
- ページング: hidden `pageNo` / `cancelPageNo` があり、ページ送りは `submitPageIndex()` → `rsvWGetConfirmRsvDataAction.do`。予約3件の実機では1ページのみで、ページ送りUIは出ていない(件数上限は未確認)
- 0件のときの表示は未確認(該当利用者がいなかった)。`rsvacceptlist` に行が無い、または表自体が無いの両方を「0件」として扱う
- 抽選当選を確定した予約がこの一覧に載るかは未確認(該当データ無し)
- その他の hidden: `displayNo=prwha1000`、`procType=1`、`delIRsvJKey`(キャンセル用トークン。使わない)、`selectCancel`(行ごと、空)、`selectIndex=-1`

## 「予約の確認」以外のマイメニュー(参考。今回は使わない)

| メニュー | action |
|---|---|
| 予約の確認 | `rsvWGetCancelRsvDataAction.do` |
| 利用履歴(過去分) | `rsvWTransGetRsvDataListAction.do` |
| 抽選申込みの確認 | `lotWTransLotCancelListAction.do` |
| 抽選結果 | `lotWTransLotElectListAction.do` |
| オンライン支払い | `rsvWRsvGetNotPaymentRsvDataListAction.do` |
| ログアウト | `rsvWTransUserAttestationEndAction.do` |

---

# フェーズ2 追加調査: 予約導線・reCAPTCHA・セッション (2026-09-03 公開ページとJSの静的解析)

ログインせずに分かる範囲の調査。ログイン後の画面(「予約する」の先)は `booking/scripts/explore-flow.mjs` で本人ログインのうえ調べる。

## 予約導線の仕組み(`prwrc2000.js`)

- 空きセル(`td#YYYYMMDD_NN`)の onclick は **ログイン時のみ** `setReserv(id, bldCd, instCd, useDay, startTime, endTime, tzoneNo)`。
  未ログインだと `showAlert(msgNotLoggedIn)`(「予約される方はログインを行ってください。」)
- `setReserv` は Ajax `POST /web/rsvWOpeInstReservAjaxAction.do`
  (`displayNo=prwrc2000, bldCd, instCd, useDay, startTime, endTime, tzoneNo, akiNum, selectNum`)で
  **セッション上の選択状態をトグル**し、応答JSON `{selectState, selectNum, akiNum, divFldFg}` で
  セルを「選択中」(`calendar_check_outline.svg`)に描き替え、`form1.selectSize` に選択件数を入れる
- 「予約する」ボタンは**ログイン時のみサーバ描画**(未ログインのHTMLに `checkSelect` は無い)。
  `checkSelect(form1, gRsvWOpeReservedApplyAction)`:
  1. `penalty==1` のとき、選択枠に `penaltyday`(=3)日以内のものがあれば confirm(「…キャンセルを行った場合、ペナルティが付与されますが、よろしいですか？」)
  2. `selectSize==0` なら alert(「施設を選択して下さい。」)
  3. `applyFlg=1` にして `POST /web/rsvWOpeReservedApplyAction.do`(form1 の hidden 一式)→ 申込画面へ(**この先は未調査**)
- 一操作で予約できるのは2件まで(ご利用ガイド・利用案内)。フェーズ2は常に1件だけ選択する

## reCAPTCHA の方式

- ログイン画面(`pawab2100.js`)の組み込みは **reCAPTCHA v3(見えない方式)**:
  `grecaptcha.execute(gRecaptchaSiteKey, {action: gRecaptchaActionName})` でトークンを取り hidden `recaptchaToken` に入れて送信。
  チェックボックスや画像選択は出ない。現在は `gRecaptchaActive = false` で無効
- 予約フロー側(申込・確認画面)に reCAPTCHA があるかは**ログイン後の画面なので未確認**。
  同じ v3 方式なら「人間が解く」工程は存在せず、人間の操作は「確定を押す」だけになる
  (実ブラウザで本物のページのボタンを押す限り、v3のスコア判定を回避・突破する行為には当たらない)

## セッションの引き継ぎは不可(noVNC 方式が必要な根拠)

- `JSESSIONID` Cookie は `Path=/web; HttpOnly; Secure; SameSite=None`
- URL でのセッション指定(`…Action.do;jsessionid=XXX` / `;JSESSIONID=` / `?jsessionid=`)は**すべて不可**:
  エラー画面(`pawfa1000.jsp`)が返り、新しい JSESSIONID が発行される
- → サーバ側で作ったログイン済みセッションをスマホのブラウザに渡す手段はない。
  「自動遷移した実ブラウザの画面をそのまま見せる(noVNC)」方式が必要
- JS側のタイマー: `paw_common.js` の `startInitTimer()` は空実装。ログイン画面だけ `gTimerValue=300`(5分)。
  サーバ側のセッションタイムアウトは匿名セッションで実測(結果は下記)

## 利用案内(規約に相当する文書)の確認結果

- サイト内に「利用規約」ページは無い。フッターの「都立公園のスポーツ施設 利用案内」
  (https://www.kensetsu.metro.tokyo.lg.jp/documents/d/kensetsu/080601suporekuriyouannai 、PDF 18ページ)が
  利用条件を定める文書。「ご利用ガイド」(`pawcc1000.jsp`)は対応ブラウザと手続きの説明のみ
- **自動操作・プログラム利用・ボットを明示的に禁じる記述は無い**(「自動」「プログラム」「ボット」「不正」は0件)
- 関係しうる条項(§5 システム利用にあたっての注意事項):
  - パスワードは第三者に教えない。利用者登録は本人が管理し、第三者との貸し借りをしない
  - 予約者本人が利用する予定の予約以外を申し込まない(予約・利用状況により登録取消・利用停止あり)
  - 一操作での予約件数は2件まで。同一時間の複数予約は不可
- ペナルティ(§4): テニスは利用日の4日前までにキャンセル。以後は直前キャンセル1点、無断キャンセル2点。
  累積2点で30日、3点で60日、4点で1年の利用停止。ポイントは1年で失効
- 空き施設予約の受付期間: 利用前月22日 0:00 〜 利用当日の利用開始時刻(先着順)
- 対応ブラウザ: Chrome / Firefox / Edge / Safari(macOS) / Chrome for Android / iOS Safari の最新版

## 画面ID(追加)

| 画面 | JSP |
|---|---|
| 空き状況(施設ごと) | `prwrc2000.jsp` |
| ご利用ガイド | `pawcc1000.jsp` |
| サイトマップ | `pawag1000.jsp` |
| エラー画面 | `pawfa1000.jsp` |

## セッション寿命の実測結果(2026-09-03、匿名セッション。ログイン済みも同じサーバ設定と推定)

作成直後に1回叩いて有効を確認した匿名セッションを、放置時間ごとに3本ずつ用意し、放置後に1回だけ週JSONを取得。
切れた場合はエラー画面(`pawfa1000.jsp`)が返る(= セッション未認識時と同じ応答)。

| 放置時間 | 有効 / 3本 |
|---|---|
| 5分 | 3 |
| 10分 | 3 |
| 15分 | 1 |
| 20分(実測21分) | 1 |
| 30分 | 0 |

- **10分以内なら確実に有効、15分を超えると半分以上が切れ、30分では全滅**。サーバ側のタイムアウトは
  15分前後(期限切れ掃除のタイミングでばらつく)とみるのが妥当
- 設計上の扱い: **セッションの安全な寿命は10分**。フェーズ2の自動遷移(30〜60秒)には十分だが、
  noVNC 表示後に人間が放置すると切れるので、待機画面に「表示後は数分以内に確定」の注意を出す
- JSESSIONID の末尾(ノード識別子)は常に `c056_web_instance` の1種類で、複数サーバの差ではない
- 測定スクリプトは Claude のスクラッチ領域にあり、リポジトリには含めていない(必要なら
  「index.jsp → 検索POST → 週JSON」の3リクエストで再現できる)

## 予約フローの実機確認結果(2026-09-03、explore-flow.mjs で本人ログインのうえ確認)

亀戸中央公園 9/9 15時(空き4面)で、「予約」ボタンの次の画面まで進めて停止(確定は押していない)。

### 画面遷移(ログイン後)

1. ホーム(`pawab2000.jsp`)。ログイン直後に **「東京都からのお知らせ」モーダル(`#modal-news`)が出ることがある**
   (2回目の実行で出現。1回目は出なかった)。自動操作ではこれを閉じてから検索フォームを触る
2. 検索 → 空き状況(`prwrc2000.jsp`)。ログイン時はセルの onclick が `setReserv(...)` になり、
   「予約」ボタン(`button#btn-go`, `checkSelect(form1, gRsvWOpeReservedApplyAction)`)と「選択解除」(`akireset`)が描画される
3. セルクリック → Ajax で「選択中」(`S_=1`, `form1.selectSize=1`)。**この時点で他のセッションから見た空き面数は変わらない(仮押さえではない)**
4. 「予約」→ `POST rsvWOpeReservedApplyAction.do` → **予約内容確認画面(`prwea1000.jsp`、タイトルは「予約内容一覧画面」)**。
   **この画面に到達しても空き面数は変わらない(仮押さえではない)**。ログアウトすれば選択は消える
5. 予約内容確認画面が**最後の画面**。ここで「予約」を押すと予約が成立する(次の画面は完了画面と推定。未確認)

### 予約内容確認画面(`prwea1000.jsp`)の構造

- 表示: 公園名・利用日・利用時間・施設(テニス（人工芝）)・利用面数(1面)
- 入力(必須): **種目** `select#purpose0[name=purpose]`(初期値でテニス（人工芝）が選択済み)、
  **利用人数** `input#peoples0[name=applyNum]`(半角数字、`MaxApplyNum=9999`)
- ボタン: **予約** `button#btn-go` → `checkTextValue(form1, gRsvWInstRsvApplyAction, '1', event)`、
  **キャンセル** → `rsvreset(form1, gRsvWOpeReservedApplyBackAction)`(confirm「予約申込処理を中止します。よろしいですか？」)
- 「予約」の処理(`js/prwea1000.js`): 入力検証 → `showConfirm("予約申込処理を行います。よろしいですか？")` →
  **reCAPTCHA v3** `grecaptcha.execute(siteKey, {action:'webRsv'})` でトークンを hidden `recaptchaToken` に入れる →
  `POST /web/rsvWInstRsvApplyAction.do`(form1 一式。`insIRsvJKey` という画面ごとのトークン付き)
- **reCAPTCHA はこの画面で有効(`gRecaptchaActive = true`)**。v3(見えない方式)なので画面右下にバッジが出るだけで、
  人間がチェックや画像選択をする工程は無い。人間の操作は「人数を入れて『予約』→ 確認ダイアログでOK」
- hidden: `displayNo=prwea1000`, `stimeZoneNo/etimeZoneNo=40`(時間帯), `ppsdCd=1000`, `ppsCd=1030`, `field=1面`,
  `selectRsvDetailNo=0`, `insIRsvJKey`(128桁)
- エラーメッセージ定義: 一度に予約できるのは2件まで(e412250)、人数は半角数字(e410200)、収容人数超過(e410190)

### フェーズ2 設計への反映

- **自動遷移の止めどころ = 予約内容確認画面**。ここまで(ログイン→検索→セル選択→「予約」)を自動化し、
  種目(既定で選択済み)と人数の入力までは自動で埋めてよい。**「予約」ボタンと確認ダイアログのOKは人間**
- reCAPTCHA v3 は実ブラウザで人間がボタンを押したときにサイトのJSが自動で動く。回避・偽装は一切しない
- 選択〜確認画面到達は仮押さえにならないので、人間が確定しなければ他の利用者に影響しない。
  ただしセッションは10分で切れるので、noVNC 表示後は速やかに操作してもらう

## 通しテストの結果(2026-09-03、explore-flow.mjs --through。Playwright が「予約」を押した)

亀戸中央公園 9/17 15時(空き4面)で、予約内容確認画面の「予約」クリックと確認ダイアログ OK をスクリプトが行った。

- **予約は成立した**。遷移先は **施設予約完了画面(`prwec1000.jsp`)**。本文に「以下の内容で予約しました。」、
  予約番号(10桁)、時間、施設、種目、利用人数、利用料金(2時間1面 2,600円)が表示され、
  「オンライン支払いへ」(`gRsvCreditInitListAction`)と「ホームへ」のボタンがある
- **reCAPTCHA v3 は Playwright 制御の headful Chromium からのクリックでも通った**(チャレンジ表示なし、エラーなし)。
  ログイン → 検索 → 選択 → 予約 → 完了まで約40秒(ログイン後の自動部分は約20秒)
- 完了後、他セッションから見た空き面数は 4 → 3 に減った(予約成立の裏付け)
- 予約の確認・取消画面(`prwha1000.jsp`)の各行「キャンセル」は `rsvcancel(form1, gRsvWCancelRsvAction, 行index)` で、
  confirm「選択した施設予約申込みをキャンセルしますか？」→ `POST rsvWCancelRsvAction.do`。
  **Playwright のダイアログリスナーが confirm を自動で閉じると人間がキャンセルできなくなる**ので、
  人間に画面を渡すときはダイアログの扱いに注意(explore-flow.mjs では「予約申込」以外の confirm をキャンセル扱いにしていたため、
  テスト予約の取消は通常のブラウザから行った)

## 重要: データセンター IP では reCAPTCHA v2(チェックボックス)が発動する(2026-09-03)

- ローカル(自宅回線)からのヘッドレス Playwright: 予約内容確認画面(prwea1000)は reCAPTCHA v3(バッジのみ、
  チェックボックスは display:none)で、「予約」まで自動で通り予約成立(STEP 2・STEP 5)
- **GitHub Actions(データセンター IP)からの同一コード: 予約内容確認画面に「チェックを入れてから『予約』ボタンを
  クリックしてください」が現れ、目に見える reCAPTCHA v2 チェックボックスが要求された**(予約は不成立)。
  reCAPTCHA v3 のスコアが IP 由来で下がり、v2 チャレンジにフォールバックしたとみられる
- 影響: **GitHub Actions / Cloud Run など DC IP からの完全自動予約は成立しない**。住宅 IP からの実行が必要。
  対策候補: (a) 住宅回線の self-hosted runner / ユーザーの Mac で実行、(b) 半自動(枠選択まで自動、v2 チェックだけ人間)
- 処理経路(ログイン→検索→枠選択→確認画面→結果の LINE 通知)は Actions 上でも正しく動作した。詰まりは reCAPTCHA のみ

## 検証やり直し: DC IP からの reCAPTCHA は v3 通過が大半(2026-09-03、dry-run 判定コードで計測)

先の「6/6 で v2」は誤り(集計ミス)。1件ずつ確実に計測し直した実データ:

| 実行 | reCAPTCHA |
|---|---|
| 本番(dry_run=false, STEP8) | v2 チャレンジ(要チェック)→ 予約失敗 |
| dry-run(判定コード, 1件) | v2 チャレンジ |
| dry-run 1件ずつ ×3(1回目のまとまり) | v3 のみ ×3 |
| dry-run 1件ずつ ×6(確認) | v3 のみ ×6 |

- 合計 **11回中 v3が9回・v2が2回**(v2 は約18%)。しかも v2 の2回は早い時間帯に集中し、以降の9回は連続で v3。
  GitHub Actions の共有 IP のスコアや初回コンテナ状態に左右される可能性がある
- 結論の訂正: **DC IP でも大半は v3 で完全自動が成立する**。ただし時々 v2 が出て、その回は自動確定できない
- 設計の含意: GitHub Actions での完全自動を主経路にし、**v2 が出た回だけ「サイトで手動」に切り替える**構成が現実的
  (reserve.ts は reCAPTCHA の JS を触らない。v2 が出たら送信せず rejected 相当で人間に委ねる)。
  noVNC は「v2 の回もスマホで完結させたい」場合のみ追加する重い選択肢

## 人間らしい操作版の検証(2026-09-03 夜、Actions dry-run 1件ずつ8回)

reserve.ts をマウス移動・1文字ずつ入力・操作間の小休止を入れる形にした(トークン・ブラウザの正体は偽装しない)。

| 回 | reCAPTCHA | 所要 |
|---|---|---|
| 1〜7 | **v3のみ ×7** | 59〜89秒(機械操作版は約46秒) |
| 8 | 判定不能(ログイン直後にサイトのホーム画面 Ajax が失敗し、読み直しでログイン状態に戻れず中断。reCAPTCHA とは無関係) | - |

- 機械操作版の後半9回と合わせ、**直近16回連続で v3(チェック不要)**。v2 が出たのは当日早い時間の2回のみ
- 人間らしい操作の代償は約20〜40秒の遅延。v2 抑止効果は「少なくとも悪化していない」以上は現時点で言えない(v2 が元々まれ)
- 8回目の失敗を受け、ホーム読み直しを `index.jsp` の直接 GET からサイトの「ホーム」操作(`gRsvWOpeHomeAction` へ form1 を POST)に変更
- 「データ通信を正しく行うことができませんでした」の alert はログイン直後のホーム画面で頻出(お気に入り等の Ajax 失敗)。
  公園の選択肢が出ないケースの前兆になっている


## 決定的な発見: v2 チェックボックスは「予約」を押した後に出る(2026-09-03 夜、Actions 本番実行 ×2)

人間らしい操作版で Actions から実予約を2回試みた(いずれも修正後のコード)。結果は **2回とも不成立**。

- 流れ: 予約内容確認画面(この時点では v3 バッジのみ、チェックボックス無し)→「予約」クリック → 確認ダイアログ OK
  → サイトの JS が v3 トークンを取って送信 → **サーバーが同じ予約内容確認画面(prwea1000)を再描画し、
  「チェックを入れてから『予約』ボタンをクリックしてください」と v2 チェックボックスを表示**
- つまり **v2 は v3 のスコアが低いと判定された「送信後」に初めて出る**。送信前の画面を見る dry-run では判定できない。
  → 先に記録した「dry-run 19回中 v3 17回」は **実予約の成功率を意味しない**(誤った指標だった)
- 実予約の成績: **Actions(DC IP)0/3**(STEP 8 + 本日2回。人間らしい操作でも同じ)、**Mac(自宅回線)1/1**
- 結論: **DC IP からの完全自動予約は(人間らしい操作にしても)成立しない**。成立するのは住宅 IP からの実行のみ。
  DC IP を使うなら、送信後に出る v2 を人間が解く半自動(noVNC 等)が必要
- 補足: ログイン直後の「データ通信を正しく行うことができませんでした」でログイン画面に戻るケースは
  一時エラーとして再試行するよう修正(以前は auth_error と誤分類し、LINE に「ログインできませんでした」を誤送信)
- 補足: Actions の artifact が毎回空だったのは、`.debug/` が隠しディレクトリで upload-artifact に除外されていたため。`debug-out/` に変更

## 高速経路(HTTP → ブラウザ引き渡し)の実測(2026-09-03 夜、ローカル dry-run)

`booking/src/site-http.ts` で HTTP のみでログイン〜枠選択(6リクエスト)を行い、Cookie とフォーム値をブラウザに移植して
予約内容確認画面への POST だけをブラウザで行う方式。

| 区間 | 所要 |
|---|---|
| HTTP: index → ログイン画面 → ログイン → 検索 → 週JSON → セル選択 | 約20秒(週JSON だけで 6.6秒。サイトの応答が支配的) |
| ブラウザ: 起動 → Cookie 移植 → 確認画面 POST → 人数入力 | 約15秒(うち POST 完了まで 12.8秒) |

- 全ブラウザ方式(39〜60秒)より短縮。以前ローカルで観測した v3 のみの状態は変わらず(DC IP では送信後に v2 が出る前提)
- 予約内容確認画面への POST は、about:blank に置いたフォーム(accept-charset=Shift_JIS、週表示画面の hidden 一式 + applyFlg=1)を submit するだけで通る
  (JSESSIONID は SameSite=None なのでクロスサイト POST でも送られる)
- 利用者番号の形式が不正だとログイン POST は 302 を返す(通常は 200)。ブラウザ側は「利用者番号は半角数字で入力して下さい。」の alert で遷移しない
- 今後の短縮余地: ブラウザ起動(約5秒)を HTTP 区間と並行させる

## Cloud Run 上の高速経路(ブラウザ内 fetch 版)の実測(2026-09-03 夜)

- Node 側 HTTP → ブラウザへ Cookie 移植の方式は、Cloud Run 上では予約内容確認画面への POST が
  「システム異常が発生しました」(週表示画面に戻され selectSize=0)で失敗した(ローカルでは成功)。
  Node の fetch とブラウザの通信が別の出口(IP)になり、サイトの LB がセッションを別ノードに振ったとみられる
- 対策: `src/site-inpage.ts`。トップページを開いたブラウザの中で fetch によりログイン〜枠選択を行い、DOM に作ったフォームで
  確認画面へ POST する(通信主体をブラウザ1つに統一)。Cloud Run 上で **署名URL → 予約者選択 → 確認画面(人数入力済み)まで 38秒**
  (内訳: ブラウザ起動+トップ表示 約8秒、fetch 6回 約21秒、確認画面 POST 約5秒)。noVNC の WebSocket 橋渡しは RFB 3.8 の応答で確認
- Cloud Run の URL で `/healthz` は Google 側が 404 を返す(コンテナに届かない)。`/warmup` は届く

# キャンセル機能の事前調査: 取消導線の reCAPTCHA 有無 (2026-09-06 Chrome DevTools、利用者Aでログイン)

予約のキャンセル機能を作るための事前調査。静的解析のあと、**テスト用に取った予約(9/18 17:00 大島小松川)を実際にキャンセルして応答画面まで確認した**(下記「実キャンセルの結果」)。

## 結論

- 予約の確認・取消画面(`prwha1000.jsp`)と、その「キャンセル」ボタンの処理には **reCAPTCHA は組み込まれていない**
  - ページ内に `gRecaptchaActive` / `gRecaptchaSiteKey` / `grecaptcha` のいずれも定義されていない
  - reCAPTCHA の script タグ(`www.google.com/recaptcha`, `gstatic`)の読み込み無し。ネットワーク上も Google への通信無し
  - hidden `recaptchaToken` が form1 に無い(= サーバー側が検証するトークンを送る手段自体が無い)
  - HTML 全体に "recaptcha" という文字列が 0 件
  - 読み込む JS は `paw_*`(共通)と `prwha1000.js` のみ。共通 JS(`paw_doaction.js` / `paw_common.js` / `paw_doajax.js` / `paw_l100.js`)にも recaptcha 無し
- 比較: 予約確定画面(`prwea1000.jsp`)は `gRecaptchaActive = true` で `grecaptcha.execute(..., {action:'webRsv'})` を呼ぶ。ログイン画面は `gRecaptchaActive = false`(無効のまま)
- 「キャンセル」の処理(`js/prwha1000.js` の `rsvcancel`)は次の順で、全てブラウザ内の同期処理:
  1. `penalty == 1` のとき、利用日が今日+`penaltydayN`(=3)日以内なら confirm `e430100`
     「選択した施設予約申込みのキャンセルを行った場合、ペナルティが付与されますが、よろしいですか？」、
     それ以外は confirm `e410080`「選択した施設予約申込みをキャンセルしますか？」
  2. `selectCancel[N] = "1"`(1件だけのときは `selectCancel` が単独要素になるので `.length` が undefined の分岐あり)
  3. `pageNo = cancelPageNo` にして `doAction(form1, gRsvWCancelRsvAction)` = `POST /web/rsvWCancelRsvAction.do`(素の `form.submit()`)
- したがって HTTP 直叩き(フェーズ1.5 の `worker/src/site.ts` 方式)でも、Playwright でもキャンセルは技術的に可能。
  取消の POST 後は確認画面を挟まず **即時に取消完了画面** になる(下記)

## 取消画面(`prwha1000.jsp`)の hidden 一覧(2026-09-06 時点、予約2件)

`useday0, stime0, penaltyday0, selectCancel, useday1, stime1, penaltyday1, displayNo, e410080, e430100, pageNo, cancelPageNo, procType, delIRsvJKey, selectIndex`

- `delIRsvJKey` は 128 桁(予約確定の `insIRsvJKey` と同じ形式の画面トークン)。キャンセル POST にはこれが form1 一式として付く
- form の既定 action は `index.jsp`、method POST。実際の送信先は `doAction` が差し替える
- `penalty` は 1(ペナルティ制度が有効)。テニスは利用日の 4 日前までキャンセル可能(§4)、`penaltyday` は 3
- `js/prwhb1000.js` も存在するが、これは年月で絞る一覧(`gRsvWGetRsvDataListAction`)用で取消完了画面ではない。recaptcha 無し

## 調査時の注意

- Chrome DevTools MCP でナビの「予約 ⏷」メニューのクリックが安全判定で止められた。折りたたみ内の
  「予約の確認」リンク(`doAction(form1, gRsvWGetCancelRsvDataAction)`)を直接 click() すれば一覧に進める
- ログインはパスワードを本人が入力(自動化ツールからは入れない)。MCP サーバーが再接続すると Chrome が再起動しログイン状態が消える

## 実キャンセルの結果(2026-09-06、9/18 17:00〜19:00 大島小松川 テニス(人工芝) をテスト用に予約して取消)

- 一覧画面で行0の「キャンセル」→ confirm「選択した施設予約申込みをキャンセルしますか？」OK → **`POST /web/rsvWCancelRsvAction.do` が 200 で予約取消完了画面(`prwga4000.jsp`)を返す**。
  途中の確認画面は無い(1 POST で取消が確定する)。所要は通常の画面遷移1回分
- 完了画面の本文は「予約取消完了」「予約の取消が完了しました。」、ボタンは「予約の確認へ」(`gRsvWGetCancelRsvDataAction`)のみ。
  予約番号や取消した内容の再表示は無い。hidden は `displayNo=prwga4000`, `procType` のみ
- 完了画面にも reCAPTCHA 無し(script・変数・文字列ともに 0 件)。取消の POST/応答のどこにも Google への通信は無かった
- 取消後に「予約の確認」を開くと、該当行が一覧から消え、残り2件(9/24・9/25)だけになった
- 送信した body(`application/x-www-form-urlencoded`、Shift_JIS で URL エンコード)。一覧画面の form1 一式をそのまま送る形:

  ```
  useday0=20260918&stime0=1700&penaltyday0=3&selectCancel=1
  &useday1=20260924&stime1=900&penaltyday1=3&selectCancel=
  &useday2=20260925&stime2=900&penaltyday2=3&selectCancel=
  &displayNo=prwha1000&e410080=<確認文言 SJIS>&e430100=<ペナルティ確認文言 SJIS>
  &pageNo=1&cancelPageNo=1&procType=1&delIRsvJKey=<128桁>&selectIndex=-1
  ```

  - 取消対象は **`selectCancel` の位置**(N番目の値が `1`)で指定する。予約番号は送らない。行は全件分送る(対象外は空)
  - `delIRsvJKey` は一覧画面の表示ごとに変わる 128 桁のトークンで、**一覧を取得した同じセッションで送る必要がある**(予約確定の `insIRsvJKey` と同じ扱い)
  - 予約番号は一覧 HTML の詳細モーダル(`#rsvDetailN`)から取れるので、「利用者が LINE で選んだ予約番号 → 一覧の行 index」に変換してから送る
  - `e410080` / `e430100` は確認文言の hidden。サーバーが値を使うかは不明だが、form1 一式として送れば問題ない

### 実装への示唆

- **ブラウザ不要**。フェーズ1.5 の Worker(`worker/src/site.ts`)の「ログイン → `rsvWGetCancelRsvDataAction.do` で一覧取得」に、
  「行 index を決めて form1 一式 + `selectCancel[N]=1` を `rsvWCancelRsvAction.do` に POST → 応答が `prwga4000.jsp` なら成功」を足すだけで成立する
- 成功判定は応答 HTML の `<!-- prwga4000.jsp -->` コメント(または本文「予約の取消が完了しました。」)。失敗時は一覧(`prwha1000.jsp`)や
  エラー画面に戻ると推定(未確認)。応答が完了画面でなければ「取消できていない可能性」として人間に確認を促す
- 取消は取り消せない操作なので、LINE 側は「候補を提示 → 本人が予約番号を明示して確定」の 2 段階にし、一覧を再取得して
  対象行が **同じ日付・時刻・公園** であることを送信直前に照合する(index は一覧の並びで変わる)
- ペナルティ: 利用日が 3 日以内の取消はペナルティ対象(confirm 文言 `e430100` が出る条件と同じ)。ボットでは同じ判定を自前で行い、
  対象なら「ペナルティが付きます」と警告してから確定させる

## 「予約」を押して確認画面(prwea1000)のままでも、予約は成立していることがある(2026-09-13 21:32、自宅 Pi)

- 流れ: 高速経路で予約内容確認画面 → 「予約」→ 確認ダイアログ OK → **約 8 秒後に遷移完了したが、画面は同じ確認画面(prwea1000)**。
  エラー文・alert・reCAPTCHA のチェックボックスいずれも無し(HTML に g-recaptcha が 0 件。人数 2 は入力済みのまま、上部に loading 画像)
- 当時の回線は不安定(直後 21:33:43 に Cloudflare Tunnel が切断、〜21:37)。サイトの応答も遅かった(枠選択まで 19 秒)
- 従来コードはこれを `error: 完了画面に到達しませんでした` と判定したが、**利用者が「よやく」で確認すると 9/21 19:00 亀戸中央の予約が入っていた**(都からの完了メールも届いた)
- 推定: 予約の POST はサーバーに届いて成立し、応答(完了画面)が回線の乱れで届かないか、ブラウザ側が確認画面の再描画を先に見た。
  どちらにせよ **画面遷移だけで成否を決めてはいけない**
- 対策(reserve.ts `verifyByList`): 完了画面に到達しなかったとき・「予約」押下後の例外時は、同じログイン済みブラウザで
  `form1.action = /web/rsvWGetCancelRsvDataAction.do` を submit して予約の確認一覧(prwha1000)を開き、日付・開始時刻・公園が一致する行があれば
  `success`(予約番号は一覧から。`verifiedByList: true`)。無ければ従来どおりの判定

---

# フェーズ5 テニスベア(www.tennisbear.net)の API 調査(2026-09-17、ブラウザで本人ログインのうえ確認)

都の予約サイトとは別のサービス。Nuxt の SPA で、画面は JSON API を叩いて描いている。**HTML 解析・Shift_JIS・reCAPTCHA いずれも不要**。

| 項目 | 内容 |
|---|---|
| ログイン | `POST /api/v3/auth/login/email` に JSON `{ email, password }` → `{ user, token: { accessToken } }`。以後 `Authorization: Bearer <accessToken>` |
| 今後の予定 | `GET /api/v3/events/me/future` → イベントの**配列が直接**返る(主催・参加が混ざる)。過去分は `/api/v3/events/me/past` |
| 使わない | `GET /api/v3/events/participating-event-in-progress` は「開催中」用(予定があっても空)。`/my-page/reserved-court` はテニスベア経由のコート予約で今回は対象外 |
| マイページ | `/my-page/organized-and-participated-event`(`/my-page/participated-event` は 500) |
| トークン | cookie の有効期間 94,608,000 秒(約 3 年)。パスワードでなくトークンを預ける案は失効時に手作業が要るため不採用 |
| reCAPTCHA | 無し。ログイン画面の `google.com/recaptcha/api2/aframe` は広告スクリプトが埋める非表示 iframe で認証とは無関係 |

1 件の主なフィールド(実測):

| フィールド | 例 | Worker での扱い(`worker/src/tennisbear.ts`) |
|---|---|---|
| `id` | `1621297` | 文字列にして保持(イベント URL `/event/<id>`) |
| `eventTitle` | `ストローク多め練` | 行の見出し(`🐻 ` を付ける) |
| `startDatetimeString` | `2026-09-22T19:00:00.000+09:00` | 末尾 `+09:00` なら先頭 10 文字を日付、11〜16 文字目を開始時刻に。別表記なら Date で JST に直す |
| `datetimeForDisplay` | `9/22(火祝) 19:00-21:00` | **終了時刻はここからしか取れない**。`9:00` のように 1 桁で来るので `HH:MM` に 0 埋め(都と桁を揃えないと日付順がずれる) |
| `place.name` | `亀戸中央公園テニスコート` | 行の 2 段目 |
| `myInfo.isOrganizer` | `true`/`false` | `organizer` として保持(表示には使わない) |
| `overCard` | `{ text: "キャンセル待ち", colorType: "tagGreen" }` / `null` | 本人の参加状態。マイページ「予定(主催・参加イベント一覧)」のステータス列はこの `text` をそのまま表示(公開 JS の一覧部品 `showStatusCol` → `event.overCard.text`。`colorType` はサイト側の色分けで `tagOrange`(白太字で強調)/ `tagGreen`・`tagBlue`(チップ)/ その他(グレー)。2026-10-02 に本人のデータで実測: **キャンセル待ち = `tagGreen`**、普通に参加している予定・自分が主催の予定 = `null`。履歴 `/events/me/past` では **開催済み = `bearSecondWhiteGrey`、中止 = `tagDarkGray`**。JS には `tagOrange` を「申込中」扱いで白太字にする判定があり、承認が要るイベントに申し込んだ状態と推測(文言は未確認))。未ログインの検索 API では全件 `null`。`tbStatus`/`tbStatusType` として保持し、文言があれば「よやく」に出す。`myInfo` の実物は `{ isBookMarked, isEvaluated, isReviewRequesting, eventMemo, isOrganizer, isSubOrganizer, isForcedParticipated, isOrganizerIsFriend }`(参加状態は入っていない) |

注意: 非公開の内部 API なので予告なく形が変わりうる。Worker は 1 件の形が崩れていてもその件だけ飛ばし、配列以外が返ったときだけ失敗扱いにする(都の予約の表示は壊さない)。
利用規約は 2026-09-17 に本人が確認し、自動アクセスの禁止条項は無かった。

---

# フェーズ10 テニスベアのイベント検索 API の調査(2026-09-26、Chrome DevTools で確認)

「イベント・大会」の一覧と、イベント詳細ページの裏側。**どれも認証不要**(Bearer を付けなくても 200)。

| 項目 | 内容 |
|---|---|
| 一覧 | `PUT /api/v3/events/search/for-web?limit=40&offset=0`。本文(JSON)が検索条件。並びは「おすすめ」(pickupPriorityNumber=10)→ 開始日時順。画面は下までスクロールで offset を 40 ずつ足す(0 件で終わり)。地図用に同じ条件で limit=200 も別に取る。limit は 1000 まで通った |
| 件数 | `PUT /api/v3/events/search/for-web/count-all`(同じ本文)→ 数字だけ |
| 大会タブ | `PUT /api/v3/events/search/tournaments/for-web`、ランキングは `…/ranking-tournaments/for-web` |
| 絞り込みメニュー | `GET /api/v3/search-menus?regionCode=r030&haveAvailablePlace=true&pickleballFlg=false` → 都道府県 → エリア → コート(place.code)の木。`prefectureCode=pref13` でも可 |
| 台帳 | `GET /api/v3/regions`(r030=関東)、`/api/v3/prefectures`(pref13=東京都)、`/api/v3/levels`(1〜9。4=初中級) |
| 詳細 | `GET /api/v3/events/{id}/detail-page`(閲覧数 viewedCount を +1 する)/ `…/detail-page-no-add-view`(増やさない)。**料金(priceOverview)はここでしか取れない**。ログイン時だけ myInfo が入る(項目数は同じ 105) |
| 詳細ページ | `/event/{id}/info` は SSR で、この detail-page の結果を HTML に埋めて返す(ブラウザからの API 呼び出しは無い) |
| 書き込み系(使わない) | `PUT /api/v3/events/{id}/apply`(本文 eventInputFormUserAnswerList / message / stripeCreditCardToken。3DS が要ることがある)、`/cancel`、`/on-waiting-list`、`/toggle-bookmark` など。Bearer 必須 |

検索条件の本文の主な項目(空の項目は省略してもよい。`{"regionCodeList":["r030"]}` だけでも動いた):

| 項目 | 値の例 |
|---|---|
| 場所 | `regionCodeList` `["r030"]` / `prefectureCodeList` `["pref13"]` / `placeCodeList` `["0100010009"]` / `areaCodeList` |
| 日 | `dateList` `["2026-10-03"]`、曜日 `satFlg` `sunFlg` `holidayFlg` … |
| 時間帯 | `timePeriodTypeList` `["PERIOD_18_20"]`(`PERIOD_06_08` 〜 `PERIOD_22_24` の 2 時間刻み 9 種) |
| 状態 | `isOpen`(募集中のみ)、`tennisOnlyFlg`(ピックル等を除く) |
| レベル | `levelList` `[4]` = 募集レベルの範囲に 4 を含む(Lv.1〜9 のような幅広いものも入る) |
| 種目(大会のみ) | `tournamentTypeList` `["MEN_SINGLES","LADY_DOUBLES","MIX_DOUBLES","MEN_TEAM_MATCH", …]` |
| こだわり | `indoorFlg`、コート面 `courtTypeOmniFlg` など、`priceUpperLimit`、`fullSoonFlg`、主催者が友達/同年代/同性/同レベルのフラグ |

一覧の 1 件は フェーズ5 の `/events/me/future` と同じ形(`normalizeEvent` がそのまま使える)。加えて `isFull` `callOff` `pickupPriorityNumber` `minLevel/maxLevel` `nowParticipantsNumber` がある。**料金は無い**。
主催者は `organizer: { id, name, imageUrl, myInfo: { isFriend } }`(2026-09-27 に 79 件で確認。全件に name と imageUrl が入り、自分でアイコンを登録していない人は `…/default/user/ic_faceicon_15@3x.png`)。画像は `d2pe1b7tquzekz.cloudfront.net` で 186〜1000px 四方の jpeg/png(LINE の image 部品の上限 1024px 以内)。一部は `content-type: application/octet-stream` で返る。団体主催の 26 件には `circle: { id, name, imageUrl, lookingForMembers, memberCount, … }` も付く(名前は最長 36 字)。カードには載せない(2026-09-27 に一度載せて本人判断で外した)。サイトの詳細ページでは団体名がイベント名の上に「サークルメンバー以外も参加可能」と共に出る。

イベントの登録日時は API に無い。ID は連番なので、Web アーカイブの一覧ページ(9/11・9/19・9/23)とサイトマップの最新 ID から 1 日あたり約 1,900 増えると分かった(登録日の逆算に使える。誤差 ±1 日)。
6 コート・土日祝・テニス・Lv.4 の 115 件で見ると、**開催の 3〜5 週間前に登録されるものが大半**、**満員になるのは開催前の 1 週間が主**(今週末 88%、1 週間後 42%、2 週間後 14%)。
`robots.txt` は不明なボット向けに `Disallow: /api/`。利用規約は 2026-09-17 に本人が確認済み(自動アクセスの禁止条項なし)。この Worker は週 2 回 + 手動の「いべんと」だけで、詳細は閲覧数を増やさない方を叩く。

対象 6 コートの place.code: 大横川親水公園テニスコート `0100140006`(墨田区営)、錦糸公園テニスコート `0100140003`(墨田区営)、猿江恩賜公園 `0100010008`、亀戸中央公園 `0100010009`、大島小松川公園Ａ `0100010020`(都営)、荒川・砂町庭球場 `0100130006`(江東区営)。名前の似た別施設(亀戸庭球場 `0100130004`、GODAI 亀戸 `1100450001`、TOPインドアステージ亀戸)は対象外。

---

# 追加調査: 「空き状況画面(日付順)」の一覧 Ajax と、一覧からの予約導線 (2026-11-08 深夜、公開ページと JS の静的解析 + 匿名 HTTP で計測。予約は押していない)

目的: 自動予約の勝率をさらに上げる手が都サイト側に残っていないかの調査。結論は 2 つ。

## 1. 空き照会を 5〜10 秒 → 1〜2 秒にできる見込み: `rsvWOpeUnreservedSearchAjaxAction.do`

トップの「こだわり検索」→「空き状況画面(日付順)」(`prwrc1000.jsp`。中身は `prwre1000.jsp`、一覧の描画は `js/prwrf1000.js`)が使う JSON API。
**空いている枠だけ**を日付順に返す(週表示の JSON は 7 日 × 全セルを返すので重い)。

- 前提: `GET /web/index.jsp` で Cookie を取るだけでよい(検索 POST は不要。Cookie 無しはエラー画面 `pawfa1000.jsp`)
- `POST /web/rsvWOpeUnreservedSearchAjaxAction.do`
  `displayNo=prwre1000` `daystart=YYYY-MM-DD` `days=28` `date=3` `offset=0` `limit=200` `selectPpsClPpscd=1000_1030`
  `selectAreaBcd=<公園コード>`(`0` で全公園) `selectIcd=0` `dayofweekClearFlg=1` `timezoneClearFlg=1`
  (画面の `formData` は `days:7, limit:5` で「もっと見る」で `offset` を進める。`days=60` でも返るのは予約できる期間まで = 翌月末)
- 応答 `{ all, next, hitcnt, results[] }`。`results[]` の主な項目:
  `useYmd`(20261109) `bcd`(公園コード) `bcdNm` `icd`(施設コード) `icdNm`(テニス（人工芝）) `sTime`/`eTime`(1100/1300)
  `fieldCnt`(空き面数) `tZoneNo` `mediaFlg`(3 = 予約ボタンあり、2 = 予約不可「-」) `penaltyday`(3)
  **連続した空きは 1 レコードにまとまる**: `timeZoneNos='20|30'` `sTimeZones='1100|1300'` `eTimeZones='1300|1500'`(面数はその並びで共通)。
  同じ日時で面数が違う塊は別レコード(例 11/13: `1100|1300` ×1 面 と `1300` ×3 面 → 13:00 は計 4 面)。
  → **`sTimeZones` を `|` で分けて `fieldCnt` を足し合わせると、週 JSON の `alt=空き` の `rsvNum` と完全に一致した**(猿江 11/9〜11/14 で検証)
- 所要(Pi から、2026-11-08 02:00): トップ 0.18 秒、**1 公園 28 日分 0.3〜0.4 秒**(週 JSON は 1 週 5.6 秒 × 4 週)。
  全公園(`selectAreaBcd=0`)は 557 件・4.7 秒(Mac)で、公園ごとに取る方が速い
- **同じセッションで同時に投げると週 JSON と同じく 0 バイト(`application/octet-stream`)**になる。公園ごとに別セッションにするか、1 本ずつ順に(4 公園で 1.5 秒)
- 未確認: **当日の枠が一覧に出るか**(02:00 時点では全公園とも当日の空きが無く判定できず。週 JSON でも当日は全部予約あり)。
  自動予約の対象は +4 日以降なので通常は関係ないが、「追加枠」は当日もあり得るので、当日の空きがある時間帯に `days=1` で確かめること
- 未確認: 「セッション未認識のまま 200」の症状がこの API でも出るか(週 JSON では公園未指定の応答になる)。`results` の `bcd` が頼んだ公園かを検証すること

## 2. 一覧から「予約」を押すと、枠選択 Ajax を飛ばして確認画面に行く(`doReserved`、未検証)

`prwrf1000.js` の各行の「予約」ボタンは `doReserved(ymd, bcd, icd, tzone, stime, etime, ppsdcd, ppscd, ...)`:
form1 の `selectUseYmd / selectBldCd / selectInstCd / selectPpsCd / selectPpsClsCd / selectStimeZoneNo / selectEtimeZoneNo / selectStime / selectEtime /
selectEventName / selectApplyNum / fieldCnt` に値を入れ、`availableTZoneNo / availableSTime / availableETime`(連続枠の候補。`|` 区切りを分けて複数 hidden)を足し、
`displayNo = displayNoSub(prwrc1000)` にして **`POST /web/rsvWOpeReservedApplyAction.do`** → 予約内容確認画面(`prwea1000.jsp`)。
週表示の流れ(検索 → `setReserv` Ajax で選択 → `rsvWOpeReservedApplyAction`)と違い、**セッション上の「選択」を作らず form の値だけで確認画面に進む**ように見える。
通れば予約手続きの 枠選択 Ajax(3〜4.5 秒)と検索条件の先取りが不要になる。
**ログインが要るので匿名では検証できない**。確認画面までは仮押さえにならない(§画面遷移)ので、本人ログインの dry-run(確認画面に到達したら
`rsvWOpeReservedApplyBackAction` で戻る)で検証してから採用すること。`displayNo` を `prwrc1000` にしないと弾かれる可能性あり

### 検証結果(2026-11-08 02:40、Pi のコンテナから素の HTTP で本人 A ログイン。予約は押していない): **通らなかった**
- `doReserved` と同じ項目(`select*` 一式 + `availableTZoneNo/STime/ETime` + `displayNo=prwrc1000`)で `rsvWOpeReservedApplyAction.do` を叩くと、
  **HTTP 200・`content-type: text/html;charset=ISO-8859-1`・本文 0 バイト**(サーバー側の例外に見える)。試した変種はどれも同じ:
  ホームの hidden だけ / + `applyFlg=1` `selectSize=1` `displayNoFrm` / + referer・origin・accept ヘッダ / 一覧画面(`rsvWOpeUnreservedDailyAction`)を
  開いてその form の全項目(hidden + `daystart`)を足す / その前に画面と同じ引数(`days=7, limit=5`)で一覧 Ajax を呼ぶ
- 同じセッションで週表示の流れ(検索 → `setReserv` Ajax → `rsvWOpeReservedApplyAction`)は素の HTTP でも `prwea1000.jsp` に到達した(基準)。
  → 一覧からの導線は、ブラウザが「こだわり検索」(`rsvWTranceKodawariAction` → `rsvWOpeKodawariSearchAction`)経由で作るセッション状態に
  依存している可能性が高い。追うなら実ブラウザで prwrc1000 までの遷移と送信内容を DevTools で取ること。**いったん見送り**
- 副産物: 深夜 02:40 の Pi からは、素の HTTP でログイン 0.8 秒・検索 0.4 秒・枠選択 Ajax 1.6 秒・確認画面 0.9 秒(ログインから確認画面まで約 4 秒)。
  日中の高速経路(ブラウザ内 fetch)は枠選択まで 9〜16 秒なので、時間帯の差かブラウザの差かは未切り分け

## 3. 素の HTTP で枠選択まで済ませ、Cookie をブラウザに渡して確認画面だけブラウザで開く(2026-11-08 02:30、Pi のコンテナで検証。予約は押していない)

同じ時刻・同じ枠(猿江 11/30 9:00)で、今の高速経路(ブラウザ内 fetch。先起こし無し・別プロファイル)と素の HTTP を続けて計測:

| 工程 | 高速経路(ブラウザ内 fetch) | 素の HTTP(Node fetch) |
|---|---|---|
| トップ | 0.8 秒 | 0.2 秒 |
| ログイン〜枠選択 | 6.9 秒(週 JSON 込み) | ログイン 0.8 + 検索 0.5 + 枠選択 0.1 秒 |
| 確認画面 POST | 1.1 秒 | 0.9 秒 |
| **確認画面まで** | **10.0 秒** | **2.5 秒** |

- **Cookie の引き継ぎは可能**: HTTP で ログイン → 検索 → 枠選択 Ajax まで済ませた Cookie(`JSESSIONID` のほか `FJNADDSPID` `KIOSK`)を
  Playwright の `context.addCookies`(domain `kouen.sports.metro.tokyo.lg.jp`、path `/web`、secure、`JSESSIONID` は httpOnly、sameSite None)で渡し、
  ブラウザから form 送信で `rsvWOpeReservedApplyAction.do` を POST すると **`prwea1000.jsp`(予約内容確認画面)に到達**した。
  予約ボタン(`button#btn-go`)と reCAPTCHA の読み込みもあり。「キャンセル」(`rsvWOpeReservedApplyBackAction`)で戻れた。
  開始から確認画面まで **3.8 秒**(ブラウザ起動 0.1 秒を含む。先起こし済みなら同程度)
- §セッションの引き継ぎは不可 は「URL でのセッション指定」と「スマホのブラウザへ渡す」話で、同じ機械の Playwright に Cookie として渡すのは別(可能)
- 設計案「HTTP 先行方式」: ログイン・検索・枠選択(・予約一覧)を Node の fetch で行い(2〜3 秒)、Cookie を先起こし済みのブラウザに入れて
  確認画面 POST → 人数入力 → 「予約」(reCAPTCHA v3 はサイトの JS がブラウザで動く)。本番は 枠選択まで 9〜16 秒 + 確認画面 +5〜10 秒 なので、
  「予約」押下までが 15〜27 秒 → 5〜8 秒 の見込み
- 未検証のリスク: ログインをブラウザの外で済ませた状態で「予約」を押したときの reCAPTCHA v3 の点数(v2 の画像認証に回される可能性)。
  先起こし済みの持ち越しプロファイルのブラウザに Cookie を入れれば閲覧履歴は保てる。error なら今の高速経路でやり直す作りにして、本番で確かめる

### HTTP 先行方式の本番テスト(2026-11-08 02:30〜02:40、Pi のコンテナ、本人 A、猿江 11/30 9:00 = ペナルティ期間外。本人依頼)

「予約」まで押す通しテストを 3 回行い、**3 回とも reCAPTCHA v2(チェックボックス)に回され、予約は入らなかった**(一覧で未成立を確認。取消不要):
1. HTTP 先行 + 素の Chromium(自動操作の目印あり・新規プロファイル) → v2
2. HTTP 先行 + 本番と同じ起動(`launchBrowserForReserve`: AutomationControlled 無効化・`--enable-automation` 除外・持ち越しプロファイルの複製・遮断)→ v2
3. 2 + 人間らしい間合い(確認画面で 2.5 秒眺める・マウス移動・人数を 1 文字ずつ・押す前に 1.5 秒)→ v2
4. 切り分け: **今の本番経路(`reserve-cli --fast`、ブラウザ内ログイン。ただしプロファイル持ち越し無し)でも v2** → `rejected`
- つまりこの夜の時点では、方式に関係なく v2 が出た。直前 40 分に同じ IP・同じ利用者で ログイン約 10 回・「予約」押下 4 回 を行っており、
  reCAPTCHA がこの IP/利用者を疑っている可能性が高い(本番は同日 22:04 に持ち越しプロファイルで成立している)
- **判断**: HTTP 先行方式が v2 を招くかどうかは未確定(テスト環境の汚れと切り分けられない)。今夜はこれ以上押さない(本番の自動予約の点数まで下げかねない)。
  再テストするなら半日以上あけて、**1 回だけ** 方式 2 を試す(成立したら即取消)。それでも v2 なら、ログインだけブラウザ内 fetch で行い
  検索・枠選択を HTTP にする折衷(見込みは 3〜5 秒の短縮)か、見送り
- 副作用の確認: 自動予約の照会は 10 分おきに平常(所要 1 秒)。試験用のスクリプトとプロファイル複製はコンテナから削除済み
- 02:45 追試(本人依頼「今までの方式で予約できるかチェック」): **今の本番方式そのもの(`reserve()` fastInPage + 持ち越しプロファイルの複製)でも v2** → 未成立。
  この夜はどの方式でも通らない状態(IP か利用者が reCAPTCHA に疑われている)。押下は計 5 回で打ち切り。
  本番の自動予約で reCAPTCHA 拒否(rejected)が出れば失敗カードが LINE に届く仕様なので、回復の確認はそれで行う(次の空きで成立すれば回復)
- 03:00 本番ブラウザでの確認(本人依頼): 予約支援サーバーの「よやく」入口(署名付き /book)を Pi 内から叩き、**先起こし済みの本番ブラウザ(持ち越しプロファイル本体)で
  猿江 11/30 9:00 が成立**(枠選択 9.4 秒・確認画面 12.0 秒・完了 17.9 秒。reCAPTCHA v2 は出ず)。直後に取消ボットで取消し、一覧から消えたことを確認。
  → 同夜の v2 は「新しく起動した自動ブラウザ(新規・複製プロファイル)から短時間に繰り返した」ことへの反応で、本番ブラウザは影響を受けていない。
  本人がスマホ(同じ自宅 Wi-Fi)で手動予約したときも v2 は出なかった(IP は白)

### HTTP 先行方式の昼間の計測と見送り(2026-11-19 16:45、Pi のコンテナ、本人 A、猿江 12/3 9:00。ブラウザなし・「予約」は押していない)

`booking/scripts/http-first-measure.mjs`(スクリプトは 2026-12-31 に削除。git の履歴にある)(素の HTTP だけ。playwright を読み込まない)で、本番の先取りと同じ順に計測:

| 工程 | 所要 |
|---|---|
| トップ / 検索(今日の日付) / ログイン画面(前もって済ませる分) | 3.3 / 2.2 / 2.5 秒(計 8.1 秒) |
| ログイン | 2.9 秒 |
| 枠の選択 Ajax | 4.1 秒 |
| 予約一覧 | 4.5 秒 |
| **空きが出てからの分** | **11.4 秒** |

- 同じ 3 通信を今の高速経路(ブラウザ内 fetch、先取りあり)は 15.6〜16.5 秒(11/17 16:46〜16:47 の本番ログ)。**差は 4〜5 秒**
- 11/8 02:40 の素の HTTP は 1 通信 0.4〜1.6 秒だった。**昼間は 2.2〜4.5 秒で、遅いのは主に都サイト自体**(「ブラウザが遅い」は夜の数字からの言い過ぎ)
- **判断: 見送り**(本人決定)。得が 4〜5 秒に対し、「予約」を本番の先起こしブラウザで押す試験が要り、reCAPTCHA の点数への悪影響を本人が避けたい。
  作りかけた本体(reserve.ts の httpFirst・`HTTP_FIRST=1`)は入れていない。計測スクリプトと `booking/src/site-http.ts`(Cookie を持ち回るセッション)だけ残す
- 16:44 の 1 回目は「ログイン → 検索」の順(先取りなし)で、検索結果画面(prwrc2000)の `selectBldCd` が空で返った(1 回だけ。原因未確定)。
  「検索 → ログイン画面 → ログイン」の順(本番の先取りと同じ)では通った。`--no-prefetch` で再現を試せる
- 副産物: **ログイン直後の予約一覧(件数の上限判定・手放しの検出)は昼間で 1 通信 4.5 秒**。同日に入れた「手元の予約一覧」(1 時間ごと)で代えれば
  その分縮むが、サイトで直接取った予約を最大 1 時間見逃す(二重予約)のと引き換え。未着手

# 追加調査: 予約手続きをさらに縮める手の洗い出し (2026-11-21 昼、公開ページ・JS の静的解析 + 匿名 HTTP。ログインも「予約」もしていない)

目的: 「見つけてから開始まで」と「開始から押すまで」をまだ縮められるか。本人依頼。

## 1. 昼間の 1 通信 約 3 秒は、都サイトの入口でかかる一律の待ち(こちらでは削れない)

- Pi から curl で内訳を計測(13:20): 名前解決 0.01 秒・TCP 0.02 秒・TLS 0.04 秒、**送信してから最初の 1 バイトまで 2.6〜3.9 秒**。
  接続を使い回しても(2 本目・3 本目は接続 0 秒)同じ。HTTP/1.1・`Server: nginx`・`Connection: keep-alive`
- **中身に関係なく同じだけ待つ**: 一覧 JSON(1,650 バイト)3〜4 秒、トップ(40 KB)2.6〜3.1 秒、**122 バイトの JS(paw_doaction.js)でも 3.3 秒**。
  JS 12 本を同時に取ると 12 本とも 4.1〜4.2 秒でそろう(順番待ちではなく一律の遅れ)。深夜は同じ通信が 0.2〜0.4 秒(11/8 02:00)
- → 1 通信を軽くする工夫(`days` を減らす・曜日や時間帯で絞る・接続の使い回し・HTTP/2)は効かない。**縮める手は「往復の回数を減らす」だけ**
- 一覧の Ajax には曜日(`dayofweek`)・時間帯(`timezone`)の絞り込みがある(`prwre1000.js` の `doSearch`)。上の理由で速さには効かない

## 2. 未使用の導線: 匿名のまま一覧の「予約」(`doReserved`)を送ると、ログイン画面が返る

- 匿名で トップ → `POST /web/rsvWOpeUnreservedDailyAction.do`(一覧画面 `prwrc1000.jsp`。form1 に `displayNoSub=prwrc1000` と `select*` の空の hidden 一式)
  → 一覧 Ajax → **`POST /web/rsvWOpeReservedApplyAction.do`**(`doReserved` と同じ項目: 一覧画面の hidden 全部 + `selectUseYmd / selectBldCd / selectInstCd /
  selectPpsCd / selectPpsClsCd / selectStimeZoneNo / selectEtimeZoneNo / selectStime / selectEtime / fieldCnt` + `availableTZoneNo / availableSTime / availableETime`、`displayNo=prwrc1000`)
  → **HTTP 200・16 KB の `pawab2100.jsp`(ログイン画面。`loginJKey` 付き)**。11/8 のログイン済みでの試行(本文 0 バイト)と違い、匿名では受け付けられた
- 見込み(**未検証。ログインが要る**): サイトは「予約を押す → ログイン → 予約内容確認画面」と続ける作りのはずなので、このログイン画面でログインを送ると
  その応答がそのまま確認画面(`prwea1000.jsp`)になる可能性が高い。通れば確認画面まで **3 往復(ログイン・枠選択 Ajax・確認画面 POST)→ 2 往復(匿名の予約送信・ログイン)**
  で、昼間なら 3〜4 秒の短縮。ログインをブラウザの画面遷移(form 送信)で行うことになるので、reCAPTCHA の見え方は今より本物に近い
- **検証結果(2026-11-21 13:41、Pi のコンテナから素の HTTP、本人 A、猿江 11/27 9:00。ブラウザなし・「予約」は押していない・ログイン 1 回): 通らなかった**
  - 匿名の部分は Node でも通る(日本語の hidden を省いても可)。**一覧画面を開かず、トップの hidden + `doReserved` の項目 + `displayNo=prwrc1000` だけでもログイン画面が返る**
  - しかし **ログインの応答は確認画面ではなく一覧画面(`prwrc1000.jsp`、24.8 KB)**。サイトは「ログイン後に元の一覧へ戻す(利用者がもう一度「予約」を押す)」作りだった
  - 戻った一覧からもう一度 `doReserved` を送れば確認画面に行けるかもしれないが、それだと 3 往復(匿名の予約・ログイン・予約)で今と同じ。**往復は減らないので不採用**
    (ログイン済みの `doReserved` は 11/8 に 0 バイトだった。この「ログイン後に戻った一覧」からなら通るかは未確認だが、通っても得が無い)
  - 計測に使ったスクリプト: `booking/scripts/list-apply-measure.mjs`(スクリプトは 2026-12-31 に削除。git の履歴にある)(`--anon-only` でログインなし、`--no-daily` で一覧画面を省く)
- 確かめ方: 本人ログインの dry-run 1 回(確認画面に着いたら `rsvWOpeReservedApplyBackAction` で戻る。「予約」は押さない)。11/8 夜の教訓(新しいブラウザから
  短時間にログイン・押下を繰り返すと v2 に回される)から、回数は 1 回・本番の先起こしブラウザは使わない
- 一覧画面の `formData.displayNo` は `pawab2000`(lib/scrape.js は `prwre1000` を送っているが通っている)。`listMax = 100`、画面は `limit: 5`

## 3. そのほか(公開 JS に出てくる通信先を全部見た結果)

- トップに定義されている通信先は 37 個。予約に関係しそうで未使用なのは `rsvWOpeUnreservedDailyAction`(上記)・`rsvWTranceKodawariAction`(こだわり検索の入口)・
  お気に入り(`rsvWTransFavorite2Info*`。検索条件の保存で、予約の近道ではない)・`rsvWOpeUnreservedSearchBuildAjaxAction`(公園 → 施設の選択肢を作るだけ)。
  残りは抽選(`lotW*`)・利用者情報・支払い・案内で、予約の往復を減らすものは無い
- `prwrc1000.js` に「空き状況への直接リンク」(2024-01 追加。`initBcd / initIcd / initPpsClPpscd`)がある。検索条件を URL で渡して一覧画面を開く入口で、先取りの中身は変わらない
- もう 1 つの案「先にログインしておく」(先起こしのブラウザをログイン済みで待たせる)は、ログイン 1 往復を省けるが、同じ利用者の二重ログインの扱い・
  1 日 100 回超のログイン・A と B の 2 人分が要る点が未調査。上の 2. とは両立しない(2. はログインの応答で確認画面に入るため)

## 4. 先取りの検索は同時に投げられないが、そもそも要らない可能性(2026-11-21 14:20、Mac から匿名 HTTP。ログインなし)

先起こしのブラウザの先取り(検索 4 公園 + ログイン画面 = 5 往復を順番に。昼 15〜30 秒)を縮められるかの確認。

- **同じセッションで同時に投げるのは不可(再確認)**: 検索 2 本を同時 → 片方だけ `prwrc2000.jsp`、もう片方は HTTP 200・0 バイト(`application/octet-stream`)。
  検索 4 本 + ログイン画面を同時 → 通ったのは 1 本だけで、残り 4 本は 0 バイト。週 JSON・一覧 Ajax と同じ癖
- **検索結果の hidden はセッションに依らない**: 別々のセッションで同じ公園(1040)を検索すると、hidden 62 個が完全に一致した(同じ日)。
  つまり先取りで控えている `fields` / `instCd` はただのデータで、ブラウザの外(素の HTTP、公園ごとに別セッションで同時)でも取れるし、使い回せる
- **枠の選択 Ajax は、検索していないセッションでも通る(匿名)**: トップだけ開いたセッションで `rsvWOpeInstReservAjaxAction`(1040・12 日後 9:00・`akiNum=1`)→
  `{"divFldFg":3,"selectNum":1,"selectState":1,"akiNum":0}`。1050 だけ検索したセッションで 1040 を選んでも同じ。
  10/25 の「別の公園を検索し直さずに選ぶとシステム異常」は再現しなかった(当時は送った値が違った可能性)
- **検証結果(2026-11-21 14:11、Pi のコンテナから素の HTTP、本人 A、猿江 12/3 9:00。ブラウザなし・「予約」は押していない・ログイン 1 回): 通った**
  - セッション X(匿名)で トップ → 検索(1040)をして hidden 62 個を控える。セッション Y(本人)は トップ → ログイン画面 → ログイン → 枠の選択 Ajax →
    `rsvWOpeReservedApplyAction`(X の hidden + `daystart` `applyFlg=1` `selectSize`。Y では一度も検索していない)→ **`prwea1000.jsp`(確認画面。日付の表示・予約ボタンあり)**
  - 確認画面からは `rsvWOpeReservedApplyBackAction` で `prwrc2000.jsp` に戻れた。ログアウトも正常
  - → **予約に使うセッションで検索をする必要は無い。検索結果の hidden は別のセッション(ブラウザの外)で取ったものでよい**
  - スクリプト: `booking/scripts/no-search-measure.mjs`(スクリプトは 2026-12-31 に削除。git の履歴にある)(Shift_JIS で % エンコードする小さな変換を内蔵)
- (上の検証の前の記述)未検証だった点: 一度も検索していないセッションで、ログイン → 枠の選択 → 確認画面 POST(別セッションで取った hidden を使う)が `prwea1000.jsp` に着くか。
  着けば、ブラウザの先取りは **ログイン画面 1 往復だけ**(昼 3〜6 秒)にでき、30 秒の時間切れ(8 日で 26 回)と、先取り中の待ち(最大 30 秒)がほぼ無くなる

## 5. 上の 4. を本番に入れて、実際の予約で確認(2026-11-21 14:22、Pi の本番ブラウザ、本人 A。本人依頼)

- 反映(d3450fbb3 → 2678d264d): 検索の hidden は `booking/src/search-cache.ts` が公園ごとに別セッション・同時に取り(8 分ごと。4 公園で 6〜11 秒)、
  先に起こしたブラウザの先取りは **検索 1 公園(先頭の 1160)+ ログイン画面 の 2 往復**(以前は 5 往復)。先起こしの所要は 20〜37 秒 → 10 秒
- **週データ JSON は、セッションが一度も検索していないと取れない**(匿名で確認: トップだけのセッション → `{"ErrManager":{"message":"システム異常が発生しました。"}}`。
  別の公園(1050)だけ検索したセッションなら 1040 の週データが取れた)。LINE の「よやく」ボタンの予約(面数を渡さないので週データで空きを確かめる)のために、
  ブラウザでも 1 公園は検索しておく。外で取った hidden を使うのは「週データを取らない予約」か「ブラウザが先取りで検索済み」のときだけ(reserve.ts)
- **実際の予約**: 予約支援サーバーの `/book`(LINE の「よやく」ボタンと同じ入口。署名付きトークンを Pi の中で作って POST)で 猿江 11/27(金) 9:00〜11:00 を予約 → **成立**(2,600 円)。
  ブラウザのセッションが検索していたのは大島(1160)だけで、猿江の hidden は外で取ったもの。ログ: 「先取りで省略: ログイン画面・検索」、枠選択まで 16.0 秒
  (ログイン・週データ・枠選択の 3 往復)・確認画面 24.9 秒・完了 36.3 秒。reCAPTCHA v2 は出ず
- 直後に `worker/src/site.ts` の `cancelReservation` を Pi のコンテナで動かして取消 → 成功。一覧は 4 件に戻り、11/27 の予約は 0 件(14:23)
- 残: 自動予約の経路(週データを取らない)での成立は、次の自動予約のログで確認する(「先取りで省略: ログイン画面・検索・週データ」になるはず)

## 6. 一覧 Ajax の「形が想定外」は、セッションが切れたのではなく都サイトの一時的な失敗(2026-11-21 18:07〜18:20、Mac から匿名 HTTP)

照会の 6〜8% で「一覧データの形が想定外」→ セッションを捨てて作り直し(トップ + 一覧の 2 往復、約 7 秒の遅れ)になっていた件の原因調べ。

- 応答の中身(Pi の `last-scrape-failure.html`): `{"ErrManager":{"message":"データ通信を正しく行うことができませんでした。<BR>時間をあけ再度操作を行って下さい。"}}`(113 バイト)
- 3 日分のログ(照会 2,854 回): 1 通信あたり 1.3%。**深夜 1〜5 時は 0 回**(応答 1 秒)、日中〜夜(応答 5 秒前後)に 1〜2%。公園による偏りは無い。
  同じ照会で 2 公園以上が同時に出たのは 140 回中 8 回(偶然より少し多い)
- 再現の計測: 公園ごとに別セッション 4 本で一覧を 110 回(440 通信。偶数回は 4 本同時、奇数回は 0.7 秒ずつずらす)。エラーが出たら同じセッションですぐ取り直す
  - エラー 4 回(0.9%)。**同時 2 回・ずらし 2 回で差なし**(同時に投げることが原因ではない)
  - セッションの古さは 140〜443 秒とばらばら。`JSESSIONID` は変わっていない
  - **4 回とも、同じセッションですぐ取り直すと通った**(2.7〜4.3 秒)。セッションは生きている
  - エラーの応答は 5.3〜6.5 秒かかっていた(通常 3〜4 秒)。サーバー内部の処理が時間切れになったときの応答に見える
- → エラーのときはセッションを作り直さず、同じセッションでもう 1 回取り直せば足りる(増える往復が 2 → 1。遅れは約 7 秒 → 3〜4 秒)。それでも通らないときだけ作り直す

## 7. 照会・予約の所要の実測(2026-11-24、Pi の記録 auto-events.jsonl と 7 日分のサーバーログから。本人依頼)

改修の前後でどれだけ速くなったかを、記憶の数字ではなく記録で測り直した(Pi に届かない回線だったので、読むだけのコマンドを Raspberry Pi Connect で本人が実行)。

**照会 1 回の所要**(サーバーログ「照会: … 所要 N 秒」。9〜24 時の中央値)

| 時期 | 中央値 | 備考 |
|---|---|---|
| 〜10/25 | 約 50 秒 | 当時の記録の値(ログは残っていない) |
| 11/17〜18 | 12 秒 | |
| 11/19〜21 | 5〜6 秒 | 遅いほうの 1 割は 7〜9 秒 |
| 11/22〜24 | 6〜7 秒 | 遅いほうの 1 割は 11〜12 秒。**全時間帯で一律に +1〜2 秒** |

**予約の所要と成立率**(auto-events の result。成立率 = 成立 ÷ 成立 + 先越され + error。見つけてから 10 分以内に結果が出た回)

| 期間 | 成立 / 先越され / error | 成立率 | 成立までの所要(elapsedMs の中央値) |
|---|---|---|---|
| 〜10/25 20:00 | 6 / 34 / 5 | 13% | 記録なし(出現 → 結果で 43 秒前後) |
| 10/25〜11/7 | 14 / 9 / 3 | 53% | 48 秒 |
| 11/8〜11/21 | 7 / 7 / 0 | 50% | 37 秒(成立は 11/8〜15 の 7 件) |
| 11/22〜 | 8 / 4 / 3 | 53% | 45 秒 |

- 成立率を上げたのは 10/25 の照会の高速化(先越され 34 → 1 桁)。その後の改修では成立率は 50〜53% で横ばい(各期間 14〜26 件と少なく、数件で 10 ポイント動く)
- 成立した回の段階別(中央値。11/8〜15 の 7 件 → 11/22〜の 8 件): 枠選択まで 11.3 → 14.0 秒、確認画面まで +8.1 → +12.8 秒、「予約」を押すまで +1.5 → +1.4 秒、成立まで +16.3 → +15.4 秒。
  遅くなったのは前の 2 段階だけ。11/19 に通信を 1 本減らした(予約前の一覧)のに「枠選択まで」は延びている
- 成立の後: 予約一覧(予約後)10〜14 秒 + ログアウト 5〜6 秒 = 16〜20 秒(11/19〜)。取り合いには関係しないが、LINE の成立カードはその分遅れる。
  「出現 → 結果」で見ると 11/22〜が 60 秒前後に見えるのはこのため(11/22 0:00 の 2 件はやり直しで 208 秒・488 秒)

**11/22 からの遅れの原因調べ**(確かめたこと)

- 30 秒照会(11/21 22:26〜)ではない: 間隔を変えていない 9〜11 時・13〜19 時も同じだけ(5 → 7 秒)遅い。前から 30 秒の 22〜23 時台も +1 秒
- 連休(11/21〜23)ではない: 平日の 11/24 も 7 秒のまま
- 切り替わりは 11/21 23 時台(6 秒)〜11/22 0 時台(10 秒)。この間に Pi へ入れた変更(e53bec2b7・dcf77c703・95570f63b・5e46415fa・ff5256d6f・6eff6b9d9・035915106)は照会の通信に触れていない
- 先に起こしてからの経過時間(「冷めた」説)ではない: 経過 0〜12 秒の 7 件(11/22 0 時台)も枠選択まで 13〜18 秒、経過 244〜372 秒の回は 12〜15 秒
- 確認画面の遅れは 11/21 の改修(検索の先取りをブラウザの外へ。d3450fbb3 → 2678d264d)のせいではない: 改修した当日の 2 件は +8.0・+9.3 秒で以前と同じ、+10〜16 秒になったのは翌 11/22 から
- 未確定: 「枠選択まで」。11/21 以降、先に起こしたブラウザが自分で検索しているのは大島(1160)だけだが、11/21〜24 の 19 件に大島の試行が無く(亀戸 10・猿江 5・木場 4)、公園別に比べられなかった。
  検索を省けなかった回(通信が 1 本多い。11/22 0:02〜0:06 の 3 件)も 13〜18 秒で他と変わらないので、通信の本数ではなく、どれか 1 本(おそらくログイン)が大半を占めている可能性がある
- **推測**(未確認): 毎月 22 日 0 時に翌月分の先着受付が開き、その後しばらく都サイトが重い。12 月上旬に照会が 5 秒・予約が 37 秒前後へ戻れば合っている

**この調べで足したもの**: 記録に段階別・通信別の所要、照会の 1 時間ごとのまとめ、起動の印(版の境目)を残すようにした(ddc483c5f・7496a2d03。要件定義書 §13 の「所要の記録(2026-11-24)」)。
以後の比較は `auto-stats.sh 60` の「所要(週ごと)」で 1 本で見られる。今回手で書いた集計は、記録の `selectedAtMs`・`confirmAtMs`・`applyAtMs`・`elapsedMs` と、ログの「照会: … 所要 N 秒」「トップページ N 秒前に読み込み済み」「枠選択まで完了 … (Nms)」から


# 追加調査: 「予約」を押すまでの残りの待ちの洗い出し (2026-12-01、本人依頼)

確認画面の JS の同時取り寄せ(8cf00bc27)を入れた後に、空きが出てから「予約」を押すまでを区間ごとに見直した。
記録(auto-events.jsonl、11/24〜12/1 の 17 回)の中央値: 照会 約 7.5 秒 → 予約開始 +0.3 秒 → ログイン 約 7 秒 → 枠選択 約 5 秒 →
確認画面 12〜16 秒(同時取り寄せ後の dry-run は 6〜9 秒)→ 人数入力と間 約 1.5 秒 → 押下。これに照会間隔の待ち(30 秒間隔で平均 15 秒)が先に乗る。

- **全公園を 1 回の一覧 Ajax で取る(`selectAreaBcd=0`、`limit=1000`)**(2026-12-01 夕方に測り直し。Mac から匿名、交互に 5 回ずつ):
  - 1 回で全 24 公園・約 709 件が取れる。4 公園分の空きは公園ごとに取った結果と完全に一致した(106 件)
  - 所要: 全公園 1 回 9.4〜12.1 秒(平均 10.8 秒)。今の 4 公園同時(別セッション 4 本)は 5.2〜7.6 秒(平均 6.7 秒)。**1 回あたりは約 4 秒遅い**
  - 大きさ: 全公園 約 390 KB、4 公園分の合計 約 58 KB(約 7 倍)。圧縮(gzip)は効かない(サーバーが圧縮しない)
  - 複数の公園をまとめる指定は無い(2026-12-01 夕方に試した。どれも匿名・1 本ずつ):
    同じ項目を 2 回(`selectAreaBcd=1040&selectAreaBcd=1050`)→ 先の 1 つだけ使われる。`selectAreaBcd[]=` → エラー画面(pawfa1000)。
    `,` `|` 空白 区切り → 「入力できない文字」エラー。空 → 0 件
  - `selectAreaBcd` は「地域_公園」の形も受け付ける(画面の JS が `0_0` を使う): `0_1040` = 猿江だけ、`0_0` = 全公園、`1040_1050`・`1040_0` = 0 件。
    地域の番号 1〜5・10・13・100(`N_0`)はどれも 0 件だった(地域番号は 3 桁のため)
  - **地域番号は施設一覧(`POST /web/rsvWTransInstListAction.do`、トップの form1 の hidden 一式で開く。`pawaa1000.jsp`)の選択肢にある**:
    区部 101〜123(千代田 101・港 103・台東 106・墨田 107・**江東 108**・品川 109・世田谷 112・渋谷 113・杉並 115・荒川 118・板橋 119・練馬 120・足立 121・江戸川 123)、
    多摩 201〜228。**監視している 4 公園(猿江・亀戸中央・木場・大島小松川)はすべて江東区 108**
  - **`selectAreaBcd=108_0` で江東区の 4 公園だけが 1 回で返る**(105 件・55 KB)。`108` だけ(`_0` なし)は 0 件
  - 今の 4 公園同時(別セッション 4 本)と交互に 5 回ずつ(Mac から匿名): 江東区 1 回 5.6〜6.5 秒(平均 6.0 秒)、4 公園同時 5.5〜6.4 秒(平均 6.0 秒)。
    **速さは同じ・中身は 5 回とも完全に一致(105 件)・通信は 4 本 → 1 本・データ量もほぼ同じ(58 KB → 55 KB)**
  - **得になるのは「通信の回数」で見たとき**: 1 回の照会が 4 本 → 1 本になるので、同じ本数なら 4 倍の頻度で見られる。
    空きを見つけるまでの平均(間隔の半分 + 照会の所要): 今(30 秒・4 本)約 21.7 秒 → 全公園 15 秒間隔(本数は半分)約 18.3 秒・10 秒間隔(3/4)約 15.8 秒・7.5 秒間隔(同じ本数)約 14.6 秒。
    代わりに都サイトから受け取る量が増える(7.5 秒間隔なら 30 秒あたり 58 KB → 約 1.6 MB)。照会の所要が間隔より長くなるので、セッションを 2 本以上交互に使う必要がある
  - 11/8 の「公園ごとに取る方が速い」と 12/1 昼の「不採用」は、1 回あたりの速さだけを見た判断だった
- **公園ごとの返事を待たずに予約を始める**: 4 公園を別セッションで同時に投げたときの届く時間の差は 0〜2.2 秒(Mac から 3 回)。得は平均 約 1 秒で、
  同時に 2 公園で出たときの優先順(大島 → 猿江 → 木場 → 亀戸)の判断ができなくなる
- **先にログインしておく**: ログイン 1 往復(記録で 4〜10 秒、中央値 約 7 秒)を省ける。残りの手で一番大きい。未調査の点:
  同じ利用者が別の所(1 時間ごとの予約一覧・LINE の「よやく」・取消)でログインしたとき先のセッションが切れるか、放置で何分もつか(都サイトは約 10 分)、
  保つための 1 日のログイン回数、A・B の 2 人分が要ること
- **人数入力・押す前の間(約 1.5 秒)**: reCAPTCHA の点数のために人の操作に寄せている部分。本人が点数への影響を避けたいので触らない
- **照会間隔**: 平均の待ちは間隔の半分。都サイトへの通信の量との引き換えで、本人が 12 時台・20〜22 時を 30 秒と決めている(11/24)
- **検索の先取りを 8 分ごと → 1 時間ごとに(2026-12-01 夜。本人依頼で確かめてから)**: 自宅の回線から都サイトへの通信は 1 日 約 3,200 本で、
  そのうち検索の先取り(`booking/src/search-cache.ts`。8 分ごとに 4 公園 × トップ + 検索)が約 1,440 本と一番多かった。
  - 匿名で猿江(1040)の検索結果の hidden を 22:08・22:38・23:08 に取り、62 項目とも完全に一致した。日付が入るのは `useDay` だけで、時刻や鍵は無い
  - 反映: 取り直しは 1 時間ごと、使える期限は 2 時間 10 分(1 回失敗しても使える)、日付が変わったら 0:00 の 30 秒後に取り直す
    (前日の結果は使わない作りのため。22 日 0 時の取り合いに間に合わせる)。自宅の回線からの通信は 1 日 約 3,200 本 → 約 2,000 本
  - 自宅の回線からの内訳(推定): 空き照会 約 1,200(1 回 1 本)・検索の先取り 約 1,440 → 約 200・先起こしのブラウザ(トップ・検索 1 公園・ログイン画面) 約 540。
    予約一覧の取り直し(1 時間ごと)は Worker(Cloudflare)から、GitHub Actions の空き通知は GitHub から送られるので自宅の回線には乗らない
