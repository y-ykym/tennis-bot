// ============================================================
// フェーズ3 自動予約の Pi 側の状態(docker volume /var/lib/booking/auto-state.json)。Actions の state.json とは別物。
//
//   known     : 前回の照会で見えていた監視対象の枠キー(差分 = 「新しく出た空き」の検出用)
//   attempted : 枠キー → { status, at, errors }。同じ枠を二重に試さない(queued/running/success は再投入しない)
//               errors = その枠が error(一時的な失敗)で終わった回数。空いたまま残っていれば数分後に再挑戦する回数の上限に使う(2026-11-06)
//               queued/running は起動時に消す(行列はメモリ上なので再起動で消えている。残すと同じ枠が空いても二度と試さない。2026-10-25)
//   seen      : 枠キー → { at, facility, date, time, baseline }。いま見えている枠が初めて見えた時刻(消えたときの記録用。2026-10-11)
//   own       : 自分(この Pi)が自動予約した枠 [{ key, person, id, date, start, end, park, facility, at }]。
//               次に予約一覧を見たときに消えていたら「サイトで手放した」とみなして除外枠に登録する
//   siteList  : 手元の予約一覧 { at, byPerson }(auto-runner が 1 時間ごとに取り直す。2026-11-30)。再起動の後も、取った時刻から
//               80 分(SITE_LIST_MAX_AGE_MS)までは使う。それまではメモリにだけ持っていて、再起動直後の取り直しが都サイトの遅さで
//               失敗し続けると一覧が無く、名義を替える乗り換えができずに大島を見送った(2026-11-30 21:42)
//   updatedAt : 最後に保存した時刻。これが古い(staleMs 超)状態で起動したら「初回起動」と同じ扱い
//               (いま見えている空きを既知として登録し、まとめて予約しに行かない = 暴走防止)
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { parseJson, readAutoStateData, readSiteList } from './guard.ts';
import type { AutoStateData, AutoStateStore, OwnEntry, SeenInfo, SiteList } from './types.ts';

const DEFAULT_STALE_MS = 10 * 60 * 1000;
const ATTEMPT_KEEP_MS = 2 * 24 * 60 * 60 * 1000;

export function createAutoState({ file, now = Date.now, staleMs = DEFAULT_STALE_MS }: { file: string; now?: () => number; staleMs?: number }): AutoStateStore {
  let data: AutoStateData = { known: [], attempted: {}, own: [], seen: {}, updatedAt: null };
  let loadedFresh = false;
  try {
    // 読んだ中身は項目ごとに確かめてから使う(src/guard.ts の readAutoStateData。形の違う項目は空に、形の違う 1 件は捨てる)
    const parsed = readAutoStateData(parseJson(fs.readFileSync(file, 'utf8')));
    if (parsed) {
      data = parsed;
      loadedFresh = typeof data.updatedAt === 'number' && now() - data.updatedAt <= staleMs;
    }
  } catch {
    /* 初回、または壊れている → まっさら */
  }
  // 古い状態(長時間止まっていた)は既知の枠を捨てて、次の照会で「いま見えている空き」を既知として取り直す
  if (!loadedFresh) {
    data.known = [];
    data.seen = {};
  }
  // 前回のプロセスで「待ち行列」「実行中」だった試行は、再起動した時点で存在しない(行列はメモリ上)。
  // そのまま残すと NO_RETRY_STATUSES(auto-runner.ts)に当たり、同じ枠が空いていても二度と試さない
  // (2026-10-25: 予約の実行中に Pi へ反映 → running のまま残り、10/26 17:00 大島小松川を見送り続けた)
  for (const [k, v] of Object.entries(data.attempted)) if (v.status === 'queued' || v.status === 'running') delete data.attempted[k];
  let baselineDone = loadedFresh;
  // 一覧は auto-runner が中身をその場で書き換えるので、同じ物を持っておき、保存のときにその時点の中身を書く
  let siteList: SiteList | null = readSiteList(data.siteList);

  function save() {
    data.updatedAt = now();
    data.siteList = siteList ?? undefined;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
  }

  return {
    // 初回起動(または長時間停止からの復帰)で、まだ既知の枠を取り直していないか
    needsBaseline: () => !baselineDone,
    knownKeys: () => new Set(data.known),
    setKnown(keys: string[]) {
      data.known = [...new Set(keys)];
      baselineDone = true;
    },
    // いま見えている枠の情報を入れ替える。既に見えていた枠は最初の記録(初めて見えた時刻)を保つ。無くなった枠の分は落とす
    setSeen(entries: (SeenInfo & { key: string })[]) {
      const next: Record<string, SeenInfo> = {};
      for (const e of entries) next[e.key] = data.seen[e.key] || e;
      data.seen = next;
    },
    seenInfo: (key: string) => data.seen[key] || null,
    attemptStatus: (key: string) => data.attempted[key]?.status ?? null,
    attemptInfo: (key: string) => {
      const a = data.attempted[key];
      return a ? { ...a } : null;
    },
    markAttempt(key: string, status: string) {
      const errors = (data.attempted[key]?.errors || 0) + (status === 'error' ? 1 : 0);
      data.attempted[key] = { status, at: now(), errors };
    },
    addOwn(entry: OwnEntry) {
      data.own = data.own.filter((o) => o.key !== entry.key);
      data.own.push({ ...entry, at: now() });
    },
    removeOwn(key: string) {
      data.own = data.own.filter((o) => o.key !== key);
    },
    own: () => [...data.own],
    // 古い試行記録・過ぎた自分の予約を落とす
    prune(todayIso?: string) {
      const t = now();
      for (const [k, v] of Object.entries(data.attempted)) if (t - (v.at || 0) > ATTEMPT_KEEP_MS) delete data.attempted[k];
      if (todayIso) data.own = data.own.filter((o) => o.date >= todayIso);
    },
    siteList: () => siteList,
    setSiteList(list: SiteList | null) {
      siteList = list;
    },
    save,
    // テスト・表示用
    snapshot: () => parseJson(JSON.stringify(data)),
  };
}
