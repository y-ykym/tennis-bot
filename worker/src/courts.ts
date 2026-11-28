// ============================================================
// コートの台帳。都(都立公園予約システム)とテニスベアで同じコートを指す情報を 1 か所にまとめる。
//
//   parkCode : 都のサイトの公園セレクトの value(lib/config.ts の PARKS.code と同じ)
//   name     : 都のサイト表記の公園名。予約一覧の facility(site.ts の place[0])と完全一致する
//   tbCodes  : テニスベアの place.code の配列。名前が変わっても壊れない安定した ID。
//              1 つの公園がテニスベアではコート別に分かれていることがあるので配列で持つ
//              (例: 有明テニスの森は A/B/C/ショーコートの 4 件、城北中央公園は A/B の 2 件)
//   lat/lng  : 緯度経度。フェーズ6 の天気の取得に使う
//   phone    : 公園のサービスセンター(管理所)の電話番号。フェーズ8 の「きゃんせる」で出す。
//              東京都公園協会「公園へ行こう!」の連絡先一覧(https://www.tokyo-park.or.jp/inquiry/list_park/)の
//              値をそのまま採用した(2026-09-24 確認)。番号が変わったらここだけ直す
//
// 座標はテニスベアの施設マスタ(GET /api/v3/places、認証不要)の値をそのまま採用した
// (2026-09-18 取得)。テニスベアの予定(place.lat/lng)と都の予約で同じ座標になり、
// 同じコートなのに違う天気が出る、という食い違いが起きない。
//
// 公園を増やすときは lib/config.ts の PARKS とこの表の両方に足す
// (持っている項目が違うので、台帳は分けたままにしている。公園コードと公園名がずれたら
//  worker/test/lib-sync.test.mjs が落ちる)。
// ============================================================

import type { Court } from './types.ts';

export const COURTS: Court[] = [
  // tbCodes の横のコメントはテニスベア側の place.name(都の表記と揃っていないため)
  { parkCode: '1040', name: '猿江恩賜公園', tbCodes: ['0100010008'], lat: 35.69048, lng: 139.81919, phone: '03-3631-9732' }, // 猿江恩賜公園
  { parkCode: '1050', name: '亀戸中央公園', tbCodes: ['0100010009'], lat: 35.70064, lng: 139.83786, phone: '03-3636-2558' }, // 亀戸中央公園
  { parkCode: '1160', name: '大島小松川公園', tbCodes: ['0100010020'], lat: 35.69144, lng: 139.84726, phone: '03-3636-9365' }, // 大島小松川公園Ａ
  // 2026-11-05 追加。座標はテニスベアの施設マスタ、電話は「公園へ行こう!」の連絡先一覧(同日確認)
  { parkCode: '1060', name: '木場公園', tbCodes: ['0100010010'], lat: 35.67676, lng: 139.80757, phone: '03-5245-1770' }, // 木場公園
];

// 公園コード → 公園名。予約ボタンの返信文(booking.ts)と除外枠の表示(auto.ts)で使う
export const PARK_NAMES: Record<string, string> = Object.fromEntries(COURTS.map((c) => [c.parkCode, c.name]));

// 都の予約の facility(公園名)から 1 件返す。見つからなければ null。
// サイト表記が変わっても落ちないよう、完全一致 → 部分一致の順に見る
export function courtByFacility(facility: string | null | undefined): Court | null {
  const s = String(facility || '').trim();
  if (!s) return null;
  return COURTS.find((c) => c.name === s) || COURTS.find((c) => s.includes(c.name) || c.name.includes(s)) || null;
}

// テニスベアの place.code から 1 件返す。見つからなければ null(都営以外のコートはここに無い)
export function courtByTbCode(code: string | null | undefined): Court | null {
  const s = String(code || '').trim();
  return s ? COURTS.find((c) => c.tbCodes.includes(s)) || null : null;
}
