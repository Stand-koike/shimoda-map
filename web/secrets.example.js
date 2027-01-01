/**
 * ブラウザ用の秘密設定（Mapbox 公開トークン・スプレッドシート ID）
 * このファイルを secrets.local.js にコピーして値を埋め、Git には含めないこと。
 * @see リポジトリ直下の README.md（「秘密情報」・`.gitignore`）
 */
window.__SHIMODA_MAP_SECRETS__ = {
    MAPBOX_TOKEN: 'pk.YOUR_MAPBOX_TOKEN',
    SHEET_ID:     'YOUR_GOOGLE_SHEET_ID',
    /** LINE 動画再生用 GAS ウェブアプリ URL（末尾 /exec）。Webhook と同一デプロイを推奨 */
    LIVE_VIDEO_PROXY_BASE: 'YOUR_GAS_WEBAPP_EXEC_URL',
    /** LINE 投稿シート名（既定: posts） */
    POSTS_SHEET: 'posts',
    /** 祭イベントスケジュールシート名（既定: event_schedule）。省略可。 */
    EVENTS_SHEET: 'event_schedule',
    /** 指定緊急避難場所シート名（既定: evacuation_places）。省略可。 */
    EVAC_PLACES_SHEET: 'evacuation_places',
    /** 指定避難所シート名（既定: evacuation_shelters）。省略可。 */
    EVAC_SHELTERS_SHEET: 'evacuation_shelters',
    /** AED設置箇所シート名（既定: aed_locations）。省略可。 */
    AED_SHEET: 'aed_locations',
    /**
     * 神輿 GPS 実位置表示（任意。手順: web/MIKOSHI_GPS.md）
     * 未設定なら config.js の本番 /exec フォールバックを使う。
     * Actions secret を使う場合も、空の値はキーを出さない（フォールバックを上書きしない）。
     * デバイスIDなどの実値はこのサンプルに書かず、実ファイル（secrets.local.js）でのみ設定してください。
     */
    // MIKOSHI_GPS_SOURCE: 'gas',
    // MIKOSHI_GPS_GAS_URL: 'YOUR_GAS_WEBAPP_EXEC_URL',
    // MIKOSHI_GPS_SHEET_ID: 'YOUR_LOCATION_LOG_SPREADSHEET_ID'
};
