#!/usr/bin/env node
// ============================================================
// ログイン中にエラー画面(pawfa1000)が出たとき、ログインがまだ生きているかを 1 回だけ確かめる。**ブラウザは使わない。「予約」は押さない。**
//   背景: 2026-11-27 00:32 の自動予約で、確認画面への POST がエラー画面になり、やり直す前のログアウトに 4.6 秒かかった。
//         エラー画面の時点でログインが切れているなら、このログアウトは省ける(切れていないなら省くと二重ログインになる)。
//   手順: トップ → ログイン画面 → ログイン → 予約一覧(生きている確認)
//         → 枠を選ばずに確認画面へ POST(本番の「選択=なし」と同じ形。確認画面にも進まないので予約にはならない)
//         → 予約一覧をもう一度(ここで一覧が返ればログインは生きている)
//         → Cookie(JSESSIONID)が変わっていたら、古い Cookie でも予約一覧を取ってみる
//         → 生きていればログアウト
//
//   Pi で(booking/pc から。scripts はイメージに入れていないので、動いているコンテナに置いてから実行する):
//     docker compose cp ../scripts booking:/app/booking/ && docker compose exec -T booking node scripts/error-session-check.mjs [--person A]
//
// ログインを 1 回するので、続けて何度も回さない。利用者番号・パスワード・Cookie の値・画面の中身(氏名など)は表示しない。
// ============================================================
import { createHttpSession, SITE_ORIGIN } from '../src/site-http.js';

