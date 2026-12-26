// ============================================================
// フェーズ3 自動予約の判断ルール(Pi 側の照会ループと、Actions 側の通知の振り分けが共通で使う)
//
// 要件(docs/PROMPT_フェーズ3_自動予約.md §2)をコードにしたもの。設定値は lib/config.ts の AUTO_BOOKING と PARKS。
//   - ペナルティ期間(利用日 <= 今日 + PENALTY_DAYS)の枠は自動予約しない → 従来どおり通知する
//   - 利用日 = 今日+4 日 の枠は LAST_DAY_DEADLINE(23:35)以降は自動予約しない → 従来どおり通知する
//     ※ 対象かどうかは「見つけた時」と「予約の直前」の両方で判定する(23:59 に見つけて 00:01 に予約すると +3 日になるため)。
//       予約の直前で対象外になった枠は Pi 自身が従来の通知カードを送る(booking/src/auto-runner.ts)
//   - 除外日(A/B 共通、1 日単位)の枠は自動予約せず、通知もしない(2026-09-17 に「通知もしない」へ変更)
//   - 除外枠(LINE からキャンセルした枠・サイトで手放した枠)は自動予約せず、通知もしない
//   - 追加枠(2026-10-25 追加。「せってい」で 日・開始時刻・公園 を 1 枠ずつ選んだもの。A/B 共通・枠単位。2026-11-03 までは「対象に追加した枠」と呼んでいた)は、
//     ペナルティ期間・23:35 の締切・除外日に関係なく自動予約の対象にする(取り消すとペナルティが付くことを本人が承知で選んだ枠)。
//     除外枠(本人が手放した枠)だけはこれより優先する(追加した時点で除外枠からは外れるので、両方に入るのは Pi の古い写しのときだけ)。
//     2026-10-15〜10-25 は「ペナルティ期間でも予約する日」(allowDates。日単位)だったが、枠単位に変えた。
//     2026-11-03: 追加枠は場所と時間を本人が指定したものなので、1 日の上限(MAX_PER_DAY)と「接する別の場所の予定」の判定も掛けない
//     (classifySlot の戻り値 allowed:true で Pi に伝える。時間が重なる予約だけは予約直前に見る。選ぶ時点で予約済みの時間は Worker が出さない)
//   - 同じ利用日に候補が複数あるときは 公園の優先順 → 時間帯の優先順 に並べる
//   - 予約者は利用日の曜日で決める(平日=B、土日祝=A)
//   - その人の同じ日の予定(都の予約・テニスベアのイベント)と時間が重なる候補は見送る(同時にはできない)。時間が接する候補は
//     同じ公園でなければ見送る(別の場所だと移動が間に合わない)。2026-09-24 追加。判定は予約直前に、都の予約一覧と
//     テニスベアの予定を実際に見て行う(booking/src/auto-runner.ts)
//   - 空き通知(Actions)にも同じ制限を掛ける(2026-09-27 追加): A・B どちらかの予定と時間が重なる枠は通知しない。
//     時間が接する枠は同じ公園のものだけ通知する。予定は Worker の GET /auto/plans から取る(check.ts → filterPlaceConflicts)。
//     取れなければ従来どおり全部通知(安全側。除外一覧が取れないときと同じ考え)
//
// 枠キー(除外枠・冪等判定・差分に使う): "<公園コード>|<YYYY-MM-DD>|<HH:MM 開始>"  例 "1160|2026-09-27|13:00"
//   公園名の表記揺れ(「No.1」「公園」の有無)に影響されないよう、名前ではなく公園コードで表す。
//   Worker 側(worker/src/auto.ts)も同じ形式で組む。
//
// TypeScript(Node 標準 + japanese-holidays)。Node が型を消してそのまま動かす。Pi・Actions からは require('…/lib/auto-rules.ts') で読む
// ============================================================
import { PARKS, AUTO_BOOKING } from './config.ts';
import { isPerson } from './guard.ts';
import { isWeekendOrHoliday, startHour } from './filter.ts';
import { daysBetween, jstTodayIso, jstHHMM } from './date.ts';
import type { AutoState, Classification, Exclusions, NormalizedExclusions, Park, Person, PlaceConflict, PlaceRelation, Plan, SlotRef } from './types.ts';

