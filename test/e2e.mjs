// Test całości: atrapa sterownika + prawdziwy Homebridge z wtyczką, sprawdzany przez HAP (tryb -I, bez szyfrowania).
// Użycie: npm run build && node test/e2e.mjs
import { spawn } from 'node:child_process';
import { rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hbDir = path.join(root, 'test/hb-e2e');
const MOCK = 18282;
const HAP = 51898;
const PIN = '031-45-154';

rmSync(hbDir, { recursive: true, force: true });
mkdirSync(hbDir, { recursive: true });
writeFileSync(
  path.join(hbDir, 'config.json'),
  JSON.stringify({
    bridge: { name: 'Pello E2E', username: '0E:11:22:33:44:66', port: HAP, pin: PIN, bind: ['127.0.0.1'] },
    platforms: [
      { platform: 'PelloBoiler', name: 'Kocioł', host: `127.0.0.1:${MOCK}`, username: 'test', password: 'test', pollInterval: 10, roomPollInterval: 30, showSummerSwitch: true },
    ],
  }),
);

const procs = [];
const logs = [];
function run(cmd, args, readyText) {
  const p = spawn(cmd, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(p);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout: ${cmd} ${args.join(' ')}\n${logs.join('')}`)), 30000);
    const on = (d) => {
      logs.push(d.toString());
      if (d.toString().includes(readyText)) {
        clearTimeout(t);
        resolve();
      }
    };
    p.stdout.on('data', on);
    p.stderr.on('data', on);
  });
}
const cleanup = () => procs.forEach((p) => p.kill());
process.on('exit', cleanup);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hap = async (method, p, body) => {
  const res = await fetch(`http://127.0.0.1:${HAP}${p}`, {
    method,
    headers: { Authorization: PIN, 'Content-Type': 'application/hap+json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
};
const mockSet = (q) => fetch(`http://127.0.0.1:${MOCK}/__set?${q}`);
const mockWrites = () => fetch(`http://127.0.0.1:${MOCK}/__writes`).then((r) => r.json());

// Typy HAP (krótkie UUID)
const T = {
  Thermostat: '4A', Battery: '96', Humidity: '82', Contact: '80', TempSensor: '8A', Switch: '49',
  CurTemp: '11', TgtTemp: '35', CurHC: 'F', TgtHC: '33', BatteryLevel: '68', LowBattery: '79',
  Humidity_: '10', ContactState: '6A', On: '25', ConfiguredName: 'E3', Name: '23', StatusFault: '77',
};
const short = (uuid) => uuid.split('-')[0].replace(/^0+/, '');

let accessories;
async function load() {
  accessories = (await hap('GET', '/accessories')).json.accessories;
}
function find(svcType, nameIncludes) {
  for (const a of accessories) {
    for (const s of a.services) {
      if (short(s.type) !== svcType) continue;
      const name = s.characteristics.find((c) => short(c.type) === T.ConfiguredName || short(c.type) === T.Name)?.value ?? '';
      if (!nameIncludes || name.includes(nameIncludes)) {
        const ch = (t) => s.characteristics.find((c) => short(c.type) === t);
        return { aid: a.aid, s, ch, val: (t) => ch(t)?.value, iid: (t) => ch(t)?.iid };
      }
    }
  }
  throw new Error(`Nie znaleziono usługi ${svcType} ${nameIncludes ?? ''}`);
}
async function read(svc, t) {
  const r = await hap('GET', `/characteristics?id=${svc.aid}.${svc.iid(t)}`);
  return r.json.characteristics[0];
}

const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push(`ok   ${name}`);
  } catch (e) {
    results.push(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`);
  }
}

try {
  await run(process.execPath, ['test/mock-pello.mjs', String(MOCK)], 'atrapa');
  await run(path.join(root, 'node_modules/.bin/homebridge'), ['-I', '-D', '-U', hbDir, '-P', root], 'Dodano akcesorium: Pokój 12');
  await sleep(1500);
  await load();

  await step('kocioł: temperatura, nastawa, zakres 42–80, stan', async () => {
    const k = find(T.Thermostat, 'Kocioł');
    assert.equal(k.val(T.CurTemp), 77);
    assert.equal(k.val(T.TgtTemp), 67);
    assert.equal(k.ch(T.TgtTemp).minValue, 42);
    assert.equal(k.ch(T.TgtTemp).maxValue, 80);
    assert.equal(k.val(T.CurHC), 0, 'palnik stoi, kocioł w podtrzymaniu → nie grzeje');
    assert.deepEqual(k.ch(T.TgtHC)['valid-values'], [1]);
  });

  await step('ciepła woda: temperatura, nastawa, tryb „Grzanie”', async () => {
    const w = find(T.Thermostat, 'Ciepła woda');
    assert.equal(w.val(T.CurTemp), 49.9);
    assert.equal(w.val(T.TgtTemp), 48);
    assert.equal(w.val(T.TgtHC), 1, 'cwu_state 2 = załączone → HEAT');
  });

  await step('pellet: 35% jako bateria, bez czujnika wilgotności, brak alarmu niskiego poziomu', async () => {
    assert.ok(!accessories.some((a) => a.services.some((s) => short(s.type) === T.Humidity)), 'brak czujnika wilgotności');
    assert.equal(find(T.Battery, 'Pellet').val(T.BatteryLevel), 35);
    assert.equal(find(T.Contact, 'Mało pelletu').val(T.ContactState), 0);
  });

  await step('czujniki: tylko te, które sterownik mierzy', async () => {
    const names = accessories.flatMap((a) => a.services).filter((s) => short(s.type) === T.TempSensor)
      .map((s) => s.characteristics.find((c) => short(c.type) === T.ConfiguredName)?.value);
    assert.deepEqual(names.sort(), ['Bufor dół', 'Bufor góra', 'Temperatura podajnika', 'Temperatura powrotu', 'Temperatura spalin', 'Temperatura za zaworem', 'Temperatura zewnętrzna'].sort());
    assert.equal(find(T.TempSensor, 'spalin').val(T.CurTemp), 78.9);
  });

  await step('zapis: suwak kotła (kilka wartości) → jeden zapis 61, poza zakresem przycięte', async () => {
    const k = find(T.Thermostat, 'Kocioł');
    for (const v of [70, 65, 61]) {
      await hap('PUT', '/characteristics', { characteristics: [{ aid: k.aid, iid: k.iid(T.TgtTemp), value: v }] });
      await sleep(200);
    }
    await sleep(2000);
    const w = (await mockWrites()).filter((x) => x.tid === 'kot_tzad');
    assert.deepEqual(w.map((x) => x.value), ['61']);
    assert.equal((await read(k, T.TgtTemp)).value, 61);
  });

  await step('zapis: CWU 52 °C i tryb Auto → programator (cwu_state=1), Wył. → 0', async () => {
    const w = find(T.Thermostat, 'Ciepła woda');
    await hap('PUT', '/characteristics', { characteristics: [{ aid: w.aid, iid: w.iid(T.TgtTemp), value: 52 }] });
    await hap('PUT', '/characteristics', { characteristics: [{ aid: w.aid, iid: w.iid(T.TgtHC), value: 3 }] });
    await sleep(2000);
    await hap('PUT', '/characteristics', { characteristics: [{ aid: w.aid, iid: w.iid(T.TgtHC), value: 0 }] });
    await sleep(2000);
    const writes = await mockWrites();
    assert.deepEqual(writes.filter((x) => x.tid === 'cwu_tzad').map((x) => x.value), ['52']);
    assert.deepEqual(writes.filter((x) => x.tid === 'cwu_state').map((x) => x.value), ['1', '0']);
  });

  await step('tryb lato: przełącznik → zima_lato=1', async () => {
    const s = find(T.Switch, 'lato');
    await hap('PUT', '/characteristics', { characteristics: [{ aid: s.aid, iid: s.iid(T.On), value: true }] });
    await sleep(2000);
    assert.deepEqual((await mockWrites()).filter((x) => x.tid === 'zima_lato').map((x) => x.value), ['1']);
  });

  await step('pokoje: 12 termostatów, nazwy zgodne z HomeKit', async () => {
    const rooms = accessories.flatMap((a) => a.services).filter((s) => short(s.type) === T.Thermostat)
      .map((s) => s.characteristics.find((c) => short(c.type) === T.ConfiguredName)?.value)
      .filter((n) => n !== 'Kocioł' && n !== 'Ciepła woda');
    assert.equal(rooms.length, 12, rooms.join(', '));
    assert.ok(rooms.includes('Łazienka góra'), 'nawiasy usunięte z nazwy');
  });

  await step('pokój z czujnikiem: temperatura z czujnika, zadana, grzeje, wilgotność, bateria', async () => {
    const p = find(T.Thermostat, 'Pokój 1');
    assert.equal(p.val(T.CurTemp), 21.4);
    assert.equal(p.val(T.TgtTemp), 22);
    assert.equal(p.ch(T.TgtTemp).minValue, 10);
    assert.equal(p.ch(T.TgtTemp).maxValue, 40);
    assert.equal(p.val(T.CurHC), 1, 'zawór otwarty 40% → grzeje');
    assert.equal(p.val(T.TgtHC), 3, 'programator → tryb Auto');
    assert.deepEqual(p.ch(T.TgtHC)['valid-values'], [1, 3]);
    assert.equal(p.val(T.Humidity_), 56);
    const s = find(T.Thermostat, 'Pokój 4');
    const b = accessories.find((a) => a.aid === s.aid).services.find((x) => short(x.type) === T.Battery);
    assert.equal(b.characteristics.find((c) => short(c.type) === T.BatteryLevel).value, 73, 'najsłabsza: głowica 73%');
  });

  await step('pokój bez czujnika: temperatura z głowicy, bez wilgotności', async () => {
    const j = find(T.Thermostat, 'Łazienka góra');
    assert.equal(j.val(T.CurTemp), 22);
    assert.equal(j.ch(T.Humidity_), undefined);
    assert.equal(j.val(T.CurHC), 1, 'zawór 4% → grzeje');
    assert.equal(find(T.Thermostat, 'Pokój 11').val(T.CurHC), 0, 'zawór 0% → nie grzeje');
  });

  await step('pokój: zmiana temperatury → komfortowa+ (t_hi), potem przełączenie na nią (tryb ręczny)', async () => {
    const p = find(T.Thermostat, 'Pokój 1'); // programator: komfortowa 22,0
    await hap('PUT', '/characteristics', { characteristics: [{ aid: p.aid, iid: p.iid(T.TgtTemp), value: 23 }] });
    const q = find(T.Thermostat, 'Pokój 3'); // programator: obniżona 21,0
    await hap('PUT', '/characteristics', { characteristics: [{ aid: q.aid, iid: q.iid(T.TgtTemp), value: 20.46 }] });
    assert.equal((await read(p, T.TgtHC)).value, 1, 'od razu tryb ręczny (Ogrzewanie)');
    await sleep(2500);
    const w = (await mockWrites()).filter((x) => x.vid >= 100).map((x) => `${x.vid}@${x.tid}=${x.value}`);
    assert.deepEqual(w.filter((x) => x.startsWith('100@')), ['100@t_hi=23', '100@temp_pre=3'], 'najpierw wartość, potem przełączenie');
    assert.deepEqual(w.filter((x) => x.startsWith('102@')), ['102@t_hi=20.5', '102@temp_pre=3']);
    assert.equal((await read(p, T.TgtTemp)).value, 23);
  });

  await step('pokój: tryb Auto → powrót do temperatury sprzed trybu ręcznego (obniżona)', async () => {
    const q = find(T.Thermostat, 'Pokój 3');
    await hap('PUT', '/characteristics', { characteristics: [{ aid: q.aid, iid: q.iid(T.TgtHC), value: 3 }] });
    await sleep(4500); // zapis czeka w kolejce za odczytem pokoi (porcje po 10 rejestrów)
    const w = (await mockWrites()).filter((x) => x.vid === 102).map((x) => `${x.tid}=${x.value}`);
    assert.deepEqual(w, ['t_hi=20.5', 'temp_pre=3', 'temp_pre=1']);
    assert.equal((await read(q, T.TgtHC)).value, 3);
    assert.equal((await read(q, T.TgtTemp)).value, 21, 'zadana wg programatora');
  });

  await step('programator kończy tryb ręczny → wpis w logu; słaba bateria głowicy → ostrzeżenie', async () => {
    await mockSet('100@temp_pre=2&24@bat=15');
    await sleep(31000);
    assert.ok(logs.join('').includes('Pokój 1: wybrana temperatura zmieniona poza Home: komfortowa+ → komfortowa — tryb ręczny zakończony'));
    const p = find(T.Thermostat, 'Pokój 1');
    assert.equal((await read(p, T.TgtHC)).value, 3, 'znów Auto');
    const s = find(T.Thermostat, 'Pokój 4');
    const b = accessories.find((a) => a.aid === s.aid).services.find((x) => short(x.type) === T.Battery);
    const low = b.characteristics.find((c) => short(c.type) === T.LowBattery);
    const r = await hap('GET', `/characteristics?id=${s.aid}.${low.iid}`);
    assert.equal(r.json.characteristics[0].value, 1);
  });

  await step('tylko dozwolone rejestry były zapisywane', async () => {
    for (const w of await mockWrites()) {
      const ok = w.vid === 0 ? ['kot_tzad', 'cwu_tzad', 'cwu_state', 'zima_lato'].includes(w.tid) : w.vid >= 100 && (w.tid === 't_hi' || (w.tid === 'temp_pre' && ['1', '2', '3'].includes(w.value)));
      assert.ok(ok, `${w.vid}@${w.tid}`);
    }
  });

  await step('mało pelletu (12%) + alarm „otwarte drzwi” → powiadomienia, w logu ALARM', async () => {
    await mockSet('fuel_level=12&alarm_open_door=1&pl_status=2');
    await sleep(11000);
    const low = find(T.Contact, 'Mało pelletu');
    assert.equal((await read(low, T.ContactState)).value, 1);
    const bat = find(T.Battery, 'Pellet');
    assert.equal((await read(bat, T.LowBattery)).value, 1);
    const al = find(T.Contact, 'Alarm kotła');
    assert.equal((await read(al, T.ContactState)).value, 1);
    const k = find(T.Thermostat, 'Kocioł');
    assert.equal((await read(k, T.CurHC)).value, 1, 'palnik grzeje → HEAT');
    assert.ok(logs.join('').includes('ALARM: Otwarte drzwi kotła'));
  });

  await step('brak połączenia ze sterownikiem → „Brak odpowiedzi” (-70402)', async () => {
    procs[0].kill();
    await sleep(66000); // próg „nieaktualne”: 3× odpytywanie + 30 s = 60 s
    const k = find(T.Thermostat, 'Kocioł');
    const r = await read(k, T.CurTemp);
    assert.equal(r.status, -70402, JSON.stringify(r));
  });
} catch (e) {
  results.push(`FAIL uruchomienie: ${e.message}`);
} finally {
  console.log(results.join('\n'));
  const interesting = logs.join('').split('\n').filter((l) => /\[Kocioł\]|WARNING|illegal|not contained|Error/i.test(l) && !/Initializing/.test(l));
  console.log('\n--- log Homebridge (wtyczka) ---\n' + interesting.join('\n'));
  cleanup();
  rmSync(hbDir, { recursive: true, force: true });
  process.exit(results.some((r) => r.startsWith('FAIL')) ? 1 : 0);
}
