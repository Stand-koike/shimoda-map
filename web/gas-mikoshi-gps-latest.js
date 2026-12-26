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
 *   追加3: 「端末リスト」シートによる匿名端末の複数登録
 *          （シートが無い間は従来どおり単一デバイスのみ受付。コード編集なしで
 *            端末の追加・無効化・ID差し替えができます）
 *   追加4: セキュリティ硬化（いずれも既定では現行どおりの動作）
 *          - latest 応答の30秒キャッシュ＋走査行数の上限（クォータ保護）
 *          - 応答項目の最小化（バッテリーは既定で返さない。デバイスIDは返さない）
 *          - 書き込み側の共有シークレット検証フック（スクリプトプロパティ
 *            未設定の間は無効。段階導入の手順は web/MIKOSHI_GPS.md）
 *          - 座標・時刻の妥当性ガード（定数を設定したときだけ有効）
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
 *         "accuracy": 8
 *       }
 *     ]
 *   }
 *   （バッテリーは MIKOSHI_GPS_INCLUDE_BATTERY=true のときだけ追加されます）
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

/** latest 応答のキャッシュ秒数。連打されてもシート全読みはこの間隔まで */
var MIKOSHI_GPS_LATEST_CACHE_SEC = 30;
/** latest が走査する最大行数（末尾から）。履歴が増えても処理量に上限を付ける */
var MIKOSHI_GPS_LATEST_MAX_ROWS = 2000;
/**
 * 応答にバッテリー残量を含めるか。既定 false（公開する必要がない情報は出さない）。
 * 地図側のポップアップは「値があれば表示」なので、false の間は表示されません。
 */
var MIKOSHI_GPS_INCLUDE_BATTERY = false;

function mikoshiGpsLatest_(params) {
  // 連打対策: 短時間の再リクエストにはキャッシュを返す。
  // 位置受信（saveLocation）と同じ実行クォータを共有するため、読み取り側が
  // クォータを食い潰して受信が止まる事態を避ける目的もあります。
  var cache = CacheService.getScriptCache();
  var cacheKey = 'mikoshi_gps_latest_v1';
  var cached = cache.get(cacheKey);
  if (cached) {
    return mikoshiGpsRespond_(cached, params);
  }

  var result = { ok: true, generatedAt: mikoshiGpsIso_(new Date()), items: [] };

  try {
    // 表示対象は「端末リスト」シート（あれば）または対応表から決まる
    var targets = mikoshiGpsDisplayTargets_();
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName('位置ログ');
    if (sheet && sheet.getLastRow() >= 2) {
      // 走査は末尾 MIKOSHI_GPS_LATEST_MAX_ROWS 行までに制限する
      var lastRow = sheet.getLastRow();
      var startRow = Math.max(2, lastRow - MIKOSHI_GPS_LATEST_MAX_ROWS + 1);
      var numRows = lastRow - startRow + 1;
      var values = sheet.getRange(startRow, 1, numRows, 9).getValues();
      var latestById = {};

      // 列: 0:受信日時 1:デバイスID 2:緯度 3:経度 4:GPS時刻
      //     5:精度(m) 6:速度 7:方角 8:バッテリー(%)
      //     （values は2行目以降のみを含むため i=0 から走査する）
      for (var i = 0; i < values.length; i++) {
        var row = values[i];
        var id = String(row[1] == null ? '' : row[1]).trim();
        if (!id || !targets[id]) continue;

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
        var meta = targets[id];
        // 公開する項目は地図表示に必要なものだけに絞る。
        // デバイスIDそのものは絶対に含めない（key は別名）。
        // 端末リストの E列（名称・内部用）は読み取っていないため、応答に含まれることはない。
        var item = {
          key: meta.key || 'mikoshi',
          name: meta.name || '神輿',
          emoji: meta.emoji || '🏮',
          lat: r.lat,
          lng: r.lng,
          gpsTime: r.gpsTime ? mikoshiGpsIso_(r.gpsTime) : '',
          receivedAt: r.receivedAt ? mikoshiGpsIso_(r.receivedAt) : '',
          accuracy: r.accuracy === '' || r.accuracy == null ? '' : Number(r.accuracy)
        };
        if (MIKOSHI_GPS_INCLUDE_BATTERY) {
          item.battery = r.battery === '' || r.battery == null ? '' : Number(r.battery);
        }
        result.items.push(item);
      });
    }
  } catch (err) {
    // 内部エラーの詳細は応答に含めない（ログにのみ残す）
    console.error('[MikoshiGPS] latest の生成に失敗', err);
    result.ok = false;
    result.error = 'internal error';
  }

  var json = JSON.stringify(result);
  if (result.ok) {
    try {
      cache.put(cacheKey, json, MIKOSHI_GPS_LATEST_CACHE_SEC);
    } catch (cacheErr) {
      console.warn('[MikoshiGPS] latest キャッシュ保存に失敗', cacheErr);
    }
  }
  return mikoshiGpsRespond_(json, params);
}