// 振り分けの共通の引数。now(unix ミリ秒)と today(JST の "YYYY-MM-DD")は省くと今
interface ClassifyOptions {
  now?: number;
  today?: string;
  exclusions?: Exclusions | NormalizedExclusions | null;
}

// 通知・自動予約から外した枠と、その理由
interface Suppressed<T> {
  slot: T;
  kind: Classification['kind'] | 'notify_off' | 'conflict';
  reason: string;
  allowed?: boolean;
  plan?: Plan;
}

interface ConflictOptions {
  gapMinutes?: number;
  defaultMinutes?: number;
  overlapOnly?: boolean;
}

// 施設名(サイト表記・「No.1」付き等)または公園コードから PARKS の要素を返す。見つからなければ null
function parkOf(facilityOrCode: string | null | undefined): Park | null {
  const s = String(facilityOrCode ?? '');
  return PARKS.find((p) => p.code === s) || PARKS.find((p) => s.includes(p.keyword)) || null;
}

// "09:00-11:00" / "9:00" / 9 → "09:00"
function startHHMM(timeOrHour: string | number | null | undefined): string | null {
  const h = typeof timeOrHour === 'number' ? timeOrHour : startHour(timeOrHour);
  return h == null ? null : `${String(h).padStart(2, '0')}:00`;
}

// 枠キー。受け付ける形:
//   空き枠   { facility, date, time:'13:00-15:00' }          (lib/scrape.ts の Slot)
//   予約     { facility, date, start:'13:00' }               (予約一覧の行)
//   予約指示 { park:'1160', date, startHour:13 }             (booking/src の slot)
function slotKey(s: SlotRef): string {
  const park = parkOf(s.park ?? s.facility);
  const code = park ? park.code : String(s.park ?? s.facility ?? '?');
  const start = s.start ?? startHHMM(s.startHour ?? s.time);
  return `${code}|${s.date}|${start}`;
}

// 利用日がペナルティ期間(取り消すとペナルティが付く = 自動予約しない期間)か。today は JST の "YYYY-MM-DD"
function isPenaltyPeriod(dateIso: string, todayIso: string = jstTodayIso()): boolean {
  return daysBetween(todayIso, dateIso) <= AUTO_BOOKING.PENALTY_DAYS;
}

// 利用日 = 今日 + PENALTY_DAYS + 1(自動予約の対象のうち、ペナルティなしで取り消せるのが今日 23:59 までの枠)か
function isFreeCancelLastDay(dateIso: string, todayIso: string = jstTodayIso()): boolean {
  return daysBetween(todayIso, dateIso) === AUTO_BOOKING.PENALTY_DAYS + 1;
}

// 利用日 = 今日+4 日 の枠が締切(LAST_DAY_DEADLINE)を過ぎているか。now は unix ミリ秒
function isPastLastDayDeadline(dateIso: string, nowMs: number = Date.now()): boolean {
  return isFreeCancelLastDay(dateIso, jstTodayIso(nowMs)) && jstHHMM(nowMs) >= AUTO_BOOKING.LAST_DAY_DEADLINE;
}

// 利用日の曜日で予約者を決める(平日=B、土日祝=A)
function personFor(dateIso: string): Person {
  return isWeekendOrHoliday(dateIso) ? AUTO_BOOKING.PERSON_BY_DAY.holiday : AUTO_BOOKING.PERSON_BY_DAY.weekday;
}

// 追加枠 1 件の名義。名義を選んでいない枠(2026-12-15 より前の枠を含む)は普段の名義(personFor)
function allowPersonOf(slot: { date: string; person?: string | null | undefined }): Person {
  return isPerson(slot.person) ? slot.person : personFor(slot.date);
}
// 普段の名義でない名義(別名義。2026-12-15)か。別名義の予約は 1 日の上限・乗り換え・手元の予約一覧の外に置く
// (カレンダーと「よやく」には、成立のときに Worker へ知らせて載せる。2026-12-26)
function isGuestPerson(person: string | null | undefined, dateIso: string): boolean {
  return !!person && person !== personFor(dateIso);
}

