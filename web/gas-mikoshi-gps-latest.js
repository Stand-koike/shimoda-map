/**
 * 神輿 GPS「最新位置」読み取り専用エンドポイント — GAS 追加コード案
 * ==========================================================================
 * 【このファイルはまだ本番 GAS に適用されていません】
 * 適用手順は web/MIKOSHI_GPS.md を参照してください。
 *
 * このファイルは、現在の本番 GAS（v4）の内容をそのまま含み、以下の2点だけを
 * 追加した「完全版」です。既存の位置受信の動作は一切変わりません。
 *
 *   追加1: doGet の先頭に `action=latest` の分岐
 *          （Traccar Client からの通常リクエストには action が無いため、
 *            従来どおり saveLocation に流れます）
 *   追加2: mikoshiGpsLatest_() — 「位置ログ」シートから神輿ごとの最新位置を
 *          JSON / JSONP で返す読み取り専用処理
 *
 * デバイスID → 神輿名の対応表は GAS 側でのみ持ち、フロントエンドには
 * デバイスIDを渡しません。シート自体も公開不要です。
 *
 * 使い方:
 *   GET {ウェブアプリURL}?action=latest
 *   GET {ウェブアプリURL}?action=latest&callback=任意のコールバック名  (JSONP)
 *
 * 応答例:
 *   {
 *     "ok": true,
 *     "generatedAt": "2026-07-19T12:34:56+09:00",
 *     "items": [
 *       {
 *         "key": "mikoshi1",
 *         "name": "下田神輿",
 *         "emoji": "🏮",
 *         "lat": 34.6745, "lng": 138.9479,
 *         "gpsTime": "2026-07-19T12:34:40+09:00",
 *         "receivedAt": "2026-07-19T12:34:45+09:00",
 *         "accuracy": 8, "speed": 1.2, "bearing": 90, "battery": 76
 *       }
 *     ]
 *   }
 */

// ======================================================================
// 【追加】神輿 GPS の対応表と読み取り専用エンドポイント
// ======================================================================

/**
 * デバイスID → 神輿の対応表。
 * ここは GAS 側でのみ管理します（フロントエンドの公開コードには出しません）。
 * 'YOUR_DEVICE_ID' を、Traccar Client に設定している実際のデバイスIDに
 * 置き換えてください。神輿が増えたら行を追加します。
 * key はフロント側でマーカーを識別するための任意の文字列（デバイスIDとは別物）。
 */
var MIKOSHI_GPS_DEVICE_MAP = {
  'YOUR_DEVICE_ID': { key: 'mikoshi1', name: '神輿', emoji: '🏮' }
  // 例: '12345678': { key: 'mikoshi2', name: '二番神輿', emoji: '🏮' }
};

function mikoshiGpsLatest_(params) {
  var result = { ok: true, generatedAt: mikoshiGpsIso_(new Date()), items: [] };

  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName('位置ログ');
    if (sheet && sheet.getLastRow() >= 2) {
      var values = sheet.getDataRange().getValues();
      var latestById = {};

      // 列: 0:受信日時 1:デバイスID 2:緯度 3:経度 4:GPS時刻
      //     5:精度(m) 6:速度 7:方角 8:バッテリー(%)
      for (var i = 1; i < values.length; i++) {
        var row = values[i];
        var id = String(row[1] == null ? '' : row[1]).trim();
        if (!id || !MIKOSHI_GPS_DEVICE_MAP[id]) continue;

        var lat = Number(row[2]);
        var lng = Number(row[3]);
        if (!isFinite(lat) || !isFinite(lng)) continue;

        var receivedAt = mikoshiGpsToDate_(row[0]);
        var gpsTime = mikoshiGpsToDate_(row[4]);
        var sortKey = (receivedAt || gpsTime || new Date(0)).getTime();

        if (!latestById[id] || latestById[id]._sortKey < sortKey) {
          latestById[id] = {
            _sortKey: sortKey,
            _id: id,
            lat: lat,
            lng: lng,
            gpsTime: gpsTime,
            receivedAt: receivedAt,
            accuracy: row[5],
            speed: row[6],
            bearing: row[7],
            battery: row[8]
          };
        }
      }

      Object.keys(latestById).forEach(function (id) {
        var r = latestById[id];
        var meta = MIKOSHI_GPS_DEVICE_MAP[id];
        result.items.push({
          key: meta.key || id,
          name: meta.name || '神輿',
          emoji: meta.emoji || '🏮',
          lat: r.lat,
          lng: r.lng,
          gpsTime: r.gpsTime ? mikoshiGpsIso_(r.gpsTime) : '',
          receivedAt: r.receivedAt ? mikoshiGpsIso_(r.receivedAt) : '',
          accuracy: r.accuracy === '' || r.accuracy == null ? '' : Number(r.accuracy),
          speed: r.speed === '' || r.speed == null ? '' : Number(r.speed),
          bearing: r.bearing === '' || r.bearing == null ? '' : Number(r.bearing),
          battery: r.battery === '' || r.battery == null ? '' : Number(r.battery)
        });
      });
    }
  } catch (err) {
    result.ok = false;
    result.error = String(err && err.message ? err.message : err);
  }

  var json = JSON.stringify(result);
  var callback = params && params.callback ? String(params.callback) : '';
  if (/^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(callback)) {
    return ContentService.createTextOutput(callback + '(' + json + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}

function mikoshiGpsToDate_(v) {
  if (v == null || v === '') return null;
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return isNaN(v.getTime()) ? null : v;
  }
  var d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
}

