// ============================================================
// 状態管理: 前回の空き状況を state.json に保存し、差分(新しい空き)を検出する
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { isArrayOf, isRecord, isSlotKeyFields } from './guard.ts';
import type { Slot } from './types.ts';

// 枠を見分けるのに使う項目
type SlotKeyFields = Pick<Slot, 'facility' | 'date' | 'time'>;

// state.json の中身
interface State {
  updatedAt?: string;
  slots?: SlotKeyFields[];
}

function isState(v: unknown): v is State {
  return isRecord(v) && (v.updatedAt === undefined || typeof v.updatedAt === 'string') && (v.slots === undefined || isArrayOf(v.slots, isSlotKeyFields));
}

const STATE_PATH = path.join(import.meta.dirname, '..', 'state.json');

// 枠を一意に識別するキー
const slotKey = (s: SlotKeyFields): string => `${s.facility}|${s.date}|${s.time}`;

function loadState(): State {
  try {
    const data: unknown = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    if (!isState(data)) throw new Error('state.json の形が想定外です');
    return data;
  } catch {
    return { slots: [] }; // 初回実行時など(読めない・形が違うときも、前回の記録なしとして扱う)
  }
}

// 前回に無く、今回ある枠 = 「新しく出た空き」
function diffNewSlots<T extends SlotKeyFields>(prevState: State, currentSlots: T[]): T[] {
  const prevKeys = new Set((prevState.slots || []).map(slotKey));
  return currentSlots.filter((s) => !prevKeys.has(slotKey(s)));
}

function saveState(currentSlots: Slot[]): void {
  const state: State = {
    updatedAt: new Date().toISOString(),
    slots: currentSlots,
  };
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n');
}

export { loadState, diffNewSlots, saveState, slotKey };
