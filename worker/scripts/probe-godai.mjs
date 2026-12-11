#!/usr/bin/env node
// ============================================================
// テニススクール(GODAI)のマイページへのログインと「受講予定」の取得を、Worker と同じコード(lib/godai.ts)で
// ローカルから試すスクリプト。Secrets 登録前の確認や、パスワード変更後の疎通確認に使う。
// 読み取りのみ(振替・お休みは送らない)。Google カレンダーにも触らない。
//
// 使い方(worker/ で。会員番号・パスワードは画面に表示されない):
//   read -s "GODAI_USER?会員番号: " && export GODAI_USER
//   read -s "GODAI_PASS?パスワード: " && export GODAI_PASS
//   node scripts/probe-godai.mjs
// ============================================================
import { fetchGodaiLessons } from '../../lib/godai.ts';
import { wantedFromGodai, toJstIso } from '../src/calendar-sync.ts';

const user = process.env.GODAI_USER;
const password = process.env.GODAI_PASS;
if (!user || !password) {
  console.error('環境変数 GODAI_USER と GODAI_PASS を設定してください(使い方はこのファイルの先頭)');
  process.exit(1);
}

const started = Date.now();
try {
  const lessons = await fetchGodaiLessons({ user, password }, { baseUrl: process.env.GODAI_BASE_URL || undefined, log: (m) => console.log(`  ${m}`) });
  console.log(`\n受講予定: ${lessons.length} 件 (${Date.now() - started}ms)`);
  for (const l of lessons) console.log(`  ${l.date} ${l.start} ${l.name}(${l.mark} ${l.attending ? '受講' : 'お休み'})`);
  console.log('\n--- カレンダーに載せる予定 ---');
  for (const w of wantedFromGodai(lessons)) console.log(`  ${toJstIso(w.startMs).slice(0, 16)} 〜 ${toJstIso(w.endMs).slice(11, 16)}  ${w.summary}  [${w.key}]`);
} catch (e) {
  console.error(`\n失敗 (${Date.now() - started}ms): ${e.name}: ${e.message}`);
  process.exit(1);
}
