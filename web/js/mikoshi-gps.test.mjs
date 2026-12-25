/**
 * mikoshi-gps.js の純粋ロジックの単体テスト（ブラウザ不要）
 *
 * 実行: node web/js/mikoshi-gps.test.mjs
 * 終了コード 0 = 全件パス。サイトの動作には一切使われません。
 */
import assert from 'node:assert/strict';

// mikoshi-gps.js は window / document を参照するため、import 前に最小スタブを置く
globalThis.window = globalThis;
globalThis.document = {
  getElementById: () => null,
  createElement: () => ({ style: {} }),
  head: { appendChild: () => {} },
  body: { appendChild: () => {} }
};
globalThis.window.__SHIMODA_MAP_CONFIG__ = { MIKOSHI_GPS: { enabled: false } };

const { __testables } = await import('./mikoshi-gps.js');
const {
  parseDate_,
  latestPerDeviceFromRows_,
  normalizeGasItems_,
  relativeJa_,
  isAllowedGasUrl_
} = __testables;

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`  ok - ${name}`);
}

console.log('mikoshi-gps.test.mjs');

// ---- parseDate_ ----
check('parseDate_: gviz の Date() 文字列', () => {
  const d = parseDate_('Date(2026,6,19,12,34,56)');
  assert.ok(d instanceof Date);
  assert.equal(d.getFullYear(), 2026);
  assert.equal(d.getMonth(), 6); // 0始まりのまま解釈される
  assert.equal(d.getDate(), 19);
  assert.equal(d.getHours(), 12);
});

check('parseDate_: ISO 文字列 / エポック / 不正値', () => {
  const iso = parseDate_('2026-07-19T12:34:56+09:00');
  assert.ok(iso instanceof Date);
  assert.equal(parseDate_(''), null);
  assert.equal(parseDate_(null), null);
  assert.equal(parseDate_('not-a-date'), null);
});

// ---- latestPerDeviceFromRows_ ----
const conf = {
  devices: [
    { id: 'dev-1', name: '一番神輿', emoji: '🏮' },
    { id: 'dev-2', name: '二番神輿', emoji: '🏮' }
  ]
};
const row = (received, id, lat, lng, gps, acc, spd, brg, batt) => ({
  c: [
    { v: received }, { v: id }, { v: lat }, { v: lng }, { v: gps },
    { v: acc }, { v: spd }, { v: brg }, { v: batt }
  ]
});

check('デバイスごとの最新1件だけが残る', () => {
  const rows = [
    row('Date(2026,6,19,10,0,0)', 'dev-1', 34.6700, 138.9400, 'Date(2026,6,19,10,0,0)', 10, 0, 0, 90),
    row('Date(2026,6,19,10,5,0)', 'dev-1', 34.6745, 138.9479, 'Date(2026,6,19,10,5,0)', 8, 1.2, 90, 76),
    row('Date(2026,6,19,10,3,0)', 'dev-2', 34.6750, 138.9480, 'Date(2026,6,19,10,3,0)', 5, 0, 0, 55)
  ];
  const items = latestPerDeviceFromRows_(rows, conf);
  assert.equal(items.length, 2);
  const m1 = items.find((i) => i.name === '一番神輿');
  assert.equal(m1.lat, 34.6745);
  assert.equal(m1.battery, 76);
});

check('対応表に無いデバイス・座標が壊れた行は除外される', () => {
  const rows = [
    row('Date(2026,6,19,10,0,0)', 'unknown-device', 34.67, 138.94, '', '', '', '', ''),
    row('Date(2026,6,19,10,0,0)', 'dev-1', 'abc', 138.94, '', '', '', '', ''),
    row('Date(2026,6,19,10,0,0)', 'dev-1', 34.67, null, '', '', '', '', ''),
    null,
    {}
  ];
  assert.equal(latestPerDeviceFromRows_(rows, conf).length, 0);
});

check('対応表が空なら何も表示しない', () => {
  const rows = [row('Date(2026,6,19,10,0,0)', 'dev-1', 34.67, 138.94, '', '', '', '', '')];
  assert.equal(latestPerDeviceFromRows_(rows, { devices: [] }).length, 0);
});

// ---- normalizeGasItems_ ----
check('GAS 応答の正規化（壊れた座標は除外）', () => {
  const items = normalizeGasItems_({
    ok: true,
    items: [
      {
        key: 'mikoshi1', name: '下田神輿', emoji: '🏮',
        lat: 34.6745, lng: 138.9479,
        gpsTime: '2026-07-19T12:34:40+09:00',
        receivedAt: '2026-07-19T12:34:45+09:00',
        accuracy: 8, battery: 76
      },
      { key: 'broken', name: '壊れた行', lat: 'x', lng: 138.9 }
    ]
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].name, '下田神輿');
  assert.ok(items[0].gpsTime instanceof Date);
  assert.equal(items[0].battery, 76);
});

// ---- relativeJa_ ----
check('相対時刻の表記', () => {
  const now = new Date('2026-07-19T12:00:00+09:00').getTime();
  assert.equal(relativeJa_(new Date(now - 30_000), now), 'たった今');
  assert.equal(relativeJa_(new Date(now - 5 * 60_000), now), '5分前');
  assert.equal(relativeJa_(new Date(now - 3 * 3600_000), now), '3時間前');
  assert.equal(relativeJa_(new Date(now - 2 * 86400_000), now), '2日前');
});

// ---- isAllowedGasUrl_ ----
check('GAS接続先は https の script.google.com のみ許可', () => {
  assert.equal(
    isAllowedGasUrl_('https://script.google.com/macros/s/AKfycEXAMPLE/exec'),
    true
  );
  assert.equal(isAllowedGasUrl_('http://script.google.com/macros/s/x/exec'), false);
  assert.equal(isAllowedGasUrl_('https://example.com/exec'), false);
  assert.equal(isAllowedGasUrl_('https://script.google.com.evil.example/exec'), false);
  assert.equal(isAllowedGasUrl_('javascript:alert(1)'), false);
  assert.equal(isAllowedGasUrl_(''), false);
  assert.equal(isAllowedGasUrl_(null), false);
});

console.log(`\n${passed} 件すべてパス`);