/** JST の ISO 8601 文字列（例: 2026-07-19T12:34:56+09:00） */
function mikoshiGpsIso_(date) {
  return Utilities.formatDate(date, 'Asia/Tokyo', "yyyy-MM-dd'T'HH:mm:ss'+09:00'");
}

// ======================================================================
// 以下は現在の本番 GAS（v4）そのまま。変更したのは doGet の先頭の
// 【追加】分岐のみで、位置受信の動作は変わりません。
// ======================================================================

function doGet(e) {
  var params = (e && e.parameter) || {};
  // 【追加】読み取り専用エンドポイント。action=latest のときだけ分岐し、
  // それ以外（Traccar Client からの通常の位置送信）は従来どおり処理する。
  if (params.action === 'latest') {
    return mikoshiGpsLatest_(params);
  }
  return saveLocation(params);
}

function doPost(e) {
  let data = {};

  try {
    const body = e.postData.contents;
    data = JSON.parse(body);

    // 新形式の位置情報を取り出す
    if (data.location) {
      const loc = data.location;
      const coords = loc.coords || {};

      data = {
        id: data.device_id || data.deviceId || data.id,
        lat: coords.latitude ?? loc.latitude ?? data.lat,
        lon: coords.longitude ?? loc.longitude ?? data.lon,
        timestamp: loc.timestamp || data.timestamp,
        speed: coords.speed ?? data.speed,
        bearing: coords.heading ?? data.bearing,
        altitude: coords.altitude ?? data.altitude,
        accuracy: coords.accuracy ?? data.accuracy,
        batt: data.battery?.level ?? data.batt
      };
    }
  } catch (err) {
    // JSON以外のPOSTは従来形式として処理
    data = e.parameter || {};
  }

  return saveLocation(data);
}

function saveLocation(p) {
  const id = String(p.id || p.deviceid || '');

  if (id !== 'YOUR_DEVICE_ID') {
    // ※適用時は本番で受け付けている実際のデバイスIDに戻してください
    return ContentService.createTextOutput('Invalid device');
  }

  const lat = Number(p.lat);
  const lon = Number(p.lon);

  if (!Number.isFinite(lat) || !Number.isFinite(lon) ||
      lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return ContentService.createTextOutput('Invalid location');
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName('位置ログ');

  if (!sheet) {
    sheet = ss.insertSheet('位置ログ');
    sheet.appendRow([
      '受信日時', 'デバイスID', '緯度', '経度',
      'GPS時刻', '精度(m)', '速度', '方角', 'バッテリー(%)'
    ]);
  }

  let gpsTime = p.timestamp || '';
  if (gpsTime) {
    const n = Number(gpsTime);
    gpsTime = Number.isFinite(n)
      ? new Date(n < 1e12 ? n * 1000 : n)
      : new Date(gpsTime);
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    // 重複防止：直近の行に同じGPS時刻・緯度・経度があれば書き込まない
    if (isDuplicate(sheet, gpsTime, lat, lon)) {
      return ContentService.createTextOutput('OK (duplicate)');
    }
    rememberPoint(gpsTime, lat, lon);
    sheet.appendRow([
      new Date(), id, lat, lon,
      gpsTime, p.accuracy || '',
      p.speed || '', p.bearing || p.heading || '',
      p.batt || ''
    ]);
  } finally {
    lock.releaseLock();
  }

  return ContentService.createTextOutput('OK');
}

function pointKey(gpsTime, lat, lon) {
  const t = gpsTime instanceof Date && !isNaN(gpsTime.getTime())
    ? Math.round(gpsTime.getTime() / 1000)
    : 'notime';
  return 'pt_' + t + '_' + lat.toFixed(7) + '_' + lon.toFixed(7);
}

function rememberPoint(gpsTime, lat, lon) {
  // 6時間だけ覚えておく
  CacheService.getScriptCache().put(pointKey(gpsTime, lat, lon), '1', 21600);
}

function isDuplicate(sheet, gpsTime, lat, lon) {
  // 1. 直近に受け取った点のキャッシュで判定（タイムゾーンや日付型の影響を受けない）
  if (CacheService.getScriptCache().get(pointKey(gpsTime, lat, lon))) {
    return true;
  }

  // 2. キャッシュが消えていた場合の予備：シートの直近50行と比較
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;

  const checkRows = Math.min(50, lastRow - 1);
  const values = sheet.getRange(lastRow - checkRows + 1, 3, checkRows, 3).getValues();
  const t = gpsTime instanceof Date ? gpsTime.getTime() : NaN;

  return values.some(function (row) {
    const sameLat = Math.abs(Number(row[0]) - lat) < 1e-7;
    const sameLon = Math.abs(Number(row[1]) - lon) < 1e-7;
    if (!sameLat || !sameLon) return false;

    const cell = row[2];
    const rowTime = cell instanceof Date ? cell.getTime()
      : (cell ? new Date(cell).getTime() : NaN);

    if (!Number.isFinite(t) || !Number.isFinite(rowTime)) {
      return !Number.isFinite(t) && !Number.isFinite(rowTime);
    }
    // タイムゾーンのずれ（30分単位）があっても同じ時刻とみなす
    const diff = Math.abs(rowTime - t) % 1800000;
    return diff < 1000 || diff > 1800000 - 1000;
  });
}
