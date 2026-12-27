/**
 * 神輿 GPS 実位置表示（準備実装・既定では無効）
 *
 * Traccar Client → Cloudflare Worker → GAS → 「位置ログ」シートに記録された
 * 神輿の実位置を、メインマップ上に表示するためのモジュールです。
 *
 * 【重要】このファイルは config.js の CONFIG.MIKOSHI_GPS.enabled が true の
 * ときだけ index.html から動的 import されます。無効の間はこのファイル自体が
 * 読み込まれず、ネットワークリクエストも一切発生しません。
 *
 * 接続手順は web/MIKOSHI_GPS.md を参照してください。
 *
 * データソースは2方式（CONFIG.MIKOSHI_GPS.source で切替）:
 *   - 'gas'（推奨）: GAS の読み取り専用エンドポイント（gas-mikoshi-gps-latest.js）
 *     から「神輿ごとの最新位置」だけを JSONP で取得。位置ログのシートは
 *     非公開のままでよく、デバイスIDもフロントには渡りません。
 *   - 'gviz': 位置ログのスプレッドシートを gviz（Visualization API）で直接読む。
 *     シートを「リンクを知っている全員が閲覧可」に公開する必要があります。
 *
 * iOS の仕様上、端末が静止していると Traccar Client の送信が止まることがある
 * ため、最新位置には必ず「最終更新からの経過時間」を併せて表示し、
 * 一定時間更新が無ければ鮮度低下（半透明＋注記）／非表示にします。
 */

const MARKER_CLASS = 'mikoshi-gps-marker';
const STYLE_ID = 'mikoshi-gps-style';

/** @type {import('mapbox-gl').Map | null} */
let map = null;
/** @type {Map<string, import('mapbox-gl').Marker>} 神輿キー → マーカー */
const markers = new Map();
/** @type {number | null} */
let pollTimer = null;
/** @type {boolean} */
let destroyed = false;

function cfg() {
  const c =
    (typeof window !== 'undefined' && window.__SHIMODA_MAP_CONFIG__) || {};
  return c.MIKOSHI_GPS || {};
}

