import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { PelloClient, parseSyncValues, parseSetRegisterStatus, num } = require('../dist/client.js');
const { sanitize } = require('../dist/platform.js');

const dir = path.dirname(fileURLToPath(import.meta.url));
const PORT = 18181;
let mock;

before(async () => {
  mock = spawn(process.execPath, [path.join(dir, 'mock-pello.mjs'), String(PORT)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => mock.stdout.once('data', r));
});
after(() => mock.kill());

test('parseSyncValues: prawdziwe dane ze sterownika', () => {
  const v = parseSyncValues(readFileSync(path.join(dir, 'fixtures/syncvalues.txt'), 'utf8'));
  assert.equal(num(v, 'tkot_value'), 77.04);
  assert.equal(num(v, 'kot_tzad'), 67);
  assert.equal(num(v, 'fuel_level'), 35);
  assert.equal(num(v, 'cwu_state'), 2);
  assert.equal(v.device_name, 'OGNIWO PELLET KOMPAKT 14');
  assert.equal(num(v, 'tzew_value'), undefined, 'pusty rejestr = brak czujnika');
  assert.ok(!Object.keys(v).some((k) => k.startsWith('auth')), 'hasła odrzucone');
});

test('parseSetRegisterStatus', () => {
  assert.equal(parseSetRegisterStatus('<cmd status="ok"><device id="0"><reg vid="0" tid="kot_tzad" status="ok"/></device></cmd>', 'kot_tzad'), 'ok');
  assert.equal(parseSetRegisterStatus('<cmd status="ok"><device id="0"><reg vid="0" tid="kot_tzad" status="error"/></device></cmd>', 'kot_tzad'), 'error');
  assert.equal(parseSetRegisterStatus('<cmd status="error"/>', 'x'), 'error');
});

test('sanitize: zakresy i kroki ze sterownika', () => {
  assert.equal(sanitize('kot_tzad', 30), 42);
  assert.equal(sanitize('kot_tzad', 95), 80);
  assert.equal(sanitize('kot_tzad', 65.4), 65);
  assert.equal(sanitize('cwu_tzad', 70), 60);
  assert.equal(sanitize('cwu_state', 1), 1);
  assert.throws(() => sanitize('cwu_state', 7));
  assert.throws(() => sanitize('zima_lato', NaN));
});

test('klient: odczyt, zapis, złe hasło', async () => {
  const c = new PelloClient({ host: `127.0.0.1:${PORT}`, username: 'test', password: 'test' });
  const v = await c.readAll();
  assert.equal(num(v, 'tcwu_value'), 49.89);
  const info = await c.readInfo();
  assert.equal(info.type, 'pello');
  assert.equal(info.softwareVersion, '1.1.39.4');

  await c.writeRegister('cwu_tzad', 50);
  assert.equal(num(await c.readAll(), 'cwu_tzad'), 50);
  await assert.rejects(c.writeRegister('nie_ma_takiego', 1), /odrzucił zapis/);
  await assert.rejects(c.writeRegister('kot_tzad&cmd_reset', 1), /Nieprawidłowa nazwa/);

  const bad = new PelloClient({ host: `127.0.0.1:${PORT}`, username: 'test', password: 'zle' });
  await assert.rejects(bad.readAll(), /HTTP 401/);

  const off = new PelloClient({ host: '127.0.0.1:1', username: 'a', password: 'b', timeout: 1000 });
  await assert.rejects(off.readAll(), /Brak połączenia/);
});