const argv = process.argv.slice(2);
const i = argv.indexOf('--person');
const person = i >= 0 && argv[i + 1] === 'B' ? 'B' : 'A';
const credentials = { userId: process.env[`SITE_USER_${person}`], password: process.env[`SITE_PASS_${person}`] };
if (!credentials.userId || !credentials.password) {
  console.error(`SITE_USER_${person} / SITE_PASS_${person} が未設定です(booking コンテナの中で実行してください)`);
  process.exit(1);
}
const dec = new TextDecoder('shift_jis');
const session = createHttpSession({ timeoutMs: 30000 });
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };
const pageId = (html) => (html.slice(0, 3000).match(/<!-- (\w+\.jsp) -->/) || [])[1] || null;
const isList = (html) => pageId(html) === 'prwha1000.jsp' || html.includes('id="rsvacceptlist"');
const sessionId = () => session.cookies().find((c) => c.name === 'JSESSIONID')?.value || '';
// 画面に埋め込まれたサイトのエラー文言だけを取る(本文には利用者カードの氏名が入るので出さない)
const siteMessage = (html) => {
  const m = html.match(/(?:errorMsg|showAlert)\((?:&quot;|["'])((?:(?!&quot;)[^"'\n]){1,200})/);
  return m ? m[1].replace(/&lt;BR\s*\/?&gt;|<BR\s*\/?>/gi, ' ').trim() : '';
};
function hiddenFields(html) {
  const out = {};
  for (const tag of html.match(/<input[^>]*type="hidden"[^>]*>/g) || []) {
    const name = (tag.match(/name="([^"]*)"/) || [])[1];
    const value = (tag.match(/value="([^"]*)"/) || [])[1] ?? '';
    if (name && /^[\x20-\x7e]*$/.test(value)) out[name] = value;
  }
  return out;
}
async function call(label, path, form) {
  const t = Date.now();
  const body = form ? (form instanceof URLSearchParams ? form.toString() : new URLSearchParams(form).toString()) : undefined;
  const res = await session.fetch(path, form ? { method: 'POST', headers: FORM, body } : {});
  const html = dec.decode(await res.arrayBuffer());
  const id = pageId(html);
  const msg = siteMessage(html);
  console.log(`  ${label}: ${((Date.now() - t) / 1000).toFixed(1)} 秒 HTTP ${res.status} 画面 ${id || '(なし)'}${msg ? ` 文言「${msg}」` : ''}`);
  return { status: res.status, html, id };
}
const LIST_FORM = { displayNo: 'prwha1000', displayNoFrm: 'prwha1000' };

console.log(`確認: ログイン中のエラー画面でログインが切れるか(予約者 ${person}。予約はしません) ${new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}`);
let loggedIn = false;
const verdict = [];
try {
  const top = await call('トップ', '/web/index.jsp');
  if (top.id !== 'pawab2000.jsp') throw new Error('トップページが想定外です');
  const loginPage = await call('ログイン画面', '/web/rsvWTransUserLoginAction.do', { displayNo: 'pawab2000', displayNoFrm: 'pawab2000' });
  const lf = new URLSearchParams(hiddenFields(loginPage.html));
  if (!lf.get('loginJKey')) throw new Error('ログイン画面に loginJKey がありません');
  if (/gRecaptchaActive\s*=\s*true/.test(loginPage.html)) throw new Error('ログイン画面で reCAPTCHA が有効のため、ここで止めます');
  lf.set('userId', credentials.userId);
  lf.set('password', credentials.password);
  for (const ch of credentials.password) lf.append('loginCharPass', ch);
  const home = await call('ログイン', '/web/rsvWUserAttestationLoginAction.do', lf);
  if (home.status >= 300 || home.id === 'pawab2100.jsp' || !home.html.includes('gRsvWTransUserAttestationEndAction);')) {
    throw new Error('ログインが受け付けられませんでした(以後は何もしません)');
  }
  loggedIn = true;

  const list1 = await call('予約一覧(エラー前)', '/web/rsvWGetCancelRsvDataAction.do', LIST_FORM);
  if (!isList(list1.html)) throw new Error('エラー前の予約一覧が取れません(比べられないので中断)');
  const before = sessionId();
  const beforeCookies = session.cookies();

  // 枠を選ばずに確認画面へ(本番の失敗「画面=pawfa1000.jsp, 選択=なし」と同じ形)
  const bad = await call('枠を選ばずに確認画面へ', '/web/rsvWOpeReservedApplyAction.do', { displayNo: 'prwrc2000', displayNoFrm: 'prwrc2000' });
  const after = sessionId();
  const changed = !!before && before !== after;
  verdict.push(`エラーの画面: ${bad.id || '(なし)'}`, `JSESSIONID: ${changed ? '変わった(新しく配り直された)' : '同じまま'}`);

  const list2 = await call('予約一覧(エラー後)', '/web/rsvWGetCancelRsvDataAction.do', LIST_FORM);
  const aliveNew = isList(list2.html);
  verdict.push(`エラー後の Cookie で: ${aliveNew ? 'ログインは生きている' : `ログインは切れている(${list2.id || '画面 ID なし'})`}`);
  loggedIn = aliveNew;

  if (changed) {
    // 古い Cookie でも試す(サーバーに古いログインが残っていないか)
    const header = beforeCookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const t = Date.now();
    const res = await fetch(`${SITE_ORIGIN}/web/rsvWGetCancelRsvDataAction.do`, {
      method: 'POST',
      headers: { ...FORM, cookie: header, origin: SITE_ORIGIN, referer: `${SITE_ORIGIN}/web/index.jsp`, 'accept-language': 'ja' },
      body: new URLSearchParams(LIST_FORM).toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(30000),
    });
    const html = dec.decode(await res.arrayBuffer());
    const aliveOld = isList(html);
    console.log(`  予約一覧(古い Cookie): ${((Date.now() - t) / 1000).toFixed(1)} 秒 HTTP ${res.status} 画面 ${pageId(html) || '(なし)'}`);
    verdict.push(`古い Cookie で: ${aliveOld ? 'ログインは生きている(二重ログインになりうる)' : 'ログインは切れている'}`);
    if (aliveOld) verdict.push('※ 古いログインが残っています。10〜20 分で自然に切れます');
  }
} catch (e) {
  verdict.push(`中断: ${e.message}`);
}
if (loggedIn) {
  try {
    await call('ログアウト', '/web/rsvWTransUserAttestationEndAction.do', { displayNo: 'prwha1000', displayNoFrm: 'prwha1000' });
  } catch (e) {
    console.log(`ログアウト失敗(放置で 10 分後に切れます): ${e.message}`);
  }
}
console.log('結果:');
for (const v of verdict) console.log(`  ${v}`);
