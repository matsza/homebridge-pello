#!/bin/zsh
# Odczyt z prawdziwego sterownika kodem wtyczki — TYLKO ODCZYT, nic nie zapisuje.
# Użycie: ./scripts/odczyt-na-zywo.sh <ip-sterownika>   (login i hasło podajesz tutaj, nie są nigdzie zapisywane)
set -u
[ $# -ge 1 ] || { echo "Użycie: $0 <ip-sterownika>"; exit 1; }
cd "$(dirname "$0")/.."
[ -f dist/client.js ] || npm run build
read "PELLO_USER?Login do panelu sterownika: "
read -s "PELLO_PASS?Hasło: "; echo
export PELLO_HOST="$1" PELLO_USER PELLO_PASS
node -e '
const { PelloClient, num } = require("./dist/client.js");
const c = new PelloClient({ host: process.env.PELLO_HOST, username: process.env.PELLO_USER, password: process.env.PELLO_PASS });
(async () => {
  const t0 = Date.now();
  const info = await c.readInfo();
  const v = await c.readAll();
  const ms = Date.now() - t0;
  const f = (t, u = "°C") => (num(v, t) === undefined ? "—" : num(v, t) + " " + u);
  const kot = { 0: "wyłączony", 1: "podtrzymanie", 2: "grzanie" }[v.kot_status] ?? v.kot_status;
  const pal = { 0: "stop", 1: "rozpalanie", 2: "grzanie", 3: "wygaszanie", 4: "czyszczenie" }[v.pl_status] ?? v.pl_status;
  const cwu = { 0: "wyłączona", 1: "programator", 2: "załączona", 3: "+1 h", 4: "+2 h" }[v.cwu_state] ?? v.cwu_state;
  const alarmy = Object.keys(v).filter((k) => /^(alarm_|mpl_alarm|dp_alarm)/.test(k) && v[k] === "1");
  console.log(`Sterownik: ${info.type} ${info.hardwareVersion}, oprogramowanie ${info.softwareVersion} (odczyt ${ms} ms, ${Object.keys(v).length} rejestrów)`);
  console.log(`Kocioł:       ${f("tkot_value")}  (zadana ${f("kot_tzad")}, status: ${kot}, palnik: ${pal})`);
  console.log(`Ciepła woda:  ${f("tcwu_value")}  (zadana ${f("cwu_tzad")}, tryb: ${cwu})`);
  console.log(`Pellet:       ${f("fuel_level", "%")}  (następny zasyp: ${v.next_fuel_time ? new Date(+v.next_fuel_time * 1000).toLocaleString("pl-PL") : "—"})`);
  console.log(`Powrót ${f("tpow_value")}, spaliny ${f("tsp_value")}, zewn. ${f("tzew_act")}, bufor ${f("temp_tank_hi")}/${f("temp_tank_lo")}`);
  console.log(`Tryb: ${v.zima_lato === "1" ? "lato" : v.zima_lato === "2" ? "auto-lato" : "zima"}, alarmy: ${alarmy.length ? alarmy.join(", ") : "brak"}`);
  console.log("Hasła w odpowiedzi odrzucone:", !Object.keys(v).some((k) => k.startsWith("auth")));
})().catch((e) => { console.error("BŁĄD:", e.message); process.exit(1); });
'
unset PELLO_PASS PELLO_USER