function escapeHtml_(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 相対時刻（index.html の既存表記に合わせた簡易版） */
function relativeJa_(date, nowMs) {
  if (!date || isNaN(date.getTime())) return '時刻不明';
  const diffMs = nowMs - date.getTime();
  if (diffMs < 0) return 'たった今';
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return 'たった今';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分前`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}時間前`;
  return `${Math.floor(h / 24)}日前`;
}

function timeFmt_(date) {
  if (!date || isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('ja-JP', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'Asia/Tokyo'
  });
}

/**
 * gviz / GAS が返す日時候補を Date に変換する（自己完結用に最小限のパーサ）。
 * 対応: Date / gviz の "Date(y,m,d,h,mi,s)" 文字列 / ISO 文字列 / 数値(エポックミリ秒)
 */
function parseDate_(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  if (typeof v === 'number' && isFinite(v)) {
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : d;
  }
  if (typeof v === 'string') {
    const m = v.match(
      /^Date\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+))?\s*\)$/
    );
    if (m) {
      // gviz の月は 0 始まり。シートのタイムゾーン（JST想定）の壁時計として扱う
      const d = new Date(
        Number(m[1]),
        Number(m[2]),
        Number(m[3]),
        Number(m[4] || 0),
        Number(m[5] || 0),
        Number(m[6] || 0)
      );
      return isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function ensureStyle_() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.${MARKER_CLASS} { cursor: pointer; }
.${MARKER_CLASS} .mkgps-pin {
  display: flex; align-items: center; gap: 4px;
  background: #C62828; color: #fff;
  border: 2px solid #fff; border-radius: 999px;
  padding: 3px 9px 3px 6px;
  font-size: 13px; font-weight: 700; line-height: 1.2; white-space: nowrap;
  box-shadow: 0 2px 8px rgba(0,0,0,.35);
}
.${MARKER_CLASS} .mkgps-pin .mkgps-emoji { font-size: 15px; }
.${MARKER_CLASS}.mkgps-stale { opacity: .45; filter: grayscale(.5); }
.${MARKER_CLASS} .mkgps-age {
  display: block; text-align: center; margin-top: 2px;
  font-size: 10px; font-weight: 700; color: #C62828;
  text-shadow: 0 1px 2px #fff, 0 0 4px #fff;
}
.mkgps-popup { font-size: 13px; line-height: 1.6; max-width: 240px; }
.mkgps-popup .mkgps-name { font-weight: 700; font-size: 14px; }
.mkgps-popup .mkgps-stale-note { color: #B71C1C; font-weight: 700; }
.mkgps-popup table { border-collapse: collapse; margin-top: 4px; }
.mkgps-popup th { text-align: left; font-weight: 400; color: #666; padding-right: 8px; }
`;
  document.head.appendChild(style);
}

// ----------------------------------------------------------------
// データ取得: GAS エンドポイント方式（JSONP）
// ----------------------------------------------------------------

let jsonpSeq = 0;

/** 接続先は https の GAS /exec URL のみ許可する（設定ミス・意図しない接続先の防止） */
function isAllowedGasUrl_(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && /(^|\.)script\.google\.com$/.test(u.hostname);
  } catch (_) {
    return false;
  }
}

function fetchViaGas_(conf) {
  return new Promise((resolve, reject) => {
    if (!isAllowedGasUrl_(conf.gasUrl)) {
      reject(new Error('MIKOSHI_GPS.gasUrl が未設定、または許可されていないURLです'));
      return;
    }
    const cbName = `__mikoshiGpsCb_${Date.now()}_${jsonpSeq++}`;
    const script = document.createElement('script');
    let settled = false;
    const timer = setTimeout(() => done(new Error('GAS 応答タイムアウト')), 15000);

    function done(err, data) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        delete window[cbName];
      } catch (_) {
        window[cbName] = undefined;
      }
      if (script.parentNode) script.parentNode.removeChild(script);
      if (err) reject(err);
      else resolve(data);
    }

    window[cbName] = (json) => done(null, json);
    const sep = conf.gasUrl.includes('?') ? '&' : '?';
    script.src = `${conf.gasUrl}${sep}action=latest&callback=${cbName}&_=${Date.now()}`;
    script.onerror = () => done(new Error('GAS エンドポイントの読み込みに失敗しました'));
    document.head.appendChild(script);
  });
}

/** GAS 応答 → 共通形式 [{ key, name, emoji, lat, lng, gpsTime, receivedAt, accuracy, speed, bearing, battery }] */
function normalizeGasItems_(json) {
  const items = Array.isArray(json?.items) ? json.items : [];
  return items
    .map((it, i) => {
      if (it?.lat == null || it?.lat === '' || it?.lng == null || it?.lng === '') return null;
      const lat = Number(it.lat);
      const lng = Number(it.lng);
      if (!isFinite(lat) || !isFinite(lng)) return null;
      return {
        key: String(it.key || it.name || `mikoshi_${i}`),
        name: String(it.name || '神輿'),
        emoji: String(it.emoji || '🏮'),
        lat,
        lng,
        gpsTime: parseDate_(it.gpsTime),
        receivedAt: parseDate_(it.receivedAt) || parseDate_(it.gpsTime),
        accuracy: it.accuracy != null && it.accuracy !== '' ? Number(it.accuracy) : null,
        speed: it.speed != null && it.speed !== '' ? Number(it.speed) : null,
        bearing: it.bearing != null && it.bearing !== '' ? Number(it.bearing) : null,
        battery: it.battery != null && it.battery !== '' ? Number(it.battery) : null
      };
    })
    .filter(Boolean);
}

// ----------------------------------------------------------------
// データ取得: gviz 方式（位置ログシートを直接読む）
// ----------------------------------------------------------------

function fetchViaGviz_(conf) {
  return new Promise((resolve, reject) => {
    if (!conf.sheetId) {
      reject(new Error('MIKOSHI_GPS.sheetId が未設定です'));
      return;
    }
    const cbName = `__mikoshiGpsGvizCb_${Date.now()}_${jsonpSeq++}`;
    const script = document.createElement('script');
    let settled = false;
    const timer = setTimeout(() => done(new Error('シート応答タイムアウト')), 15000);

    function done(err, data) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        delete window[cbName];
      } catch (_) {
        window[cbName] = undefined;
      }
      if (script.parentNode) script.parentNode.removeChild(script);
      const old = document.getElementById('gviz-mikoshi-gps-script');
      if (old) old.remove();
      if (err) reject(err);
      else resolve(data);
    }

    window[cbName] = (json) => done(null, json);
    script.id = 'gviz-mikoshi-gps-script';
    const sheetParam = encodeURIComponent(conf.sheetName || '位置ログ');
    // 全行取得を避けるため、受信日時の新しい順に最大 500 行だけ取得する
    const tq = encodeURIComponent('select A,B,C,D,E,F,G,H,I order by A desc limit 500');
    script.src =
      `https://docs.google.com/spreadsheets/d/${encodeURIComponent(conf.sheetId)}/gviz/tq` +
      `?tqx=responseHandler:${cbName}&sheet=${sheetParam}&tq=${tq}&_=${Date.now()}`;
    script.onerror = () =>
      done(new Error('位置ログシートの取得に失敗しました（公開設定を確認してください）'));
    document.body.appendChild(script);
  });
}

