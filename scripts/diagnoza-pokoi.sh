#!/bin/zsh
# Diagnostyka wykrywania pokoi BERO — te same zapytania co wtyczka przy starcie. TYLKO ODCZYT.
# Użycie: ./scripts/diagnoza-pokoi.sh <ip-sterownika>
set -u
[ $# -ge 1 ] || { echo "Użycie: $0 <ip-sterownika>"; exit 1; }
cd "$(dirname "$0")/.."
[ -f dist/client.js ] || npm run build
read "PELLO_USER?Login do panelu sterownika: "
read -s "PELLO_PASS?Hasło: "; echo
export PELLO_HOST="$1" PELLO_USER PELLO_PASS
node -e '
const { PelloClient } = require("./dist/client.js");
const c = new PelloClient({ host: process.env.PELLO_HOST, username: process.env.PELLO_USER, password: process.env.PELLO_PASS });
(async () => {
  const keys = [];
  for (let v = 100; v <= 119; v++) keys.push([v, "name"], [v, "enable"]);
  for (let v = 21; v <= 70; v++) keys.push([v, "room_id"], [v, "bat"]);
  for (const chunk of [40, 10]) {
    try {
      const t0 = Date.now();
      const r = await c.readRegisters(keys, chunk);
      console.log(`Porcje po ${chunk}: OK, ${r.size} z ${keys.length} rejestrów w ${Date.now() - t0} ms`);
      const rooms = [];
      for (let v = 100; v <= 119; v++) {
        const name = (r.get(v + "@name") ?? "").trim(), en = r.get(v + "@enable");
        if (!name || en === undefined || en === "255") continue;
        const idx = v - 100;
        const valves = [];
        for (let x = 21; x <= 70; x++) if (r.get(x + "@room_id") === String(idx) && r.has(x + "@bat")) valves.push(x);
        rooms.push(`${name} [${v}, głowice ${valves.join(",") || "brak"}]`);
      }
      console.log(`  Pokoje (${rooms.length}): ${rooms.join("; ")}`);
      console.log(`  Przykład: 100@name=${JSON.stringify(r.get("100@name"))} 100@enable=${r.get("100@enable")} 21@room_id=${r.get("21@room_id")} 21@bat=${r.get("21@bat")}`);
    } catch (e) {
      console.log(`Porcje po ${chunk}: BŁĄD — ${e.message}`);
    }
  }
})();
'
unset PELLO_PASS PELLO_USER
echo "Gotowe."
