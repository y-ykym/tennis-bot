// lib/scrape.ts の createPersistentScraper(週別セッションを持ち続ける取り方)のテスト。通信は偽のセッションで置き換える
import { test } from 'node:test';
import assert from 'node:assert/strict';
// 失敗応答の保存先(debug/)にテストの偽応答を溜めない。lib/scrape.ts は読み込み時に環境変数を見るので require より前に設定する
process.env.SCRAPE_DEBUG_DIR = '';
const { createPersistentScraper } = await import('../lib/scrape.ts');

const PARKS = [
  { name: '猿江恩賜公園', code: '1040' },
  { name: '亀戸中央公園', code: '1050' },
];
const TOP = '<html><form action="rsvWOpeInstSrchVacantAction.do"></form></html>';
const searchHtml = (park) => `<input name="selectInstCd" value="${park.code}0030"><input name="selectBldCd" value="${park.code}"><input name="selectBldName" value="${park.name}">`;
const weekJson = (useDay, n = 1) =>
  JSON.stringify({ result: [{ timeResult: [{ alt: '空き', useDay: Number(useDay), startTime: 900, endTime: 1100, rsvNum: n }, { alt: '予約あり', useDay: Number(useDay), startTime: 1100, endTime: 1300, rsvNum: 0 }] }] });

// 偽のサイト。セッションごとに「どの公園の検索を載せたか」を覚え、週の要求に JSON を返す。
// hooks.week(session, form) で応答を差し替えられる(空応答・エラーの再現)
function fakeSite(hooks = {}) {
  const site = { sessions: [], inflight: 0, maxInflight: 0, calls: { top: 0, search: 0, week: 0 } };
  site.createSession = () => {
    const session = { park: null, id: site.sessions.length };
    site.sessions.push(session);
    return async (pathname, form) => {
      site.inflight++;
      site.maxInflight = Math.max(site.maxInflight, site.inflight);
      await new Promise((r) => setTimeout(r, 2));
      site.inflight--;
      if (pathname === '/web/index.jsp') {
        site.calls.top++;
        return TOP;
      }
      if (pathname === '/web/rsvWOpeInstSrchVacantAction.do') {
        site.calls.search++;
        session.park = PARKS.find((p) => p.code === form.selectAreaBcd);
        return searchHtml(session.park);
      }
      if (pathname === '/web/rsvWOpeInstSrchVacantAjaxAction.do') {
        site.calls.week++;
        if (hooks.week) {
          const r = hooks.week(session, form);
          if (r !== undefined) return r;
        }
        return weekJson(form.useDay);
      }
      throw new Error(`unexpected ${pathname}`);
    };
  };
  return site;
}

function make(site, extra = {}) {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms) => (t += ms) };
  const scrape = createPersistentScraper({
    parks: PARKS, weeksPerPark: 2, createSession: site.createSession, now: clock.now, todayYmd: () => extra.today || '20261025', log: () => {}, ...extra,
  });
  return { scrape, clock };
}

test('初回は 公園×週 のセッションを作って同時に取り、2 回目はセッションを使い回して週だけ取る', async () => {
  const site = fakeSite();
  const { scrape } = make(site);
  const slots = await scrape();
  // 2 公園 × 2 週、各週に空き 1 件
  assert.equal(slots.length, 4);
  assert.deepEqual(slots[0], { facility: '猿江恩賜公園', date: '2026-10-25', time: '09:00-11:00', count: 1 });
  assert.ok(slots.some((s) => s.facility === '亀戸中央公園' && s.date === '2026-11-01'));
  assert.deepEqual(site.calls, { top: 4, search: 4, week: 4 });
  assert.equal(site.maxInflight, 4, '全セッションが同時に動く');
  assert.deepEqual(scrape.stats(), { sessions: 4, created: 4 });

  await scrape();
  assert.deepEqual(site.calls, { top: 4, search: 4, week: 8 }, '2 回目は top・検索を呼ばない');
  assert.deepEqual(scrape.stats(), { sessions: 4, created: 4 });
});

test('concurrency を絞ると同時に動く本数がその数に収まる', async () => {
  const site = fakeSite();
  const { scrape } = make(site, { concurrency: 2 });
  await scrape();
  assert.equal(site.maxInflight, 2);
  assert.equal(site.calls.week, 4);
});

