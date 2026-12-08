# homebridge-pello

Wtyczka [Homebridge](https://homebridge.io) do kotłów na pellet ze sterownikiem **eSterownik Pello 4.0** (Elektro-System). Pozwala oglądać i sterować kotłem z aplikacji **Apple Home** — lokalnie, przez LAN, bez chmury esterownik.pl.

*English: Homebridge plugin for pellet boilers with the eSterownik Pello 4.0 controller. Talks to the controller's local HTTP API (no cloud) and exposes boiler and hot-water thermostats, temperatures, pellet level and alarms to Apple Home.*

Sprawdzone na: Ogniwo Pellet Kompakt 14, sterownik Pello 4.0 (oprogramowanie 1.1.39.4), Homebridge 2.4 / 2.5, Node 22.

## Co pojawia się w Apple Home

| Akcesorium | Odczyt | Sterowanie |
|---|---|---|
| **Kocioł** (termostat) | temperatura kotła, czy palnik grzeje, poziom pelletu jako „bateria” | temperatura zadana 42–80 °C |
| **Ciepła woda** (termostat) | temperatura CWU, czy się grzeje | temperatura zadana 20–60 °C; Wył. / Grzanie (załączona) / Auto (programator) |
| **Pellet** | poziom w % (bateria), czujnik „Mało pelletu” z powiadomieniem | — |
| **Alarm kotła** | czujnik „otwarty” przy dowolnym alarmie sterownika (drzwi, termik, pusty zasobnik…) | — |
| **Temperatury kotła** | powrót, spaliny, zewnętrzna, za zaworem, bufor, podajnik — tylko podłączone czujniki | — |
| **Tryb lato** (opcjonalnie) | — | przełącznik zima/lato |
| **Pokoje** (głowice BERO) | temperatura z czujnika pokojowego (bez czujnika — z głowicy), wilgotność, czy grzeje (zawór otwarty), bateria głowicy i czujnika | temperatura ręczna 10–40 °C (komfortowa+), tryb Ogrzewanie (ręczny) / Auto (programator) |

Apple Home nie pokazuje poziomu baterii na kafelku. Jeśli chcesz mieć „35%” na kafelku, włącz opcję **„Pokaż % pelletu na kafelku”** — pellet pojawi się jako czujnik wilgotności (jedyny typ, przy którym Home pokazuje % na kafelku); w ustawieniach kafelka w Home możesz wyłączyć jego pokazywanie w statusie.

## Pokoje z głowicami BERO

Jeśli do sterownika są podłączone głowice termostatyczne i czujniki pokojowe BERO, każdy pokój skonfigurowany w aplikacji eSterownik pojawia się w Home jako termostat (nazwa jak w sterowniku).

- **Temperatura w pokoju** — z czujnika pokojowego; gdy pokój go nie ma, średnia z głowic (mierzą przy kaloryferze, więc zwykle trochę zawyżają).
- **Temperatura zadana (tryb ręczny)** — sterownik ma w pokoju tylko trzy nastawy (obniżona / komfortowa / komfortowa+) i przełącza się między nimi wg programatora. Wtyczka używa **komfortowej+ jako temperatury ręcznej**: zmiana temperatury w Home (np. co 0,5 °C) zapisuje komfortową+ i przełącza na nią pokój — termostat w Home pokazuje wtedy tryb **Ogrzewanie**. Obniżona i komfortowa (należące do programatora) nie są zmieniane.
- **Auto** — przełączenie termostatu w Home na Auto oddaje pokój programatorowi: wraca temperatura, która obowiązywała przed trybem ręcznym. Jeśli programator sam przełączy pokój (np. o pełnej godzinie), wtyczka zapisze to w logu Homebridge.
- W harmonogramie programatora nie używaj komfortowej+ — wtedy pokój wyglądałby w Home jak w trybie ręcznym.
- **Grzeje / bezczynny** — wg otwarcia zaworów głowic.
- **Bateria** — najsłabsza z głowic i czujnika pokoju; ostrzeżenie poniżej progu (domyślnie 20%).

Pokoje są odczytywane co 60 s (wszystkie urządzenia kilkoma zapytaniami).

## Bezpieczeństwo

- Wtyczka zapisuje **wyłącznie**: `kot_tzad` (nastawa kotła), `cwu_tzad` (nastawa CWU), `cwu_state` (tryb CWU), `zima_lato` oraz w pokojach `t_hi` (komfortowa+) i `temp_pre` (wybrana temperatura). Nie dotyka trybu ręcznego, wyjść (podajnik, dmuchawa, pompy) ani parametrów spalania.
- Wartości są przycinane do zakresów podanych przez sterownik; przesuwanie suwaka w Home daje jeden zapis.
- Gdy sterownik nie odpowiada, Home pokazuje „Brak odpowiedzi” zamiast starych wartości.
- Odpowiedź sterownika zawiera hasła użytkowników (`auth_*`) — wtyczka je odrzuca i nie zapisuje w logach.

Korzystasz na własną odpowiedzialność; wtyczka nie jest produktem Elektro-System.

## Instalacja

Wymagania: Homebridge 1.8+ lub 2.x, Node 20.18+ / 22.10+ / 24, sterownik w tej samej sieci (najlepiej z zarezerwowanym adresem IP w routerze).

### Z GitHuba

W terminalu serwera Homebridge (np. **Terminal** w panelu Homebridge UI), w katalogu Homebridge (`/var/lib/homebridge` w obrazie apt / Raspberry Pi):

```bash
npm install github:matsza/homebridge-pello
```

Potem zrestartuj Homebridge.

### Z paczki

```bash
npm install && npm pack
scp homebridge-pello-*.tgz root@<serwer-homebridge>:/tmp/
ssh root@<serwer-homebridge> 'bash -s' < scripts/instaluj-zdalnie.sh
```

Skrypt znajduje katalog Homebridge, instaluje paczkę jako jego właściciel i restartuje Homebridge.

## Konfiguracja

W panelu Homebridge: **Wtyczki → Pello (eSterownik) → Ustawienia**. Login i hasło to te same dane, którymi logujesz się do panelu WWW sterownika.

```json
{
  "platform": "PelloBoiler",
  "name": "Kocioł",
  "host": "192.168.1.50",
  "username": "…",
  "password": "…",
  "pollInterval": 30,
  "lowFuelThreshold": 20,
  "hotWater": true,
  "showFuelTile": true,
  "fuelAsHumidity": false,
  "showAlarmSensor": true,
  "showTemperatureSensors": true,
  "showSummerSwitch": false,
  "rooms": true,
  "roomPollInterval": 60,
  "lowBatteryThreshold": 20
}
```

| Opcja | Domyślnie | Opis |
|---|---|---|
| `host` | — | adres IP sterownika |
| `username`, `password` | — | dane logowania do panelu WWW sterownika |
| `pollInterval` | 30 | odświeżanie co tyle sekund (min. 10) |
| `lowFuelThreshold` | 20 | próg „mało pelletu” w % |
| `hotWater` | true | termostat ciepłej wody |
| `showFuelTile` | true | akcesorium „Pellet” (bateria + czujnik „Mało pelletu”) |
| `fuelAsHumidity` | false | dodatkowo % pelletu na kafelku jako czujnik wilgotności |
| `showAlarmSensor` | true | czujnik „Alarm kotła” |
| `showTemperatureSensors` | true | pozostałe temperatury |
| `showSummerSwitch` | false | przełącznik „Tryb lato” |
| `rooms` | true | pokoje z głowicami BERO jako termostaty |
| `roomPollInterval` | 60 | odświeżanie pokoi co tyle sekund (min. 30) |
| `lowBatteryThreshold` | 20 | próg słabej baterii głowic i czujników w % |

## Lokalne API sterownika Pello

Sterownik ma serwer WWW („pello WebServer”) z uwierzytelnianiem HTTP Basic:

| Adres | Opis |
|---|---|
| `GET /syncvalues.cgi` | wszystkie rejestry: `tid:wartość;tid:wartość;…` |
| `GET /getregister.cgi?device=0&tkot_value&tcwu_value` | wybrane rejestry jako XML |
| `GET /getregister.cgi?100@temp&1@temp&21@vpos` | rejestry wielu urządzeń naraz (`numer@rejestr`) |
| `GET /setregister.cgi?device=0&kot_tzad=65` | zapis rejestru, odpowiedź XML ze `status="ok"` |
| `GET /config/hardware.xml` | opis wszystkich rejestrów: nazwy, zakresy, uprawnienia |
| `GET /info.cgi` | model, wersje oprogramowania |

Numery urządzeń BERO: pokoje 100–119 (`name`, `temp`, `temp_pre`, `t_lo`, `t_norm`, `t_hi`), głowice 21–70 (`room_id`, `vpos`, `vtemp`, `bat`), czujnik pokojowy pokoju *n* (0–19) ma numer *n*+1 (`temp`, `rh`, `bat`). Zapis: `setregister.cgi?device=100&t_norm=22.5`.

Stary protokół `?com=…` (z biblioteki opisanej na [forum eSterownik](https://esterownik.pl/forum/posty,1621/biblioteka-w-pythonie-do-obslugi-sterownika,1)) w Pello 4.0 nie działa.

Szybki test odczytu (nic nie zapisuje):

```bash
npm install
./scripts/odczyt-na-zywo.sh 192.168.1.50
```

## Rozwój

```bash
npm install
npm test               # testy jednostkowe (z atrapą sterownika)
node test/e2e.mjs      # test całości: Homebridge + wtyczka + atrapa sterownika, sprawdzany przez HAP
npm run mock           # sama atrapa sterownika na :18080 (login test / hasło test)
```

Atrapa (`test/mock-pello.mjs`) serwuje zanonimizowany zrzut prawdziwego sterownika (`test/fixtures/`).

## Licencja

MIT