// 利用日ごとの上限件数(平日 = MAX_PER_DAY、土日祝 = MAX_PER_DAY_HOLIDAY。2026-11-21)
function maxPerDayFor(dateIso: string): number {
  return isWeekendOrHoliday(dateIso) ? AUTO_BOOKING.MAX_PER_DAY_HOLIDAY : AUTO_BOOKING.MAX_PER_DAY;
}

// 除外一覧を照合しやすい形に。exclusions = { dates: ['YYYY-MM-DD'], slots: [{ park|facility, date, start }], allowSlots: [{ park|facility, date, start }] }(Worker の KV の形)
//   allowSlots = 追加枠(無ければ空)。除外枠と同じ枠キーで照合する
function normalizeExclusions(exclusions?: Exclusions | null): NormalizedExclusions {
  const dates = new Set((exclusions?.dates || []).map(String));
  const slots = new Set((exclusions?.slots || []).map(slotKey));
  const allowSlots = new Set((exclusions?.allowSlots || []).map(slotKey));
  const allowPersons = new Map<string, Person>();
  for (const a of exclusions?.allowSlots || []) if (isPerson(a.person)) allowPersons.set(slotKey(a), a.person);
  return { dates, slots, allowSlots, allowPersons };
}

// 1 枠を振り分ける。now(unix ミリ秒)を渡すと、その時刻の JST で「今日」と締切を判定する(見つけた時・予約の直前の両方で呼ぶ)
// 戻り値 { kind, reason }
//   auto          自動予約の対象(Pi が予約する。Actions は通知しない)。追加枠もこれ(allowed:true が付く。reason でも分かる)
//   penalty       ペナルティ期間 → 従来どおり通知(予約ボタン付き)
//   deadline      利用日 = 今日+4 日で LAST_DAY_DEADLINE 以降 → 従来どおり通知
//   excluded_date 除外日 → 自動予約せず、通知もしない
//   excluded_slot 除外枠(人が手放した枠)→ 自動予約せず、通知もしない
//   unknown_park  監視対象の公園に紐づかない(通常は filter で落ちている)→ 従来どおり通知
function isNormalized(exclusions: Exclusions | NormalizedExclusions | null | undefined): exclusions is NormalizedExclusions {
  return !!exclusions && exclusions.dates instanceof Set && exclusions.allowSlots instanceof Set && 'allowPersons' in exclusions && exclusions.allowPersons instanceof Map;
}
function classifySlot(slot: SlotRef, { now = Date.now(), today = jstTodayIso(now), exclusions }: ClassifyOptions = {}): Classification {
  const ex = isNormalized(exclusions) ? exclusions : normalizeExclusions(exclusions);
  const park = parkOf(slot.park ?? slot.facility);
  if (!park) return { kind: 'unknown_park', reason: '監視対象の公園ではない' };
  const key = slotKey(slot);
  if (ex.slots.has(key)) return { kind: 'excluded_slot', reason: '除外枠(LINE からキャンセル済み等)' };
  // 本人が「せってい」で 1 枠ずつ選んだ追加枠は、ペナルティ期間・締切・除外日に関係なく対象(除外枠だけが上で勝つ)。
  // allowed:true は Pi が「1 日の上限・接する別の場所の予定の判定を掛けない」のに使う(2026-11-03)
  if (ex.allowSlots.has(key)) {
    const person = ex.allowPersons.get(key);
    return { kind: 'auto', allowed: true, ...(person ? { person } : {}), reason: isPenaltyPeriod(slot.date, today) ? '「せってい」の追加枠(ペナルティ期間なので取消にはペナルティが付く)' : '「せってい」の追加枠' };
  }
  if (isPenaltyPeriod(slot.date, today)) return { kind: 'penalty', reason: `利用日が今日+${AUTO_BOOKING.PENALTY_DAYS}日以内(ペナルティ期間)` };
  if (isFreeCancelLastDay(slot.date, today) && jstHHMM(now) >= AUTO_BOOKING.LAST_DAY_DEADLINE) {
    return { kind: 'deadline', reason: `利用日が今日+${AUTO_BOOKING.PENALTY_DAYS + 1}日で ${AUTO_BOOKING.LAST_DAY_DEADLINE} を過ぎている(取消の猶予なし)` };
  }
  if (ex.dates.has(slot.date)) return { kind: 'excluded_date', reason: '除外日' };
  return { kind: 'auto', reason: '自動予約の対象' };
}