test('空の応答(JSON でない)はそのセッションを捨てて新しいセッションで取り直す', async () => {
  let failOnce = true;
  const site = fakeSite({
    week(session) {
      if (failOnce && session.park.code === '1040') {
        failOnce = false;
        return ''; // 同一セッションに同時要求したときに都サイトが返す 0 バイト
      }
    },
  });
  const { scrape } = make(site);
  const slots = await scrape();
  assert.equal(slots.length, 4);
  assert.deepEqual(scrape.stats(), { sessions: 4, created: 5 }, '1 本だけ作り直した');
  assert.equal(site.calls.week, 5);
});

test('行の無い JSON(空の応答)は、まず同じセッションで 1 回取り直す(通ればセッションは作り直さない)', async () => {
  let n = 0;
  const site = fakeSite({ week: () => (n++ === 0 ? JSON.stringify({ result: [] }) : undefined) });
  const logs = [];
  const { scrape } = make(site, { log: (m) => logs.push(m) });
  assert.equal((await scrape()).length, 4);
  assert.equal(scrape.stats().created, 4, '作り直していない');
  assert.equal(site.calls.week, 5, '週の取り直し 1 回だけ');
  assert.ok(logs.some((m) => /同じセッションで取り直して成功/.test(m)));
});

test('同じセッションで取り直しても空なら(セッションを失った)、新しいセッションで作り直す', async () => {
  const site = fakeSite({ week: (session) => (session.id === 0 ? JSON.stringify({ result: [] }) : undefined) });
  const { scrape } = make(site);
  assert.equal((await scrape()).length, 4);
  assert.equal(scrape.stats().created, 5, '1 本作り直した');
});

test('同じ週が 3 回続けて失敗したら、その 公園×週 は諦めて取れた分を返し、failures に公園名入りのエラーを添える(2026-11-08)。他の週は最後まで取り終える', async () => {
  const site = fakeSite({ week: (session, form) => (session.park.code === '1050' && form.useDay === '20261101' ? '<html>error</html>' : undefined) });
  const { scrape } = make(site);
  const slots = await scrape();
  assert.equal(slots.length, 3, '取れた 3 週分は返す');
  assert.equal(slots.failures.length, 1);
  assert.equal(slots.failures[0].park.name, '亀戸中央公園');
  assert.equal(slots.failures[0].week, 1);
  assert.match(slots.failures[0].error.message, /亀戸中央公園 の取得に失敗: 週データがJSONではありません/);
  // 失敗した週は 3 回(セッション 3 本)、他の 3 週は 1 回ずつ
  assert.equal(site.calls.week, 6);
  assert.equal(site.inflight, 0, '投げ出した通信が残っていない');
  assert.deepEqual(scrape.stats(), { sessions: 3, created: 6 }, '失敗したセッションは持たない');
});

test('全部の 公園×週 が失敗したら従来どおり照会全体が失敗する(取れた分が無いので補えない)', async () => {
  const site = fakeSite({ week: () => '<html>error</html>' });
  const { scrape } = make(site);
  await assert.rejects(scrape(), /の取得に失敗: 週データがJSONではありません/);
  assert.equal(site.inflight, 0);
});

test('取れた照会は failures が空の配列', async () => {
  const { scrape } = make(fakeSite());
  const slots = await scrape();
  assert.deepEqual(slots.failures, []);
});

test('セッションは 作ってから 30 分 か 前回使ってから 8 分 で作り直す。日付が変わっても作り直す', async () => {
  const site = fakeSite();
  let today = '20261025';
  const { scrape, clock } = make(site, { todayYmd: () => today });
  await scrape();
  // 5 分おきに使っていれば(放置 8 分未満)30 分までは作り直さない
  for (let i = 0; i < 5; i++) {
    clock.advance(5 * 60 * 1000);
    await scrape();
  }
  assert.equal(scrape.stats().created, 4, '25 分・使い続けていれば作り直さない');
  clock.advance(6 * 60 * 1000);
  await scrape();
  assert.equal(scrape.stats().created, 8, '作ってから 31 分で全部作り直す');
  // 放置 9 分(照会間隔が 10〜15 分に広がったとき)は、使う前に作り直す
  clock.advance(9 * 60 * 1000);
  await scrape();
  assert.equal(scrape.stats().created, 12, '9 分放置したら作り直す(週 JSON で一度失敗してからではなく、先に)');
  clock.advance(7 * 60 * 1000);
  await scrape();
  assert.equal(scrape.stats().created, 12, '7 分なら使い回す');
  today = '20261026';
  const slots = await scrape();
  assert.equal(scrape.stats().created, 16, '日付が変わったら作り直す');
  assert.ok(slots.every((s) => s.date >= '2026-10-26'), '新しい日付から取る');
});

