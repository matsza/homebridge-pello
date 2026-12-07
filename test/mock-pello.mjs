// Atrapa sterownika Pello do testów: serwuje prawdziwe (zanonimizowane) dane i przyjmuje zapisy.
// Użycie: node test/mock-pello.mjs [port]    login: test / hasło: test
// Sterowanie atrapą (bez logowania): GET /__set?tid=wartość  — np. /__set?fuel_level=12&alarm_zasobnik=1
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.argv[2] ?? 18080);
const AUTH = 'Basic ' + Buffer.from('test:test').toString('base64');

const raw = readFileSync(path.join(dir, 'fixtures/syncvalues.txt'), 'utf8').split('\n')[0];
const order = [];
const values = new Map();
for (const part of raw.split(';')) {
  const i = part.indexOf(':');
  if (i <= 0) { order.push([part]); continue; }
  const k = part.slice(0, i);
  order.push([k]);
  values.set(k, part.slice(i + 1));
}
const info = readFileSync(path.join(dir, 'fixtures/info.xml'), 'utf8');
export const writes = [];

function syncText() {
  return order.map(([k]) => (values.has(k) ? `${k}:${values.get(k)}` : k)).join(';') + '\n';
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/__set') {
    for (const [k, v] of url.searchParams) values.set(k, v);
    res.end('ok');
    return;
  }
  if (url.pathname === '/__writes') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(writes));
    return;
  }
  if (req.headers.authorization !== AUTH) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Enter your login and password"' });
    res.end('401 Unauthorized');
    return;
  }
  if (url.pathname === '/syncvalues.cgi') {
    res.writeHead(200, { 'Content-Type': 'text/text; charset=utf-8' });
    res.end(syncText());
  } else if (url.pathname === '/info.cgi') {
    res.writeHead(200, { 'Content-Type': 'text/xml' });
    res.end(info);
  } else if (url.pathname === '/setregister.cgi') {
    const regs = [];
    for (const [k, v] of url.searchParams) {
      if (k === 'device') continue;
      const ok = values.has(k);
      if (ok) values.set(k, v);
      writes.push({ tid: k, value: v, ok });
      console.log(`[atrapa] zapis ${k}=${v} ${ok ? 'OK' : 'NIEZNANY REJESTR'}`);
      regs.push(`<reg vid="0" tid="${k}" status="${ok ? 'ok' : 'error'}"/>`);
    }
    res.writeHead(200, { 'Content-Type': 'text/xml' });
    res.end(`<cmd status="ok"><device id="0">${regs.join('')}</device></cmd>`);
  } else {
    res.writeHead(404);
    res.end();
  }
});

server.listen(port, '127.0.0.1', () => console.log(`[atrapa] Pello na http://127.0.0.1:${port} (test/test)`));
