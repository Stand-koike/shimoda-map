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

/** 「端末リスト」シートのモック。rows は見出しを除いた2次元配列 */
function deviceSheet(rows) {
  return {
    getLastRow: () => rows.length + 1,
    getRange: (startRow, _col, numRows, _numCols) => ({
      getValues: () => rows.slice(0, numRows)
    })
  };
}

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

console.log(`\n${passed} 件すべてパス`);
