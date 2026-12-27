/**
 * gas-mikoshi-gps-latest.js の「端末リスト」判定ロジックの単体テスト。
 *
 * GAS 本体は Apps Script 環境でのみ動くため、ここでは純粋関数と表示対象の
 * 解決だけを、サービスをスタブに差し替えて検証します。
 * 実際のシート読み書き・受信動作の検証は GAS 側での確認が必要です。
 *
 * 実行: node web/gas-mikoshi-gps-latest.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('./gas-mikoshi-gps-latest.js', import.meta.url), 'utf8');

function loadGas({ sheets = {}, scriptProps = {} } = {}) {
  const sandbox = {
    console,
    CacheService: {
      getScriptCache: () => ({ get: () => null, put: () => {} })
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ({
        getSheetByName: (name) => sheets[name] ?? null
      })
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (k in scriptProps ? scriptProps[k] : null)
      })
    },
    LockService: { getScriptLock: () => ({ waitLock: () => {}, releaseLock: () => {} }) },
    ContentService: {
      createTextOutput: (t) => ({ _text: t, setMimeType: () => ({ _text: t }) }),
      MimeType: { JSON: 'json', JAVASCRIPT: 'js' }
    },
    Utilities: { formatDate: () => '2026-07-19T12:00:00+09:00' }
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return sandbox;
}

/** シートのモック。rows は見出しを除いた2次元配列。要求された列数だけ返す */
function sheetMock(rows) {
  return {
    getLastRow: () => rows.length + 1,
    getRange: (_startRow, _col, numRows, numCols) => ({
      getValues: () =>
        rows.slice(0, numRows).map((r) => r.slice(0, numCols))
    })
  };
}
const deviceSheet = sheetMock;

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`  ok - ${name}`);
}

console.log('gas-mikoshi-gps-latest.test.mjs');

check('リスト未設定なら判定しない（従来の単一デバイス判定に任せる）', () => {
  const gas = loadGas();
  assert.equal(gas.mikoshiGpsLoadDeviceList_(), null);
  assert.equal(gas.mikoshiGpsListVerdict_(null, 'any-id'), null);
});

check('有効な行は受付可、無効な行と未登録は拒否', () => {
  const gas = loadGas({
    sheets: {
      '端末リスト': deviceSheet([
        ['dev-aaa', '一番神輿', true, ''],
        ['dev-bbb', '二番神輿', false, '']
      ])
    }
  });
  const list = gas.mikoshiGpsLoadDeviceList_();
  assert.equal(list.length, 2);
  assert.equal(gas.mikoshiGpsListVerdict_(list, 'dev-aaa'), true);
  assert.equal(gas.mikoshiGpsListVerdict_(list, 'dev-bbb'), false);
  assert.equal(gas.mikoshiGpsListVerdict_(list, 'dev-unknown'), false);
});

check('シートに数値で入ったIDも文字列として一致する', () => {
  const gas = loadGas({
    sheets: { '端末リスト': deviceSheet([[12345678, '神輿', true, '']]) }
  });
  const list = gas.mikoshiGpsLoadDeviceList_();
  assert.equal(gas.mikoshiGpsListVerdict_(list, '12345678'), true);
});

check("有効列は TRUE 文字列・チェックボックス true の両方を受ける", () => {
  const gas = loadGas({
    sheets: {
      '端末リスト': deviceSheet([
        ['dev-1', '神輿A', 'TRUE', ''],
        ['dev-2', '神輿B', 'FALSE', ''],
        ['dev-3', '神輿C', '', '']
      ])
    }
  });
  const list = gas.mikoshiGpsLoadDeviceList_();
  // vm の別レルムの配列を自レルムに直してから比較する
  assert.deepEqual(Array.from(list, (r) => r.enabled), [true, false, false]);
});

check('表示対象は有効行のみで、キーや名前にデバイスIDを含めない', () => {
  const gas = loadGas({
    sheets: {
      '端末リスト': deviceSheet([
        ['dev-secret-1', '一番神輿', true, ''],
        ['dev-secret-2', '二番神輿', true, ''],
        ['dev-secret-3', '三番神輿', false, '']
      ])
    }
  });
  const targets = gas.mikoshiGpsDisplayTargets_();
  const keys = Object.keys(targets);
  assert.equal(keys.length, 2);
  const serialized = JSON.stringify(Object.values(targets));
  assert.ok(!serialized.includes('dev-secret'), 'IDが表示情報に混入してはいけない');
  assert.deepEqual(Array.from(Object.values(targets), (t) => t.name), ['一番神輿', '二番神輿']);
});

check('リストが無い場合は対応表（プレースホルダ）にフォールバックする', () => {
  const gas = loadGas();
  const targets = gas.mikoshiGpsDisplayTargets_();
  assert.deepEqual(Object.keys(targets), ['YOUR_DEVICE_ID']);
});

check('列E（名称）があっても判定は変わらず、名称は表示対象に含まれない', () => {
  const gas = loadGas({
    sheets: {
      '端末リスト': deviceSheet([
        ['dev-aaa', '一番神輿', true, '現在の端末', '内部メモ:担当A'],
        ['dev-bbb', '二番神輿', false, '', '内部メモ:担当B']
      ])
    }
  });
  const list = gas.mikoshiGpsLoadDeviceList_();
  assert.equal(gas.mikoshiGpsListVerdict_(list, 'dev-aaa'), true);
  assert.equal(gas.mikoshiGpsListVerdict_(list, 'dev-bbb'), false);
  const targetsJson = JSON.stringify(gas.mikoshiGpsDisplayTargets_());
  assert.ok(!targetsJson.includes('内部メモ'), 'E列の内容が表示対象に混入してはいけない');
  assert.ok(!targetsJson.includes('担当A'));
  assert.ok(!targetsJson.includes('担当B'));
});

check('?action=latest の応答にデバイスIDと列E（名称）が含まれない', () => {
  const gas = loadGas({
    sheets: {
      '端末リスト': deviceSheet([
        ['dev-aaa', '一番神輿', true, '現在の端末', '内部メモ:担当A']
      ]),
      '位置ログ': sheetMock([
        ['2026-07-19 12:00:00', 'dev-aaa', 34.6700, 138.9400, '2026-07-19 12:00:00', 10, 0, 0, 90],
        ['2026-07-19 12:05:00', 'dev-aaa', 34.6745, 138.9479, '2026-07-19 12:05:00', 8, 1.2, 90, 76]
      ])
    }
  });
  const out = gas.mikoshiGpsLatest_({});
  const text = out._text;
  const json = JSON.parse(text);
  assert.equal(json.ok, true);
  assert.equal(json.items.length, 1);
  assert.equal(json.items[0].name, '一番神輿');
  assert.equal(json.items[0].lat, 34.6745);
  assert.ok(!text.includes('dev-aaa'), 'デバイスIDが応答に含まれてはいけない');
  assert.ok(!text.includes('内部メモ'), '列E（名称）が応答に含まれてはいけない');
  assert.ok(!('battery' in json.items[0]), 'バッテリーは既定では返さない');
});

console.log(`\n${passed} 件すべてパス`);
