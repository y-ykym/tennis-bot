// ============================================================
// 起動のたびに「どの版のコードが・どの設定で動いているか」を記録に残すための材料(2026-11-24)
//
// 記録(auto-events.jsonl)を改修の前後で比べるとき、いつから新しい版が動いていたかが記録の側に無く、
// 反映した時刻を人の記憶と照らしていた(2026-11-24)。起動時に boot を 1 行書いておけば、記録だけで境目が分かる。
//
//   codeHash(dirs)              dirs の下の .js / .mjs / .ts(lib/ は 2026-11-28 から TypeScript)の中身から作る短い印(10 文字)。コードが 1 文字でも変われば変わる。
//                               手元でも同じ値になる: node -e "import('./booking/src/boot-info.ts').then(m=>console.log(m.codeHash(m.CODE_DIRS)))"
//   configSnapshot(env, names)  names にある環境変数のうち、設定されているものだけを拾う(秘密の値は names に入れない)
// ============================================================
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// コンテナでも手元でも同じ並び: リポジトリの lib/・booking/src/・booking/server/
export const CODE_DIRS = [path.join(HERE, '../../lib'), HERE, path.join(HERE, '../server')];

// 動きを切り替える設定だけ(利用者番号・パスワード・鍵・URL は入れない)
// prettier-ignore
export const CONFIG_NAMES = [
  'AUTO_BOOKING', 'FAST_PATH', 'BROWSER_WARM', 'WARM_PRESEARCH_PARK', 'WARM_SEARCH_HTTP', 'AUTO_SCRAPE_WEEKS', 'AUTO_SCRAPE_LIST',
  'AUTO_LIST_RECHECK_EMPTY', 'AUTO_LIST_RETRY_SAME', 'AUTO_SKIP_LIST', 'AUTO_UPGRADE', 'AUTO_UPGRADE_CROSS', 'NIGHT_HOLD', 'STEP_TIMEOUT_MS', 'APPLY_TIMEOUT_MS',
];

function listFiles(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p));
    else if (/\.(js|mjs|ts)$/.test(e.name)) out.push(p);
  }
  return out;
}

export function codeHash(dirs: string[] = CODE_DIRS): string {
  const h = crypto.createHash('sha1');
  for (const dir of dirs) {
    // 置き場所(絶対パス)に依らないよう、dir からの相対パスの順に並べる
    for (const rel of listFiles(dir).map((f) => path.relative(dir, f)).toSorted()) {
      h.update(`${rel}\n`);
      h.update(fs.readFileSync(path.join(dir, rel)));
    }
  }
  return h.digest('hex').slice(0, 10);
}

export function configSnapshot(env: Record<string, string | undefined> = process.env, names: string[] = CONFIG_NAMES): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of names) {
    const v = env[n];
    if (v != null && v !== '') out[n] = String(v);
  }
  return out;
}