/**
 * 「位置ログ」シートの行群 → デバイスごとの最新1件。
 * 列 (0-index): 0:受信日時 1:デバイスID 2:緯度 3:経度 4:GPS時刻
 *               5:精度(m) 6:速度 7:方角 8:バッテリー(%)
 * デバイスID→神輿名の対応は conf.devices（[{ id, name, emoji }]）で与える。
 * 対応表に無いデバイスは表示しない（意図しない端末を出さないため）。
 */
function latestPerDeviceFromRows_(rows, conf) {
  const devices = Array.isArray(conf.devices) ? conf.devices : [];
  const byId = new Map();
  for (const d of devices) {
    if (d && d.id != null && String(d.id).trim() !== '') {
      byId.set(String(d.id).trim(), d);
    }
  }
  if (!byId.size) return [];

  const latest = new Map();
  for (const row of rows || []) {
    const c = row?.c;
    if (!c) continue;
    // gviz の tq クエリ使用時は先頭行にヘッダーが混ざる場合があるため数値チェックで除外
    const deviceId = c[1]?.v != null ? String(c[1].v).trim() : '';
    if (!deviceId || !byId.has(deviceId)) continue;
    if (c[2]?.v == null || c[2]?.v === '' || c[3]?.v == null || c[3]?.v === '') continue;
    const lat = Number(c[2].v);
    const lng = Number(c[3].v);
    if (!isFinite(lat) || !isFinite(lng)) continue;
    const receivedAt = parseDate_(c[0]?.v);
    const gpsTime = parseDate_(c[4]?.v);
    const sortKey = (receivedAt || gpsTime)?.getTime() ?? 0;
    const prev = latest.get(deviceId);
    if (prev && prev._sortKey >= sortKey) continue;
    const dev = byId.get(deviceId);
    latest.set(deviceId, {
      _sortKey: sortKey,
      key: deviceId,
      name: String(dev.name || '神輿'),
      emoji: String(dev.emoji || '🏮'),
      lat,
      lng,
      gpsTime,
      receivedAt: receivedAt || gpsTime,
      accuracy: c[5]?.v != null && c[5]?.v !== '' ? Number(c[5].v) : null,
      speed: c[6]?.v != null && c[6].v !== '' ? Number(c[6].v) : null,
      bearing: c[7]?.v != null && c[7].v !== '' ? Number(c[7].v) : null,
      battery: c[8]?.v != null && c[8]?.v !== '' ? Number(c[8].v) : null
    });
  }
  return [...latest.values()].map(({ _sortKey, ...rest }) => rest);
}

// ----------------------------------------------------------------
// マーカー描画
// ----------------------------------------------------------------

function markerElement_(item) {
  const root = document.createElement('div');
  root.className = MARKER_CLASS;
  root.innerHTML =
    `<span class="mkgps-pin"><span class="mkgps-emoji">${escapeHtml_(item.emoji)}</span>` +
    `${escapeHtml_(item.name)}</span><span class="mkgps-age"></span>`;
  return root;
}