// 公園の優先順 → 時間帯の優先順(→ 念のため日付)で並べる。同じ利用日の候補を並べるのに使う
function compareCandidates(a: SlotRef, b: SlotRef): number {
  if (a.date !== b.date) return a.date.localeCompare(b.date);
  const pa = parkOf(a.park ?? a.facility)?.priority ?? 99;
  const pb = parkOf(b.park ?? b.facility)?.priority ?? 99;
  if (pa !== pb) return pa - pb;
  const rank = (s: SlotRef): number => {
    const hour = startHour(s.time ?? startHHMM(s.startHour));
    const i = hour == null ? -1 : AUTO_BOOKING.HOUR_PRIORITY.indexOf(hour);
    return i < 0 ? 99 : i;
  };
  return rank(a) - rank(b);
}
function sortCandidates<T extends SlotRef>(slots: T[]): T[] {
  return slots.toSorted(compareCandidates);
}

// 新しく出た空きを、自動予約の候補(利用日ごと・優先順)と見送り(理由付き)に分ける。
// 戻り値 { byDate: Map<date, [{ ...slot, key, park(code), startHour, person }]>, skipped: [{ slot, kind, reason }] }
function planAutoBooking<T extends SlotRef>(newSlots: T[], { now = Date.now(), today = jstTodayIso(now), exclusions }: { now?: number; today?: string; exclusions?: Exclusions | null } = {}) {
  type Candidate = T & { key: string; park: string; facility: string; startHour: number | null; person: Person };
  const ex = normalizeExclusions(exclusions);
  const byDate = new Map<string, Candidate[]>();
  const skipped: Suppressed<T>[] = [];
  for (const slot of sortCandidates(newSlots)) {
    const c = classifySlot(slot, { now, today, exclusions: ex });
    if (c.kind !== 'auto') {
      skipped.push({ slot, ...c });
      continue;
    }
    const park = parkOf(slot.park ?? slot.facility);
    if (!park) continue; // classifySlot が auto を返した = 公園は見つかっている(ここには来ない)
    const cand: Candidate = {
      ...slot,
      key: slotKey(slot),
      park: park.code,
      facility: slot.facility || park.name,
      startHour: slot.startHour ?? startHour(slot.time),
      person: c.person ?? personFor(slot.date), // 追加枠で名義を選んだ枠はその名義(2026-12-15)
    };
    let list = byDate.get(slot.date);
    if (!list) {
      list = [];
      byDate.set(slot.date, list);
    }
    list.push(cand);
  }
  return { byDate, skipped };
}

// Actions 側: 新しい空きのうち LINE に通知するものを選ぶ。
//   autoState = Worker の /auto/state の応答 { alive, active, dates, slots } 。取れなかったときは null(= Pi は死んでいる扱い。安全側)
//   Pi の自動予約が生きて(alive)動いて(active)いれば、自動予約の対象(auto)は通知しない。
//   ペナルティ期間・締切後の枠(Pi が予約しないもの)は通知する。
//   除外日(excluded_date)・除外枠(excluded_slot)は Pi の生死に関係なく通知しない(本人が外した日・手放した枠の空き通知は雑音)。
//   ただし autoState が取れなければ除外一覧も分からないので全部通知
// 戻り値 { notify: Slot[], suppressed: [{ slot, kind, reason }] }
//   autoState.notifyEnabled === false(LINE の「つうちおふ」)なら空き通知カードは全部止める
function splitForNotification<T extends SlotRef>(
  newSlots: T[],
  { now = Date.now(), today = jstTodayIso(now), autoState }: { now?: number; today?: string; autoState?: AutoState | null } = {}
): { notify: T[]; suppressed: Suppressed<T>[]; piAlive: boolean } {
  if (!autoState) return { notify: [...newSlots], suppressed: [], piAlive: false };
  const piAlive = !!(autoState.alive && autoState.active);
  if (autoState.notifyEnabled === false) {
    return { notify: [], suppressed: newSlots.map((slot) => ({ slot, kind: 'notify_off' as const, reason: 'LINE の「つうちおふ」で空き通知を止めている' })), piAlive };
  }
  const ex = normalizeExclusions(autoState);
  const notify: T[] = [];
  const suppressed: Suppressed<T>[] = [];
  for (const slot of newSlots) {
    const c = classifySlot(slot, { now, today, exclusions: ex });
    if (c.kind === 'excluded_slot' || c.kind === 'excluded_date') suppressed.push({ slot, ...c });
    else if (c.kind === 'auto' && piAlive) suppressed.push({ slot, ...c, reason: 'Pi が自動予約する枠' });
    else notify.push(slot);
  }
  return { notify, suppressed, piAlive };
}