/** JSON 文字列を JSON / JSONP で返す。callback は識別子パターンの場合のみ許可 */
function mikoshiGpsRespond_(json, params) {
  var callback = params && params.callback ? String(params.callback) : '';
  if (/^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(callback)) {
    return ContentService.createTextOutput(callback + '(' + json + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * 【任意・既定では無効】書き込み側の共有シークレット検証
 *
 * 現行の認証はデバイスIDのみです。デバイスIDが漏れると、送信元URLを知る誰もが
 * 偽の位置を書き込めてしまいます（なりすまし）。これを防ぐ追加策として、
 * 送信に共有シークレット（合言葉）を要求できるようにするフックです。
 *
 * 有効化の手順（段階導入。本番へはまだ適用しないでください）:
 *   1. GAS の「プロジェクトの設定 → スクリプト プロパティ」に
 *      MIKOSHI_GPS_WRITE_SECRET = （推測されにくい長い文字列）を追加する
 *   2. 送信経路（Cloudflare Worker の転送処理）で、転送リクエストに
 *      token=<同じ文字列> パラメータを付けるよう Worker を変更する
 *      （Traccar Client の送信URLに直接付けられる場合はそちらでも可）
 *   3. Worker 変更を反映してから GAS を再デプロイする
 *      ※順序を逆にすると、正規の送信まで弾かれて受信が止まります
 *
 * スクリプトプロパティが未設定の間、この関数は常に true を返し、
 * 現行どおりデバイスIDのみの判定で動作します（挙動は変わりません）。
 * 秘密の値をこのコード内に直接書かないでください。
 */
function mikoshiGpsWriteSecretOk_(p) {
  var expected = '';
  try {
    expected = PropertiesService.getScriptProperties()
      .getProperty('MIKOSHI_GPS_WRITE_SECRET') || '';
  } catch (err) {
    console.warn('[MikoshiGPS] スクリプトプロパティの取得に失敗', err);
    return true; // 取得できない場合は現行動作を優先し、受信を止めない
  }
  if (!expected) return true; // 未設定 = 段階導入前。現行どおり

  var given = String((p && (p.token || p.key)) || '');
  if (given.length !== expected.length) return false;
  var diff = 0;
  for (var i = 0; i < expected.length; i++) {
    diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * 【追加】「端末リスト」シートによる匿名端末の登録（コード編集なしで追加・差し替え）
 *
 * 運用想定: 祭り当日の時間帯だけ、特定の担当者に Traccar Client をオンにして
 * もらいます。担当者は匿名とし、個人名はどこにも記録しません。各端末は
 * 「デバイスID」と「神輿ラベル（表示名）」だけで識別します。
 *
 * スプレッドシートに「端末リスト」という名前のシートを作ると有効になります。
 * 列（1行目は見出し）:
 *   A: デバイスID   … Traccar Client に表示されるID（テキスト形式で入力）
 *   B: 神輿ラベル   … 地図に出す名前（例「下田神輿」）。個人名は書かないこと
 *   C: 有効         … TRUE（チェックあり）の端末だけを受け付け・表示する
 *   D: 備考         … 任意。個人を特定できる情報は書かないこと
 *   E: 名称         … 端末の持ち主など内部管理用。運営の都合で使う列です
 *
 * 【E列（名称）の扱いについて】
 * E列は内部管理専用です。このコードは端末リストの A〜C 列しか読み取らず、
 * D列・E列は読み取りもしません。そのため名称が受付判定に影響することはなく、
 * ?action=latest の応答や地図に表示されることも決してありません。
 *
 * 振る舞い:
 *   - 「端末リスト」シートが無い間は、従来どおり単一デバイスのみ受け付けます
 *     （この仕組みを導入しても、シートを作るまでは現行の動作と完全に同じです）
 *   - シートがある間は、C列が有効な行のデバイスだけを受け付けます。
 *     現在使っている端末も継続する場合は、そのIDをリストに1行入れてください
 *   - Traccar Client を再インストールするとデバイスIDが変わります。その場合は
 *     シートのA列を新しいIDに書き換えるだけで差し替え完了です（最大で
 *     MIKOSHI_GPS_LIST_CACHE_SEC 秒後に反映されます）
 *   - リストの読み取りに失敗した場合は、可用性を優先して従来の単一デバイス
 *     判定にフォールバックします（祭り当日に受信が全滅するのを避けるため）
 *
 * シートは setupMikoshiGpsDeviceSheet() を実行して作ることもできますし、
 * 手作業で同名シート＋見出し行を作っても構いません。
 */
var MIKOSHI_GPS_DEVICE_SHEET = '端末リスト';
var MIKOSHI_GPS_LIST_CACHE_SEC = 60;

/** 「端末リスト」を読んで [{ id, label, enabled }] を返す。シートが無い/読めない場合は null */
function mikoshiGpsLoadDeviceList_() {
  var cacheKey = 'mikoshi_gps_device_list_v1';
  try {
    var cached = CacheService.getScriptCache().get(cacheKey);
    if (cached) return JSON.parse(cached);
  } catch (cacheErr) {
    console.warn('[MikoshiGPS] 端末リストキャッシュの取得に失敗', cacheErr);
  }

  var list = null;
  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet()
      .getSheetByName(MIKOSHI_GPS_DEVICE_SHEET);
    if (sheet && sheet.getLastRow() >= 2) {
      // 読み取るのは A〜C 列のみ。D列（備考）・E列（名称・内部用）は
      // 意図的に読み取らない（判定にも表示にも一切使わないため）
      var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, 3).getValues();
      list = [];
      for (var i = 0; i < values.length; i++) {
        var idRaw = values[i][0];
        if (idRaw == null || String(idRaw).trim() === '') continue;
        var enabledRaw = values[i][2];
        list.push({
          id: String(idRaw).trim(),
          label: values[i][1] == null ? '' : String(values[i][1]).trim(),
          enabled:
            enabledRaw === true ||
            enabledRaw === 1 ||
            String(enabledRaw).trim().toUpperCase() === 'TRUE'
        });
      }
    }
  } catch (err) {
    console.warn('[MikoshiGPS] 端末リストの読み取りに失敗。従来判定にフォールバックします', err);
    return null;
  }

  if (list) {
    try {
      CacheService.getScriptCache().put(cacheKey, JSON.stringify(list), MIKOSHI_GPS_LIST_CACHE_SEC);
    } catch (cacheErr) {
      console.warn('[MikoshiGPS] 端末リストキャッシュの保存に失敗', cacheErr);
    }
  }
  return list;
}

/**
 * 端末リストによる受付可否の判定（純粋関数）。
 * 戻り値: true=受付可 / false=拒否 / null=リスト未設定（判定しない）
 */
function mikoshiGpsListVerdict_(list, deviceId) {
  if (!list) return null;
  var id = String(deviceId == null ? '' : deviceId).trim();
  for (var i = 0; i < list.length; i++) {
    if (list[i].id === id) return !!list[i].enabled;
  }
  return false;
}

/**
 * 表示対象（デバイスID → 表示情報）。
 * 端末リストがある場合はリストの有効行から、無い場合は下の対応表から作る。
 * key はデバイスIDとは無関係の連番にし、ID自体を表に出さない。
 */
function mikoshiGpsDisplayTargets_() {
  var targets = {};
  var list = mikoshiGpsLoadDeviceList_();
  if (list) {
    var n = 0;
    list.forEach(function (row) {
      if (!row.enabled) return;
      n += 1;
      targets[row.id] = {
        key: 'mikoshi-' + n,
        name: row.label || ('神輿' + n),
        emoji: '🏮'
      };
    });
    return targets;
  }
  Object.keys(MIKOSHI_GPS_DEVICE_MAP).forEach(function (id) {
    var meta = MIKOSHI_GPS_DEVICE_MAP[id];
    targets[id] = { key: meta.key || 'mikoshi', name: meta.name || '神輿', emoji: meta.emoji || '🏮' };
  });
  return targets;
}

/**
 * 【任意】「端末リスト」シートを見出し付きで作成する補助関数。
 * GAS エディタから手動で1回だけ実行してください。既にシートがある場合は何もしません。
 * 作成直後の1行にはプレースホルダのIDが入ります。そのままでは誰の端末も
 * 受け付けなくなるため、実行後は必ず A2 を実際のデバイスIDに書き換えてください
 * （現在使っている端末を引き継ぐ場合は、そのIDを入れてください）。
 */
function setupMikoshiGpsDeviceSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (ss.getSheetByName(MIKOSHI_GPS_DEVICE_SHEET)) {
    console.info('[MikoshiGPS] 「' + MIKOSHI_GPS_DEVICE_SHEET + '」シートは既にあります');
    return;
  }
  var sheet = ss.insertSheet(MIKOSHI_GPS_DEVICE_SHEET);
  sheet.appendRow(['デバイスID', '神輿ラベル', '有効', '備考', '名称（内部用・地図には出ません）']);
  sheet.appendRow(['YOUR_DEVICE_ID', '神輿', true, '', '']);
  console.info('[MikoshiGPS] 「' + MIKOSHI_GPS_DEVICE_SHEET + '」を作成しました。A2 を実際のデバイスIDに書き換えてください');
}

/**
 * 【任意・既定では無効】書き込む座標と GPS 時刻の妥当性チェック
 *
 * なりすまし送信や端末の異常値で、あり得ない位置（遠方・未来時刻など）が
 * 記録されるのを防ぐための追加ガードです。下の定数を設定したときだけ効きます。
 * 未設定（null）の間は常に true を返し、現行の受信動作は変わりません。
 *
 * 有効化の例:
 *   var bounds = { minLat: 34.60, maxLat: 34.75, minLng: 138.88, maxLng: 139.02 };
 *   （下田市周辺に絞る例。祭りの行動範囲を確認してから設定してください）
 *   時刻チェックは「GPS時刻が受信時刻より X 分以上未来 / Y 時間以上過去なら破棄」
 */
var MIKOSHI_GPS_WRITE_BOUNDS = null; // 例: { minLat: 34.60, maxLat: 34.75, minLng: 138.88, maxLng: 139.02 }
var MIKOSHI_GPS_MAX_FUTURE_MIN = 0;  // 0 = 時刻チェック無効
var MIKOSHI_GPS_MAX_AGE_HOURS = 0;   // 0 = 時刻チェック無効

function mikoshiGpsWritePlausible_(lat, lon, gpsTime) {
  if (MIKOSHI_GPS_WRITE_BOUNDS) {
    var b = MIKOSHI_GPS_WRITE_BOUNDS;
    if (lat < b.minLat || lat > b.maxLat || lon < b.minLng || lon > b.maxLng) {
      return false;
    }
  }
  var t = gpsTime instanceof Date && !isNaN(gpsTime.getTime()) ? gpsTime.getTime() : NaN;
  if (isFinite(t)) {
    var now = Date.now();
    if (MIKOSHI_GPS_MAX_FUTURE_MIN > 0 && t > now + MIKOSHI_GPS_MAX_FUTURE_MIN * 60000) {
      return false;
    }
    if (MIKOSHI_GPS_MAX_AGE_HOURS > 0 && t < now - MIKOSHI_GPS_MAX_AGE_HOURS * 3600000) {
      return false;
    }
  }
  return true;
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

  // 【追加・任意】共有シークレット検証。スクリプトプロパティ未設定なら常に通過し、
  // 現行の受信動作は変わりません（mikoshiGpsWriteSecretOk_ のコメント参照）。
  if (!mikoshiGpsWriteSecretOk_(p)) {
    return ContentService.createTextOutput('Invalid device');
  }

  // 【追加】端末リスト方式: 「端末リスト」シートがある間は有効な行の端末だけを
  // 受け付けます。シートが無い間は下の従来判定（単一デバイス）のみで、
  // 現在の受信動作と完全に同じです。
  var listVerdict = mikoshiGpsListVerdict_(mikoshiGpsLoadDeviceList_(), id);
  if (listVerdict === false) {
    return ContentService.createTextOutput('Invalid device');
  }
  if (listVerdict === null && id !== 'YOUR_DEVICE_ID') {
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

  // 【追加・任意】座標・時刻の妥当性ガード。定数未設定なら常に通過し、
  // 現行の受信動作は変わりません（mikoshiGpsWritePlausible_ のコメント参照）。
  if (!mikoshiGpsWritePlausible_(lat, lon, gpsTime instanceof Date ? gpsTime : null)) {
    return ContentService.createTextOutput('Invalid location');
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