function popupHtml_(item, conf, nowMs) {
  const refTime = item.gpsTime || item.receivedAt;
  const ageSec = refTime ? (nowMs - refTime.getTime()) / 1000 : Infinity;
  const stale = ageSec > (conf.staleAfterSec ?? 900);
  const rows = [];
  if (refTime) {
    rows.push(
      `<tr><th>最終更新</th><td>${escapeHtml_(relativeJa_(refTime, nowMs))}（${escapeHtml_(timeFmt_(refTime))}）</td></tr>`
    );
  }
  if (item.accuracy != null && isFinite(item.accuracy)) {
    rows.push(`<tr><th>精度</th><td>約 ${Math.round(item.accuracy)} m</td></tr>`);
  }
  if (item.battery != null && isFinite(item.battery)) {
    rows.push(`<tr><th>バッテリー</th><td>${Math.round(item.battery)}%</td></tr>`);
  }
  const staleNote = stale
    ? `<div class="mkgps-stale-note">更新が止まっています。停車中は iPhone の仕様で送信が止まることがあります。</div>`
    : '';
  return (
    `<div class="mkgps-popup"><div class="mkgps-name">${escapeHtml_(item.emoji)} ${escapeHtml_(item.name)}（GPS実位置）</div>` +
    `${staleNote}<table>${rows.join('')}</table></div>`
  );
}

function renderItems_(items, conf) {
  if (!map || destroyed) return;
  const Mb = window.mapboxgl;
  if (!Mb) return;
  const nowMs = Date.now();
  const staleAfterSec = conf.staleAfterSec ?? 900;
  const hideAfterSec = conf.hideAfterSec ?? 7200;
  const seen = new Set();

  for (const item of items) {
    const refTime = item.gpsTime || item.receivedAt;
    const ageSec = refTime ? (nowMs - refTime.getTime()) / 1000 : Infinity;
    if (hideAfterSec > 0 && ageSec > hideAfterSec) continue;
    seen.add(item.key);

    let marker = markers.get(item.key);
    if (!marker) {
      marker = new Mb.Marker({ element: markerElement_(item), anchor: 'bottom' })
        .setLngLat([item.lng, item.lat])
        .addTo(map);
      markers.set(item.key, marker);
    } else {
      marker.setLngLat([item.lng, item.lat]);
    }

    const el = marker.getElement();
    el.classList.toggle('mkgps-stale', ageSec > staleAfterSec);
    const ageEl = el.querySelector('.mkgps-age');
    if (ageEl) ageEl.textContent = refTime ? relativeJa_(refTime, nowMs) : '';
    marker.setPopup(
      new Mb.Popup({ offset: 28, closeOnClick: false }).setHTML(popupHtml_(item, conf, nowMs))
    );
  }

  // 今回取得できなかった神輿のマーカーは除去する
  for (const [key, marker] of markers) {
    if (!seen.has(key)) {
      marker.remove();
      markers.delete(key);
    }
  }
}

async function fetchAndRender_() {
  const conf = cfg();
  if (!conf.enabled) return;
  try {
    let items;
    if ((conf.source || 'gas') === 'gviz') {
      const json = await fetchViaGviz_(conf);
      items = latestPerDeviceFromRows_(json?.table?.rows || [], conf);
    } else {
      const json = await fetchViaGas_(conf);
      items = normalizeGasItems_(json);
    }
    renderItems_(items, conf);
  } catch (err) {
    console.warn('[MikoshiGPS] 位置の取得に失敗しました', err);
  }
}

/**
 * メインマップへ接続する。index.html から
 *   CONFIG.MIKOSHI_GPS.enabled === true
 * のときだけ呼び出される想定（それ以外のときはこの関数自体が実行されない）。
 * @param {import('mapbox-gl').Map} mapboxMap
 */
export function attachMikoshiGps(mapboxMap) {
  const conf = cfg();
  if (!conf.enabled) return;
  if (!mapboxMap) return;
  destroyed = false;
  map = mapboxMap;
  ensureStyle_();
  fetchAndRender_();
  const interval = Number(conf.pollIntervalMs) > 0 ? Number(conf.pollIntervalMs) : 60000;
  clearInterval(pollTimer);
  pollTimer = setInterval(fetchAndRender_, interval);
  console.info('[MikoshiGPS] 神輿GPS実位置の表示を開始しました（間隔 ' + interval + 'ms）');
}

/** 単体テスト用に内部ロジックを公開（実行時の動作には影響しない） */
export const __testables = {
  parseDate_,
  latestPerDeviceFromRows_,
  normalizeGasItems_,
  relativeJa_,
  isAllowedGasUrl_
};

/** 表示を止めてマーカーをすべて外す（通常は使用しない。コンソールからの手動停止用） */
export function detachMikoshiGps() {
  destroyed = true;
  clearInterval(pollTimer);
  pollTimer = null;
  for (const marker of markers.values()) marker.remove();
  markers.clear();
  map = null;
}