// Actions 側: 空きの照会そのものを飛ばすか(2026-12-08 本人決定)。
//   LINE の「つうちおふ」で空き通知を止めていて、Pi の自動予約が生きて動いている間は、Actions が照会しても通知する先が無い。
//   都サイトへの通信を減らすため照会しない(2026-12-01 のサイトのお知らせ「過剰な回数のアクセス」を受けて)。
//   Pi が止まっている・状態が取れないときは従来どおり照会する(受け皿)
function shouldSkipPolling(autoState: AutoState | null | undefined): boolean {
  return !!autoState && autoState.notifyEnabled === false && !!(autoState.alive && autoState.active);
}

// "HH:MM" → その日の 0:00 からの分。読めなければ null
function minutesOf(hhmm: string | null | undefined): number | null {
  const m = String(hhmm ?? '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

// 隣接・重複の判定(2026-09-24 追加)。候補 candidate { park|facility, date, startHour|time } と、その人の予定 plans
// [{ date, start:'HH:MM', end:'HH:MM'|'', park|facility, source? }](都の予約一覧の行、またはテニスベアのイベント)を照合し、
//   - 同じ日で時間が重なる予定があれば、場所を問わず見送り(同時に 2 か所・2 面はできない)
//   - 端が接する(間の空きが gapMinutes 分以下)予定が候補と別の公園にあれば見送り(移動が間に合わない)。同じ公園なら問題なし
// 該当があれば { plan, relation: 'overlap' | 'before'(予定が候補の前) | 'after'(予定が候補の後), reason } を返す。無ければ null。
//   - 公園が分からない予定(都営以外のコート等)は別の場所として扱う
//   - 終了時刻が無い予定は defaultMinutes の長さと仮定する
//   - 候補の長さは 2 時間(サイトの 1 枠)
//   - overlapOnly:true なら時間が重なる予定だけを見て、接する別の場所の予定は見ない(追加枠。場所は本人が指定済み。2026-11-03)
function findPlaceConflict<P extends Plan>(
  candidate: SlotRef,
  plans: P[] | null | undefined,
  { gapMinutes = AUTO_BOOKING.ADJACENT_GAP_MINUTES, defaultMinutes = AUTO_BOOKING.DEFAULT_EVENT_MINUTES, overlapOnly = false }: ConflictOptions = {}
): PlaceConflict<P> | null {
  const cPark = parkOf(candidate.park ?? candidate.facility);
  const cStart = minutesOf(startHHMM(candidate.startHour ?? candidate.time));
  if (!cPark || cStart == null) return null;
  const cEnd = cStart + 120;
  for (const plan of plans || []) {
    if (!plan || plan.date !== candidate.date) continue;
    const pStart = minutesOf(plan.start);
    if (pStart == null) continue;
    const pEnd = minutesOf(plan.end) ?? pStart + defaultMinutes;
    let relation: PlaceRelation | null = null;
    if (pStart < cEnd && cStart < pEnd) relation = 'overlap';
    else if (pEnd <= cStart && cStart - pEnd <= gapMinutes) relation = 'before';
    else if (cEnd <= pStart && pStart - cEnd <= gapMinutes) relation = 'after';
    if (!relation || (overlapOnly && relation !== 'overlap')) continue;
    const pPark = parkOf(plan.park ?? plan.facility);
    const samePark = !!(pPark && pPark.code === cPark.code);
    if (relation !== 'overlap' && samePark) continue;
    const where = plan.facility || (pPark ? pPark.name : '別の場所');
    // label(予約者の呼び名)が付いていれば「太郎のテニスベアの予定」のように誰の予定かも言う(空き通知の振り分けで使う)
    const what = `${plan.label ? `${plan.label}の` : ''}${plan.source === 'tennisbear' ? 'テニスベアの予定' : '予約'}`;
    const when = `${plan.start}${plan.end ? `-${plan.end}` : ''}`;
    if (relation === 'overlap') return { plan, relation, reason: `時間が重なる${what}がある(${when} ${where})。同時にはできないため` };
    return { plan, relation, reason: `${relation === 'before' ? '直前' : '直後'}に別の場所の${what}がある(${when} ${where})。移動が間に合わないため` };
  }
  return null;
}

// 乗り換え(2026-11-22 本人指示): その日が既に上限まで埋まっているとき、候補 candidate がいまの予約より優先順の高い公園なら、
// 候補を先に予約してから、優先順のいちばん低い予約を取り消す。ここでは「取り消す予約」を 1 件選ぶ(無ければ null)。
//   reservations   = その人の同じ日の都の予約 [{ date, start, end, park|facility, id? }]
//   protectedPlans = 取り消してはいけない時間帯の予定(A・B のテニスベアのイベント。そのコートで主催・参加している)
// 選べる予約の条件:
//   - 公園が候補より優先順が低い(PARKS の priority が大きい)。公園が分からない予約は対象外
//   - 候補と時間が重ならない(都のサイトは同じ人の同じ時間の 2 件目を断るので、先に予約ができない。本人決定: 時間が違う枠だけ)
//   - テニスベアの予定と時間が重ならない
//   - その予約を除いた残りの予約と候補が、重なり・「接していて別の公園」にならない(findPlaceConflict と同じ決まり)
// 複数あれば 公園の優先順が低い方 → 時間帯の優先順が低い方 を選ぶ。
// ペナルティ期間かどうかはここでは見ない(候補が自動予約の対象 = 利用日が今日+4 日以降、であることを呼び出し側が確かめている。同じ日なので取消も無料)
// sameTime = true(2026-11-26): 逆に「候補と時間が重なる予約」だけを選ぶ。もう一人の名義で候補を先に取ってから取り消す、名義を替えた乗り換え用
function pickUpgradeVictim<R extends Plan>(
  candidate: SlotRef,
  reservations: R[] | null | undefined,
  { protectedPlans = [], defaultMinutes = AUTO_BOOKING.DEFAULT_EVENT_MINUTES, sameTime = false }: { protectedPlans?: Plan[]; defaultMinutes?: number; sameTime?: boolean } = {}
): R | null {
  const cPark = parkOf(candidate.park ?? candidate.facility);
  const cStart = minutesOf(startHHMM(candidate.startHour ?? candidate.time));
  if (!cPark || cStart == null) return null;
  const cEnd = cStart + 120;
  const sameDay = (reservations || []).filter((r) => r && r.date === candidate.date);
  const span = (p: Plan): [number, number] | null => {
    const s = minutesOf(p.start);
    return s == null ? null : [s, minutesOf(p.end) ?? s + defaultMinutes];
  };
  const hourRank = (r: Plan): number => {
    const hour = startHour(r.start);
    const i = hour == null ? -1 : AUTO_BOOKING.HOUR_PRIORITY.indexOf(hour);
    return i < 0 ? 99 : i;
  };
  const options: { r: R; priority: number; rank: number }[] = [];
  for (const r of sameDay) {
    const rPark = parkOf(r.park ?? r.facility);
    const t = span(r);
    if (!rPark || !t || rPark.priority <= cPark.priority) continue;
    const overlaps = t[0] < cEnd && cStart < t[1];
    if (sameTime ? !overlaps : overlaps) continue;
    if (overlapsAny(r, protectedPlans, defaultMinutes)) continue;
    options.push({ r, priority: rPark.priority, rank: hourRank(r) });
  }
  options.sort((a, b) => b.priority - a.priority || b.rank - a.rank);
  for (const o of options) {
    if (!findPlaceConflict(candidate, sameDay.filter((r) => r !== o.r))) return o.r;
  }
  return null;
}

// 上限前の乗り換え(2026-11-30 本人指示): 候補 candidate とぶつかる(時間が重なる・接していて別の公園。findPlaceConflict と同じ決まり)
// その日の予約を全部選ぶ。候補を先に予約してから、選んだ予約を全部取り消す(件数が減ってもよい。時間のずれは問わない)。
//   戻り値: ぶつかる予約の配列(無ければ [])。1 件でも取り消せない予約がぶつかるなら null(乗り換えない)
//   取り消せない予約: 公園が候補と同じか上位・公園が分からない・テニスベアの予定(protectedPlans)と時間が重なる
// 予約する名義(時間が重なる予約と同じ名義では都のサイトが断る)は呼び出し側が決める
function pickConflictVictims<R extends Plan>(
  candidate: SlotRef,
  reservations: R[] | null | undefined,
  { protectedPlans = [], defaultMinutes = AUTO_BOOKING.DEFAULT_EVENT_MINUTES }: { protectedPlans?: Plan[]; defaultMinutes?: number } = {}
): R[] | null {
  const cPark = parkOf(candidate.park ?? candidate.facility);
  if (!cPark) return null;
  const victims: R[] = [];
  for (const r of (reservations || []).filter((x) => x && x.date === candidate.date)) {
    if (!findPlaceConflict(candidate, [r], { defaultMinutes })) continue;
    const rPark = parkOf(r.park ?? r.facility);
    if (!rPark || rPark.priority <= cPark.priority) return null;
    if (overlapsAny(r, protectedPlans, defaultMinutes)) return null;
    victims.push(r);
  }
  return victims;
}

// 予定 plan が others のどれかと時間が重なるか(同じ日だけ見る)
function overlapsAny(plan: Plan, others: Plan[] | null | undefined, defaultMinutes: number): boolean {
  const span = (p: Plan): [number, number] | null => {
    const s = minutesOf(p.start);
    return s == null ? null : [s, minutesOf(p.end) ?? s + defaultMinutes];
  };
  const t = span(plan);
  if (!t) return false;
  return (others || []).some((p) => {
    const q = p && p.date === plan.date ? span(p) : null;
    return !!q && q[0] < t[1] && t[0] < q[1];
  });
}

// Actions 側(2026-09-27): 通知する枠を A・B の予定と突き合わせ、時間が重なる枠と「接していて別の公園」の枠を落とす。
//   plans = Worker の GET /auto/plans の plans([{ person, label, source, date, start, end, park, facility }]。A・B 両方の
//   都の予約とテニスベアの予定を 1 本にしたもの)。null/undefined(取れなかった)なら何も落とさない(安全側 = 従来どおり全部通知)。
//   同じ公園に接しているだけの枠は通知する(自動予約の判定 findPlaceConflict と同じルール)
// 戻り値 { notify: Slot[], suppressed: [{ slot, kind: 'conflict', reason, plan }] }
function filterPlaceConflicts<T extends SlotRef>(slots: T[], plans: Plan[] | null | undefined, opts?: ConflictOptions): { notify: T[]; suppressed: Suppressed<T>[] } {
  if (!Array.isArray(plans)) return { notify: [...slots], suppressed: [] };
  const notify: T[] = [];
  const suppressed: Suppressed<T>[] = [];
  for (const slot of slots) {
    const hit = findPlaceConflict(slot, plans, opts);
    if (hit) suppressed.push({ slot, kind: 'conflict', reason: hit.reason, plan: hit.plan });
    else notify.push(slot);
  }
  return { notify, suppressed };
}

// (除外一覧の掃除 pruneExclusions は Worker の worker/src/auto.ts にだけある。KV を読み書きするのは Worker だけで、
//  ここにあった同名の関数は Pi・Actions のどこからも呼ばれていなかったので 2026-11-28 に消した)

export {
  parkOf,
  startHHMM,
  slotKey,
  isPenaltyPeriod,
  isFreeCancelLastDay,
  isPastLastDayDeadline,
  personFor,
  allowPersonOf,
  isGuestPerson,
  maxPerDayFor,
  normalizeExclusions,
  classifySlot,
  sortCandidates,
  planAutoBooking,
  splitForNotification,
  shouldSkipPolling,
  findPlaceConflict,
  pickUpgradeVictim,
  pickConflictVictims,
  filterPlaceConflicts,
};