test('トップページがメンテナンス画面なら作り直しても取れず、照会全体が失敗する', async () => {
  const site = fakeSite();
  const orig = site.createSession;
  site.createSession = () => {
    const req = orig();
    return async (pathname, form) => (pathname === '/web/index.jsp' ? '<html>メンテナンス中</html>' : req(pathname, form));
  };
  const { scrape } = make(site);
  await assert.rejects(scrape(), /の取得に失敗: トップページが想定外です/);
  assert.equal(scrape.stats().sessions, 0);
});

test('サイト全体が落ちている(トップが想定外)ときは、セッションの用意に 3 回失敗した時点で打ち切り、通信を増やさない', async () => {
  const site = fakeSite();
  const orig = site.createSession;
  site.createSession = () => {
    const req = orig();
    return async (pathname, form) => (pathname === '/web/index.jsp' ? '<html>メンテナンス中</html>' : req(pathname, form));
  };
  // 3 公園 × 4 週 = 12 本で試す(本番と同じ数)
  const parks = [{ name: 'A', code: '1040' }, { name: 'B', code: '1050' }, { name: 'C', code: '1160' }];
  const scrape = createPersistentScraper({ parks, weeksPerPark: 4, createSession: site.createSession, log: () => {} });
  await assert.rejects(scrape(), /の取得に失敗/);
  assert.ok(site.calls.top <= 6, `トップへの通信は少数で止まる(実際 ${site.calls.top} 回。打ち切りが無ければ 36 回)`);
  assert.equal(scrape.stats().sessions, 0);
});

test('一部のセッションの用意だけが失敗する場合は、従来どおり 3 回までやり直して取る', async () => {
  const site = fakeSite();
  let fails = 0;
  const orig = site.createSession;
  site.createSession = () => {
    const req = orig();
    return async (pathname, form) => (pathname === '/web/index.jsp' && fails++ < 2 ? '<html>一時エラー</html>' : req(pathname, form));
  };
  const { scrape } = make(site);
  const slots = await scrape();
  assert.equal(slots.length, 4);
  assert.equal(scrape.stats().sessions, 4);
});

test('トップが都サイトの「お知らせ」ページ(本物の障害)なら、公園を変えてやり直さず、目印付きで照会全体を失敗にする', async () => {
  const site = fakeSite();
  const orig = site.createSession;
  const NOTICE = '<html><head><title>施設予約システムからのお知らせ</title></head><body>現在、ご指定のページはアクセスできません。</body></html>';
  site.createSession = () => {
    const req = orig();
    return async (pathname, form) => (pathname === '/web/index.jsp' ? NOTICE : req(pathname, form));
  };
  const { scrape } = make(site);
  await assert.rejects(scrape(), (e) => {
    assert.equal(e.siteNotice, true, '呼び出し側がすぐ間隔を広げられる目印');
    assert.match(e.message, /の取得に失敗: 都サイトがメンテナンス・障害中/);
    return true;
  });
  assert.equal(scrape.stats().sessions, 0);
  assert.ok(site.calls.top <= 3, `トップへの通信は打ち切りの 3 回まで(実際 ${site.calls.top} 回)`);
});

test('空きのセルの形が違う(開始時刻が無い)週データは、おかしな枠を作らずに失敗にする(2026-11-28)', async () => {
  const bad = (useDay) => JSON.stringify({ result: [{ timeResult: [{ alt: '空き', useDay: Number(useDay), endTime: 1100, rsvNum: 1 }] }] });
  const site = fakeSite({ week: (session, form) => (session.park.code === '1050' ? bad(form.useDay) : undefined) });
  const { scrape } = make(site);
  const slots = await scrape();
  assert.ok(slots.length > 0 && slots.every((s) => s.facility === '猿江恩賜公園'), '取れた公園の分だけ返る');
  assert.equal(slots.failures.length, 2, '亀戸の 2 週が失敗');
  assert.match(slots.failures[0].error.message, /週データの形が想定外/);
});

test('空きでないセルは項目が欠けていても気にしない。項目が文字列の数字でも読める', async () => {
  const body = (useDay) => JSON.stringify({ result: [{ timeResult: [{ alt: '予約あり' }, { alt: '空き', useDay: String(useDay), startTime: '900', endTime: '1100', rsvNum: '2' }] }] });
  const site = fakeSite({ week: (session, form) => body(form.useDay) });
  const { scrape } = make(site);
  const slots = await scrape();
  assert.equal(slots.failures.length, 0);
  assert.ok(slots.every((s) => s.time === '09:00-11:00' && s.count === 2 && /^\d{4}-\d{2}-\d{2}$/.test(s.date)));
});
