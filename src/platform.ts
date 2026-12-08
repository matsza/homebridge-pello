import type {
  API,
  Characteristic as CharacteristicClass,
  CharacteristicValue,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service as ServiceClass,
  WithUUID,
} from 'homebridge';

import { num, PelloClient, PelloError, PelloInfo, PelloValues } from './client';
import {
  ALARMS,
  MANUAL_PRESET,
  PRESET_NAMES,
  ROOM_TEMP,
  ROOM_VID_FIRST,
  ROOM_VID_LAST,
  RoomInfo,
  VALVE_VID_FIRST,
  VALVE_VID_LAST,
  BURNER_STATUS,
  PelloPlatformConfig,
  PLATFORM_NAME,
  PLUGIN_NAME,
  TEMPERATURE_SENSORS,
  WRITABLE,
  WritableRegister,
} from './settings';

type ServiceCtor = WithUUID<typeof ServiceClass>;

/** Jedno akcesorium wtyczki: jak je zbudować i jak odświeżyć po odczycie ze sterownika. */
interface AccessoryDef {
  key: string;
  name: string;
  setup: (acc: PlatformAccessory) => void;
  update: (acc: PlatformAccessory) => void;
}

const WRITE_DEBOUNCE_MS = 1200;

export class PelloPlatform implements DynamicPlatformPlugin {
  private readonly Service: typeof ServiceClass;
  private readonly Characteristic: typeof CharacteristicClass;
  private readonly cached = new Map<string, PlatformAccessory>();
  private readonly active = new Map<string, { acc: PlatformAccessory; def: AccessoryDef }>();

  private readonly cfg: Required<Omit<PelloPlatformConfig, 'name'>> & { name: string };
  private readonly client?: PelloClient;

  private values?: PelloValues;
  private lastOk = 0;
  private lastError?: string;
  private pollTimer?: NodeJS.Timeout;

  /** Pokoje BERO (głowice + czujniki) wykryte przy starcie i ich ostatni odczyt („vid@tid” → wartość). */
  private rooms: RoomInfo[] = [];
  private roomValues = new Map<string, string>();
  private lastRoomsOk = 0;
  private lastRoomsError?: string;
  private roomTimer?: NodeJS.Timeout;
  /** Temperatura wybrana przez programator przed przejściem pokoju w tryb ręczny (do powrotu w trybie Auto). */
  private readonly roomSchedulePre = new Map<number, number>();
  /** Ostatnio odczytana wybrana temperatura pokoju — do logowania zmian dokonanych przez programator. */
  private readonly lastPre = new Map<number, number>();

  /** Zapisy czekające na wysłanie (debounce suwaków w Home) i te, których sterownik jeszcze nie pokazał. Klucz „vid@tid”. */
  private readonly pending = new Map<string, { value: number; timer?: NodeJS.Timeout; until: number }>();
  /** Rejestry zapisane, których świeży odczyt jeszcze tego nie potwierdził (ostatni odczyt może być nieaktualny). */
  private readonly unconfirmed = new Set<string>();

  constructor(
    private readonly log: Logging,
    config: PlatformConfig,
    private readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    const c = config as PlatformConfig & Partial<PelloPlatformConfig>;
    this.cfg = {
      name: c.name ?? 'Kocioł',
      host: (c.host ?? '').trim(),
      username: c.username ?? '',
      password: c.password ?? '',
      pollInterval: Math.max(10, Number(c.pollInterval ?? 30)),
      lowFuelThreshold: Math.min(100, Math.max(0, Number(c.lowFuelThreshold ?? 20))),
      hotWater: c.hotWater ?? true,
      showFuelTile: c.showFuelTile ?? true,
      fuelAsHumidity: c.fuelAsHumidity ?? false,
      showAlarmSensor: c.showAlarmSensor ?? true,
      showTemperatureSensors: c.showTemperatureSensors ?? true,
      showSummerSwitch: c.showSummerSwitch ?? false,
      rooms: c.rooms ?? true,
      roomPollInterval: Math.max(30, Number(c.roomPollInterval ?? 60)),
      lowBatteryThreshold: Math.min(100, Math.max(0, Number(c.lowBatteryThreshold ?? 20))),
    };

    if (!this.cfg.host || !this.cfg.username || !this.cfg.password) {
      this.log.error('Brak konfiguracji: podaj host, login i hasło sterownika Pello. Wtyczka nic nie robi.');
      return;
    }

    this.client = new PelloClient({ host: this.cfg.host, username: this.cfg.username, password: this.cfg.password });
    api.on('didFinishLaunching', () => void this.start());
    api.on('shutdown', () => {
      if (this.pollTimer) clearInterval(this.pollTimer);
      if (this.roomTimer) clearInterval(this.roomTimer);
      for (const p of this.pending.values()) if (p.timer) clearTimeout(p.timer);
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory);
  }

  // ───────────────────────────── start i odpytywanie ─────────────────────────────

  private async start(): Promise<void> {
    let info: PelloInfo = {};
    try {
      info = await this.client!.readInfo();
      this.log.info(
        `Połączono ze sterownikiem ${info.type ?? '?'} ${info.hardwareVersion ?? ''} ` +
          `(oprogramowanie ${info.softwareVersion ?? '?'}, „${info.deviceName ?? ''}”).`,
      );
    } catch (e) {
      this.log.warn(`Nie udało się odczytać informacji o sterowniku: ${msg(e)}`);
    }
    await this.poll();
    if (this.cfg.rooms) {
      await this.discoverRooms();
      if (this.rooms.length) await this.pollRooms();
    }

    const id = info.serialNumber ?? this.cfg.host;
    const defs = this.buildDefinitions();
    const keep = new Set<string>();
    for (const def of defs) {
      const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${id}:${def.key}`);
      keep.add(uuid);
      let acc = this.cached.get(uuid);
      if (!acc) {
        acc = new this.api.platformAccessory(def.name, uuid);
        def.setup(acc);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
        this.log.info(`Dodano akcesorium: ${def.name}`);
      } else {
        def.setup(acc);
      }
      acc
        .getService(this.Service.AccessoryInformation)!
        .setCharacteristic(this.Characteristic.Manufacturer, 'Elektro-System (eSterownik)')
        .setCharacteristic(this.Characteristic.Model, `${info.type ?? 'pello'} ${info.hardwareVersion ?? ''}`.trim())
        .setCharacteristic(this.Characteristic.SerialNumber, `${(info.serialNumber ?? 'pello').slice(-12)}-${def.key}`)
        .setCharacteristic(this.Characteristic.FirmwareRevision, firmware(info.softwareVersion));
      this.active.set(def.key, { acc, def });
    }

    const stale = [...this.cached.values()].filter((a) => !keep.has(a.UUID));
    if (stale.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      this.log.info(`Usunięto nieużywane akcesoria: ${stale.map((a) => a.displayName).join(', ')}`);
    }

    this.refreshAll();
    this.pollTimer = setInterval(() => void this.poll().then(() => this.refreshAll()), this.cfg.pollInterval * 1000);
    if (this.rooms.length) {
      this.roomTimer = setInterval(() => void this.pollRooms().then(() => this.refreshAll()), this.cfg.roomPollInterval * 1000);
    }
  }

  // ───────────────────────────── pokoje BERO ─────────────────────────────

  /** Pokoje: vid 100–119; głowice: vid 21–70 (rejestr room_id); czujnik pokoju: vid = numer pokoju + 1. */
  private async discoverRooms(): Promise<void> {
    try {
      const keys: Array<[number, string]> = [];
      for (let vid = ROOM_VID_FIRST; vid <= ROOM_VID_LAST; vid++) keys.push([vid, 'name'], [vid, 'enable']);
      for (let vid = VALVE_VID_FIRST; vid <= VALVE_VID_LAST; vid++) keys.push([vid, 'room_id'], [vid, 'bat']);
      const r = await this.client!.readRegisters(keys);
      const rooms: RoomInfo[] = [];
      for (let vid = ROOM_VID_FIRST; vid <= ROOM_VID_LAST; vid++) {
        const name = (r.get(`${vid}@name`) ?? '').trim();
        const enable = r.get(`${vid}@enable`);
        if (!name || enable === undefined || enable === '255') continue;
        const idx = vid - ROOM_VID_FIRST;
        const valves: number[] = [];
        for (let v = VALVE_VID_FIRST; v <= VALVE_VID_LAST; v++) {
          // Niesparowana głowica nie ma baterii (brak aktualnych danych).
          if (r.get(`${v}@room_id`) === String(idx) && r.has(`${v}@bat`)) valves.push(v);
        }
        rooms.push({ vid, idx, name: homeKitName(name), sensorVid: idx + 1, valves });
      }
      this.rooms = rooms;
      if (rooms.length) {
        this.log.info(`Pokoje BERO: ${rooms.map((p) => `${p.name} (głowic: ${p.valves.length})`).join(', ')}`);
      } else {
        this.log.info(`Pokoje BERO: nie znaleziono skonfigurowanych pokoi (odczytano ${r.size} z ${keys.length} rejestrów).`);
      }
    } catch (e) {
      this.log.warn(`Nie udało się odczytać pokoi BERO: ${msg(e)}`);
    }
  }

  private async pollRooms(): Promise<void> {
    const keys: Array<[number, string]> = [];
    for (const room of this.rooms) {
      for (const t of ['temp', 'temp_pre', 't_lo', 't_norm', 't_hi', 'heat']) keys.push([room.vid, t]);
      for (const t of ['temp', 'rh', 'bat']) keys.push([room.sensorVid, t]);
      for (const v of room.valves) for (const t of ['vpos', 'vtemp', 'bat']) keys.push([v, t]);
    }
    try {
      this.roomValues = await this.client!.readRegisters(keys);
      this.lastRoomsOk = Date.now();
      this.logPresetChanges();
      if (this.lastRoomsError) {
        this.log.info('Odczyt pokoi przywrócony.');
        this.lastRoomsError = undefined;
      }
    } catch (e) {
      const m = `Pokoje: ${msg(e)}`;
      if (m !== this.lastRoomsError) this.log.warn(m);
      this.lastRoomsError = m;
    }
  }

  /** Loguje zmiany wybranej temperatury, których nie zleciła wtyczka (programator, panel, aplikacja eSterownik). */
  private logPresetChanges(): void {
    for (const room of this.rooms) {
      const pre = this.confirmed(room.vid, 'temp_pre');
      if (pre === undefined) continue;
      const before = this.lastPre.get(room.vid);
      this.lastPre.set(room.vid, pre);
      if (before === undefined || before === pre || this.pending.has(`${room.vid}@temp_pre`)) continue;
      const how = before === MANUAL_PRESET ? ' — tryb ręczny zakończony' : '';
      this.log.info(`${room.name}: wybrana temperatura zmieniona poza Home: ${PRESET_NAMES[before] ?? before} → ${PRESET_NAMES[pre] ?? pre}${how}`);
    }
  }

  private get roomsOnline(): boolean {
    return this.roomValues.size > 0 && Date.now() - this.lastRoomsOk < (this.cfg.roomPollInterval * 3 + 30) * 1000;
  }

  private async poll(): Promise<void> {
    try {
      const v = await this.client!.readAll();
      this.values = v;
      this.lastOk = Date.now();
      if (this.lastError) {
        this.log.info('Połączenie ze sterownikiem przywrócone.');
        this.lastError = undefined;
      }
      this.logAlarmChanges(v);
    } catch (e) {
      const m = msg(e);
      if (m !== this.lastError) this.log.warn(m);
      this.lastError = m;
    }
  }

  private refreshAll(): void {
    for (const { acc, def } of this.active.values()) {
      try {
        def.update(acc);
      } catch (e) {
        this.log.debug(`Błąd odświeżania ${def.name}: ${msg(e)}`);
      }
    }
  }

  /** Dane są „świeże”, jeśli ostatni udany odczyt był niedawno. Inaczej HomeKit pokaże „Brak odpowiedzi”. */
  private get online(): boolean {
    return !!this.values && Date.now() - this.lastOk < (this.cfg.pollInterval * 3 + 30) * 1000;
  }

  /** Wartość rejestru sterownika z uwzględnieniem zapisu, który jeszcze nie dotarł / nie pokazał się w sterowniku. */
  private reg(tid: string): number | undefined {
    return this.regOf(0, tid);
  }

  /** Jak reg(), dla dowolnego urządzenia (vid 0 = sterownik, pozostałe = pokoje, głowice, czujniki). */
  private regOf(vid: number, tid: string): number | undefined {
    const p = this.pending.get(`${vid}@${tid}`);
    if (p && Date.now() < p.until) return p.value;
    return this.confirmed(vid, tid);
  }

  /** Wartość, którą sterownik faktycznie zgłosił w ostatnim odczycie. */
  private confirmed(vid: number, tid: string): number | undefined {
    if (vid === 0) return num(this.values, tid);
    const raw = this.roomValues.get(`${vid}@${tid}`);
    if (raw === undefined || raw.trim() === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }

  private requireOnline(): void {
    if (!this.online) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  // ───────────────────────────── zapis ─────────────────────────────

  private queueWrite(tid: WritableRegister, requested: number): void {
    this.requireOnline();
    this.schedule(0, tid, sanitize(tid, requested), describe(tid));
  }

  /** Zmiana temperatury pokoju z Home: nowa komfortowa+ (t_hi) i przełączenie pokoju na nią (tryb ręczny). */
  private queueRoomManual(room: RoomInfo, requested: number): void {
    if (!this.roomsOnline) throw this.commError();
    this.schedule(room.vid, 't_hi', sanitizeRoomTemp(requested), `${room.name}: temperaturę ręczną (komfortowa+)`);
    this.enterManual(room);
  }

  /** Tryb ręczny: pokój na komfortowej+. Zapamiętuje temperaturę wybraną wcześniej przez programator. */
  private enterManual(room: RoomInfo): void {
    if (!this.roomsOnline) throw this.commError();
    const pre = this.regOf(room.vid, 'temp_pre');
    if (pre !== undefined && pre !== MANUAL_PRESET) this.roomSchedulePre.set(room.vid, pre);
    // Planowane zawsze po t_hi (ten sam czas opóźnienia), więc sterownik dostaje najpierw nową wartość, potem przełączenie.
    this.schedule(room.vid, 'temp_pre', MANUAL_PRESET, `${room.name}: tryb ręczny (komfortowa+)`);
  }

  /** Tryb Auto: powrót do temperatury, którą pokój miał przed trybem ręcznym (domyślnie komfortowa). */
  private leaveManual(room: RoomInfo): void {
    if (!this.roomsOnline) throw this.commError();
    if (this.regOf(room.vid, 'temp_pre') !== MANUAL_PRESET) return;
    const back = this.roomSchedulePre.get(room.vid) ?? 2;
    this.schedule(room.vid, 'temp_pre', back, `${room.name}: powrót do programatora (${PRESET_NAMES[back]})`);
  }

  private schedule(vid: number, tid: string, value: number, label: string): void {
    const key = `${vid}@${tid}`;
    const prev = this.pending.get(key);
    if (prev?.timer) clearTimeout(prev.timer);
    const entry = { value, until: Date.now() + 120_000, timer: undefined as NodeJS.Timeout | undefined };
    entry.timer = setTimeout(() => void this.flushWrite(vid, tid, value, label), WRITE_DEBOUNCE_MS);
    this.pending.set(key, entry);
  }

  private async flushWrite(vid: number, tid: string, value: number, label: string): Promise<void> {
    const key = `${vid}@${tid}`;
    const entry = this.pending.get(key);
    if (entry) entry.timer = undefined;
    // Usuwa wpis tylko, jeśli to nadal ten sam zapis — nowszy (zlecony w międzyczasie) zostaje.
    const settle = () => {
      if (entry && this.pending.get(key) === entry) this.pending.delete(key);
    };
    // Pomijamy zapis tylko, gdy sterownik już ma tę wartość i odczyt jest świeży (nie sprzed naszego poprzedniego zapisu).
    if (this.confirmed(vid, tid) === value && !this.unconfirmed.has(key)) {
      settle();
      return;
    }
    try {
      await this.client!.writeRegister(tid, value, vid);
      this.unconfirmed.add(key);
      this.log.info(`Ustawiono ${label}: ${value}`);
      // Potwierdzenie: odczyt po chwili; dopóki sterownik nie pokaże nowej wartości, trzymamy ją lokalnie.
      setTimeout(() => {
        void (vid === 0 ? this.poll() : this.pollRooms()).then(() => {
          this.unconfirmed.delete(key);
          if (this.confirmed(vid, tid) === value) settle();
          this.refreshAll();
        });
      }, 2500);
    } catch (e) {
      this.log.error(`Nie udało się ustawić ${label} na ${value}: ${msg(e)}`);
      settle();
      this.refreshAll();
    }
  }

  // ───────────────────────────── akcesoria ─────────────────────────────

  private buildDefinitions(): AccessoryDef[] {
    const defs: AccessoryDef[] = [this.boilerDef()];
    if (this.cfg.hotWater) defs.push(this.hotWaterDef());
    if (this.cfg.showFuelTile) defs.push(this.fuelDef());
    if (this.cfg.showAlarmSensor) defs.push(this.alarmDef());
    if (this.cfg.showTemperatureSensors) {
      const d = this.sensorsDef();
      if (d) defs.push(d);
    }
    if (this.cfg.showSummerSwitch) defs.push(this.summerDef());
    for (const room of this.rooms) defs.push(this.roomDef(room));
    return defs;
  }

  /** Kocioł: termostat CO (temp. kotła, nastawa 42–80 °C) + bateria = poziom pelletu. */
  private boilerDef(): AccessoryDef {
    const C = this.Characteristic;
    const S = this.Service;
    return {
      key: 'boiler',
      name: this.cfg.name,
      setup: (acc) => {
        const t = this.service(acc, S.Thermostat, this.cfg.name);
        t.getCharacteristic(C.CurrentTemperature).setProps({ minValue: -50, maxValue: 120, minStep: 0.1 }).onGet(() => this.get(() => this.reg('tkot_value')));
        prime(t.getCharacteristic(C.TargetTemperature), this.reg('kot_tzad') ?? WRITABLE.kot_tzad.min)
          .setProps({ minValue: WRITABLE.kot_tzad.min, maxValue: WRITABLE.kot_tzad.max, minStep: 1 })
          .onGet(() => this.get(() => this.reg('kot_tzad')))
          .onSet((v) => this.queueWrite('kot_tzad', Number(v)));
        prime(t.getCharacteristic(C.TargetHeatingCoolingState), C.TargetHeatingCoolingState.HEAT)
          .setProps({ validValues: [C.TargetHeatingCoolingState.HEAT] })
          .onGet(() => C.TargetHeatingCoolingState.HEAT)
          .onSet(() => undefined);
        t.getCharacteristic(C.CurrentHeatingCoolingState).onGet(() => this.get(() => this.boilerHeating()));
        t.getCharacteristic(C.TemperatureDisplayUnits).setProps({ validValues: [C.TemperatureDisplayUnits.CELSIUS] }).onGet(() => C.TemperatureDisplayUnits.CELSIUS);
        if (!t.testCharacteristic(C.StatusFault)) t.addOptionalCharacteristic(C.StatusFault);

        const b = this.service(acc, S.Battery, 'Pellet');
        b.getCharacteristic(C.BatteryLevel).onGet(() => this.get(() => this.fuelLevel()));
        b.getCharacteristic(C.StatusLowBattery).onGet(() => this.get(() => this.lowFuel()));
        b.getCharacteristic(C.ChargingState).onGet(() => C.ChargingState.NOT_CHARGEABLE);
        t.setPrimaryService(true);
      },
      update: (acc) => {
        const t = acc.getService(S.Thermostat)!;
        const b = acc.getService(S.Battery)!;
        if (!this.online) {
          t.updateCharacteristic(C.CurrentTemperature, this.commError());
          return;
        }
        setIf(t, C.CurrentTemperature, this.reg('tkot_value'));
        setIf(t, C.TargetTemperature, clampTo(this.reg('kot_tzad'), WRITABLE.kot_tzad));
        t.updateCharacteristic(C.CurrentHeatingCoolingState, this.boilerHeating());
        t.updateCharacteristic(C.StatusFault, this.activeAlarms().length ? 1 : 0);
        setIf(b, C.BatteryLevel, this.fuelLevel());
        b.updateCharacteristic(C.StatusLowBattery, this.lowFuel());
      },
    };
  }

  /** Ciepła woda: termostat CWU. Wył. = CWU wyłączona, Grzanie = załączona, Auto = wg programatora. */
  private hotWaterDef(): AccessoryDef {
    const C = this.Characteristic;
    const S = this.Service;
    const toHomeKit = (state: number | undefined): number => {
      if (state === 0) return C.TargetHeatingCoolingState.OFF;
      if (state === 1) return C.TargetHeatingCoolingState.AUTO;
      return C.TargetHeatingCoolingState.HEAT; // 2 = załączone, 3/4 = +1 h / +2 h
    };
    return {
      key: 'hotwater',
      name: 'Ciepła woda',
      setup: (acc) => {
        const t = this.service(acc, S.Thermostat, 'Ciepła woda');
        t.getCharacteristic(C.CurrentTemperature).setProps({ minValue: -50, maxValue: 120, minStep: 0.1 }).onGet(() => this.get(() => this.reg('tcwu_value')));
        prime(t.getCharacteristic(C.TargetTemperature), this.reg('cwu_tzad') ?? WRITABLE.cwu_tzad.min)
          .setProps({ minValue: WRITABLE.cwu_tzad.min, maxValue: WRITABLE.cwu_tzad.max, minStep: 1 })
          .onGet(() => this.get(() => this.reg('cwu_tzad')))
          .onSet((v) => this.queueWrite('cwu_tzad', Number(v)));
        t.getCharacteristic(C.TargetHeatingCoolingState)
          .setProps({ validValues: [C.TargetHeatingCoolingState.OFF, C.TargetHeatingCoolingState.HEAT, C.TargetHeatingCoolingState.AUTO] })
          .onGet(() => this.get(() => toHomeKit(this.reg('cwu_state'))))
          .onSet((v) => {
            const mode = Number(v);
            const state = mode === C.TargetHeatingCoolingState.OFF ? 0 : mode === C.TargetHeatingCoolingState.AUTO ? 1 : 2;
            const current = this.reg('cwu_state');
            // „Grzanie” przy trybie +1 h / +2 h nie zmienia nic — to też jest grzanie.
            if (state === 2 && (current === 3 || current === 4)) return;
            this.queueWrite('cwu_state', state);
          });
        t.getCharacteristic(C.CurrentHeatingCoolingState).onGet(() => this.get(() => this.hotWaterHeating()));
        t.getCharacteristic(C.TemperatureDisplayUnits).setProps({ validValues: [C.TemperatureDisplayUnits.CELSIUS] }).onGet(() => C.TemperatureDisplayUnits.CELSIUS);
      },
      update: (acc) => {
        const t = acc.getService(S.Thermostat)!;
        if (!this.online) {
          t.updateCharacteristic(C.CurrentTemperature, this.commError());
          return;
        }
        setIf(t, C.CurrentTemperature, this.reg('tcwu_value'));
        setIf(t, C.TargetTemperature, clampTo(this.reg('cwu_tzad'), WRITABLE.cwu_tzad));
        t.updateCharacteristic(C.TargetHeatingCoolingState, toHomeKit(this.reg('cwu_state')));
        t.updateCharacteristic(C.CurrentHeatingCoolingState, this.hotWaterHeating());
      },
    };
  }

  /**
   * Pellet: czujnik „Mało pelletu” (otwarty = poniżej progu, z powiadomieniem) + bateria = % pelletu
   * (widoczna w szczegółach akcesorium, ostrzeżenie „słaba bateria” przy niskim poziomie).
   * Opcjonalnie (fuelAsHumidity) także kafelek z % jako czujnik wilgotności — Home podpisze go „Wilgotność”.
   */
  private fuelDef(): AccessoryDef {
    const C = this.Characteristic;
    const S = this.Service;
    const humidity = this.cfg.fuelAsHumidity;
    return {
      key: 'fuel',
      name: 'Pellet',
      setup: (acc) => {
        const old = acc.getService(S.HumiditySensor);
        if (old && !humidity) acc.removeService(old);
        const low = this.service(acc, S.ContactSensor, 'Mało pelletu');
        low.getCharacteristic(C.ContactSensorState).onGet(() => this.get(() => this.lowFuelContact()));
        const b = this.service(acc, S.Battery, 'Pellet');
        b.getCharacteristic(C.BatteryLevel).onGet(() => this.get(() => this.fuelLevel()));
        b.getCharacteristic(C.StatusLowBattery).onGet(() => this.get(() => this.lowFuel()));
        b.getCharacteristic(C.ChargingState).onGet(() => C.ChargingState.NOT_CHARGEABLE);
        low.setPrimaryService(true);
        if (humidity) {
          const h = this.service(acc, S.HumiditySensor, 'Pellet w zasobniku');
          h.getCharacteristic(C.CurrentRelativeHumidity).onGet(() => this.get(() => this.fuelLevel()));
        }
      },
      update: (acc) => {
        const low = acc.getService(S.ContactSensor)!;
        const h = acc.getService(S.HumiditySensor);
        if (!this.online) {
          low.updateCharacteristic(C.ContactSensorState, this.commError());
          h?.updateCharacteristic(C.CurrentRelativeHumidity, this.commError());
          return;
        }
        low.updateCharacteristic(C.ContactSensorState, this.lowFuelContact());
        if (h) setIf(h, C.CurrentRelativeHumidity, this.fuelLevel());
        const b = acc.getService(S.Battery)!;
        setIf(b, C.BatteryLevel, this.fuelLevel());
        b.updateCharacteristic(C.StatusLowBattery, this.lowFuel());
      },
    };
  }

  /** Alarm kotła: czujnik kontaktowy „otwarty”, gdy sterownik zgłasza jakikolwiek alarm. */
  private alarmDef(): AccessoryDef {
    const C = this.Characteristic;
    const S = this.Service;
    return {
      key: 'alarm',
      name: 'Alarm kotła',
      setup: (acc) => {
        const s = this.service(acc, S.ContactSensor, 'Alarm kotła');
        s.getCharacteristic(C.ContactSensorState).onGet(() =>
          this.get(() => (this.activeAlarms().length ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED)),
        );
        if (!s.testCharacteristic(C.StatusFault)) s.addOptionalCharacteristic(C.StatusFault);
      },
      update: (acc) => {
        const s = acc.getService(S.ContactSensor)!;
        if (!this.online) {
          s.updateCharacteristic(C.ContactSensorState, this.commError());
          return;
        }
        s.updateCharacteristic(
          C.ContactSensorState,
          this.activeAlarms().length ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED,
        );
      },
    };
  }

  /** Pozostałe temperatury — tylko czujniki, które sterownik faktycznie mierzy. */
  private sensorsDef(): AccessoryDef | undefined {
    const C = this.Characteristic;
    const S = this.Service;
    const present = TEMPERATURE_SENSORS.filter((s) => num(this.values, s.tid) !== undefined);
    if (!present.length) return undefined;
    return {
      key: 'sensors',
      name: 'Temperatury kotła',
      setup: (acc) => {
        // Usuń czujniki, których już nie ma (np. odłączony czujnik).
        for (const svc of [...acc.services]) {
          if (svc.UUID === S.TemperatureSensor.UUID && !present.some((p) => p.tid === svc.subtype)) acc.removeService(svc);
        }
        for (const s of present) {
          const svc = this.service(acc, S.TemperatureSensor, s.name, s.tid);
          svc.getCharacteristic(C.CurrentTemperature).setProps({ minValue: -50, maxValue: 1000, minStep: 0.1 }).onGet(() => this.get(() => this.reg(s.tid)));
        }
      },
      update: (acc) => {
        for (const s of present) {
          const svc = acc.getServiceById(S.TemperatureSensor, s.tid);
          if (!svc) continue;
          if (!this.online) svc.updateCharacteristic(C.CurrentTemperature, this.commError());
          else setIf(svc, C.CurrentTemperature, this.reg(s.tid));
        }
      },
    };
  }

  /** Opcjonalny przełącznik „Tryb lato” (kocioł grzeje tylko CWU). */
  private summerDef(): AccessoryDef {
    const C = this.Characteristic;
    const S = this.Service;
    return {
      key: 'summer',
      name: 'Tryb lato',
      setup: (acc) => {
        const s = this.service(acc, S.Switch, 'Tryb lato');
        s.getCharacteristic(C.On)
          .onGet(() => this.get(() => this.reg('zima_lato') === 1))
          .onSet((v) => this.queueWrite('zima_lato', v ? 1 : 0));
      },
      update: (acc) => {
        if (!this.online) return;
        acc.getService(S.Switch)!.updateCharacteristic(C.On, this.reg('zima_lato') === 1);
      },
    };
  }

  /**
   * Pokój BERO: termostat z temperaturą z czujnika pokojowego (gdy go nie ma — średnia z głowic),
   * temperaturą zadaną (ta z trzech nastaw, która teraz obowiązuje), stanem grzania (zawór otwarty),
   * wilgotnością z czujnika i baterią (najsłabsza z głowic i czujnika).
   */
  private roomDef(room: RoomInfo): AccessoryDef {
    const C = this.Characteristic;
    const S = this.Service;
    const hasHumidity = this.confirmed(room.sensorVid, 'rh') !== undefined;
    return {
      key: `room-${room.idx}`,
      name: room.name,
      setup: (acc) => {
        const t = this.service(acc, S.Thermostat, room.name);
        t.getCharacteristic(C.CurrentTemperature)
          .setProps({ minValue: -20, maxValue: 60, minStep: 0.1 })
          .onGet(() => this.roomGet(() => this.roomTemp(room)));
        prime(t.getCharacteristic(C.TargetTemperature), clampTo(this.roomTarget(room), ROOM_TEMP) ?? 21)
          .setProps({ minValue: ROOM_TEMP.min, maxValue: ROOM_TEMP.max, minStep: ROOM_TEMP.step })
          .onGet(() => this.roomGet(() => clampTo(this.roomTarget(room), ROOM_TEMP)))
          .onSet((v) => this.queueRoomManual(room, Number(v)));
        // Ogrzewanie = tryb ręczny (komfortowa+), Auto = programator.
        prime(t.getCharacteristic(C.TargetHeatingCoolingState), C.TargetHeatingCoolingState.AUTO)
          .setProps({ validValues: [C.TargetHeatingCoolingState.HEAT, C.TargetHeatingCoolingState.AUTO] })
          .onGet(() => this.roomGet(() => this.roomMode(room)))
          .onSet((v) => (Number(v) === C.TargetHeatingCoolingState.HEAT ? this.enterManual(room) : this.leaveManual(room)));
        const saved = Number((acc.context as { schedulePre?: number }).schedulePre);
        if (Number.isInteger(saved) && saved !== MANUAL_PRESET) this.roomSchedulePre.set(room.vid, saved);
        t.getCharacteristic(C.CurrentHeatingCoolingState).onGet(() => this.roomGet(() => this.roomHeating(room)));
        t.getCharacteristic(C.TemperatureDisplayUnits).setProps({ validValues: [C.TemperatureDisplayUnits.CELSIUS] }).onGet(() => C.TemperatureDisplayUnits.CELSIUS);
        if (hasHumidity) {
          if (!t.testCharacteristic(C.CurrentRelativeHumidity)) t.addOptionalCharacteristic(C.CurrentRelativeHumidity);
          t.getCharacteristic(C.CurrentRelativeHumidity).onGet(() => this.roomGet(() => this.roomHumidity(room)));
        } else if (t.testCharacteristic(C.CurrentRelativeHumidity)) {
          t.removeCharacteristic(t.getCharacteristic(C.CurrentRelativeHumidity));
        }
        const b = this.service(acc, S.Battery, `${room.name} bateria`);
        b.getCharacteristic(C.BatteryLevel).onGet(() => this.roomGet(() => this.roomBattery(room)));
        b.getCharacteristic(C.StatusLowBattery).onGet(() => this.roomGet(() => this.roomLowBattery(room)));
        b.getCharacteristic(C.ChargingState).onGet(() => C.ChargingState.NOT_CHARGEABLE);
        t.setPrimaryService(true);
      },
      update: (acc) => {
        const t = acc.getService(S.Thermostat)!;
        const b = acc.getService(S.Battery)!;
        if (!this.roomsOnline) {
          t.updateCharacteristic(C.CurrentTemperature, this.commError());
          return;
        }
        const cur = this.roomTemp(room);
        if (cur === undefined) t.updateCharacteristic(C.CurrentTemperature, this.commError());
        else t.updateCharacteristic(C.CurrentTemperature, cur);
        setIf(t, C.TargetTemperature, clampTo(this.roomTarget(room), ROOM_TEMP));
        setIf(t, C.TargetHeatingCoolingState, this.roomMode(room));
        t.updateCharacteristic(C.CurrentHeatingCoolingState, this.roomHeating(room));
        (acc.context as { schedulePre?: number }).schedulePre = this.roomSchedulePre.get(room.vid);
        if (hasHumidity) setIf(t, C.CurrentRelativeHumidity, this.roomHumidity(room));
        setIf(b, C.BatteryLevel, this.roomBattery(room));
        b.updateCharacteristic(C.StatusLowBattery, this.roomLowBattery(room));
      },
    };
  }

  private roomGet<T extends CharacteristicValue>(fn: () => T | undefined): T {
    if (!this.roomsOnline) throw this.commError();
    const v = fn();
    if (v === undefined) throw this.commError();
    return v;
  }

  private roomTemp(room: RoomInfo): number | undefined {
    const sensor = this.confirmed(room.sensorVid, 'temp');
    if (sensor !== undefined) return round1(sensor);
    const heads = room.valves.map((v) => this.confirmed(v, 'vtemp')).filter((x): x is number => x !== undefined);
    return heads.length ? round1(heads.reduce((a, b) => a + b, 0) / heads.length) : undefined;
  }

  /** Temperatura zadana: w trybie ręcznym komfortowa+ (z zapisem w toku), inaczej ta, którą wybrał programator. */
  private roomTarget(room: RoomInfo): number | undefined {
    return this.regOf(room.vid, 'temp_pre') === MANUAL_PRESET ? this.regOf(room.vid, 't_hi') : this.confirmed(room.vid, 'temp');
  }

  private roomMode(room: RoomInfo): number | undefined {
    const C = this.Characteristic;
    const pre = this.regOf(room.vid, 'temp_pre');
    if (pre === undefined) return undefined;
    return pre === MANUAL_PRESET ? C.TargetHeatingCoolingState.HEAT : C.TargetHeatingCoolingState.AUTO;
  }

  private roomHeating(room: RoomInfo): number {
    const C = this.Characteristic;
    const open = room.valves.some((v) => (this.confirmed(v, 'vpos') ?? 0) > 0);
    return open ? C.CurrentHeatingCoolingState.HEAT : C.CurrentHeatingCoolingState.OFF;
  }

  private roomHumidity(room: RoomInfo): number | undefined {
    const rh = this.confirmed(room.sensorVid, 'rh');
    return rh === undefined ? undefined : Math.round(Math.min(100, Math.max(0, rh)));
  }

  private roomBattery(room: RoomInfo): number | undefined {
    const levels = [room.sensorVid, ...room.valves].map((v) => this.confirmed(v, 'bat')).filter((x): x is number => x !== undefined);
    return levels.length ? Math.round(Math.min(...levels)) : undefined;
  }

  private roomLowBattery(room: RoomInfo): number {
    const C = this.Characteristic;
    const level = this.roomBattery(room);
    return level !== undefined && level <= this.cfg.lowBatteryThreshold
      ? C.StatusLowBattery.BATTERY_LEVEL_LOW
      : C.StatusLowBattery.BATTERY_LEVEL_NORMAL;
  }

  // ───────────────────────────── pomocnicze ─────────────────────────────

  private service(acc: PlatformAccessory, type: ServiceCtor, name: string, subtype?: string) {
    const C = this.Characteristic;
    const existing = subtype ? acc.getServiceById(type, subtype) : acc.getService(type);
    // Konkretne typy usług (Thermostat, Battery…) mają konstruktor (nazwa, subtyp).
    const Ctor = type as unknown as new (displayName: string, subtype?: string) => ServiceClass;
    const svc = existing ?? acc.addService(new Ctor(name, subtype));
    if (!svc.testCharacteristic(C.ConfiguredName)) svc.addOptionalCharacteristic(C.ConfiguredName);
    if (!existing) svc.setCharacteristic(C.ConfiguredName, name);
    svc.setCharacteristic(C.Name, name);
    return svc;
  }

  private get<T extends CharacteristicValue>(fn: () => T | undefined): T {
    this.requireOnline();
    const v = fn();
    if (v === undefined) throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    return v;
  }

  private commError() {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  private boilerHeating(): number {
    const C = this.Characteristic;
    const kot = this.reg('kot_status'); // 0 wył., 1 podtrzymanie, 2 grzanie
    const pl = this.reg('pl_status'); // 0 stop, 1 rozpalanie, 2 grzanie, 3 wygaszanie, 4 czyszczenie
    return kot === 2 || pl === 1 || pl === 2 ? C.CurrentHeatingCoolingState.HEAT : C.CurrentHeatingCoolingState.OFF;
  }

  private hotWaterHeating(): number {
    const C = this.Characteristic;
    const out = this.reg('cwu_out_state'); // 0 wył., 1 podgrzewanie, 2 podgrzewanie (priorytet)
    return out !== undefined && out > 0 ? C.CurrentHeatingCoolingState.HEAT : C.CurrentHeatingCoolingState.OFF;
  }

  private fuelLevel(): number | undefined {
    const v = this.reg('fuel_level');
    return v === undefined ? undefined : Math.round(Math.min(100, Math.max(0, v)));
  }

  private lowFuel(): number {
    const C = this.Characteristic;
    const v = this.fuelLevel();
    const low = (v !== undefined && v <= this.cfg.lowFuelThreshold) || this.reg('alarm_zasobnik') === 1;
    return low ? C.StatusLowBattery.BATTERY_LEVEL_LOW : C.StatusLowBattery.BATTERY_LEVEL_NORMAL;
  }

  private lowFuelContact(): number {
    const C = this.Characteristic;
    return this.lowFuel() === C.StatusLowBattery.BATTERY_LEVEL_LOW
      ? C.ContactSensorState.CONTACT_NOT_DETECTED
      : C.ContactSensorState.CONTACT_DETECTED;
  }

  private activeAlarms(): string[] {
    return Object.keys(ALARMS).filter((tid) => num(this.values, tid) === 1);
  }

  private previousAlarms = new Set<string>();
  private previousBurner?: string;

  private logAlarmChanges(v: PelloValues): void {
    const now = new Set(Object.keys(ALARMS).filter((tid) => num(v, tid) === 1));
    for (const tid of now) if (!this.previousAlarms.has(tid)) this.log.warn(`ALARM: ${ALARMS[tid]}`);
    for (const tid of this.previousAlarms) if (!now.has(tid)) this.log.info(`Alarm ustąpił: ${ALARMS[tid]}`);
    this.previousAlarms = now;

    const burner = v['pl_status'];
    if (burner !== undefined && burner !== this.previousBurner) {
      this.log.debug(`Palnik: ${BURNER_STATUS[burner] ?? burner}, kocioł ${v['tkot_value']} °C, pellet ${v['fuel_level']}%`);
      this.previousBurner = burner;
    }
  }
}

// ───────────────────────────── funkcje ─────────────────────────────

/** Temperatura pokoju do zapisu: krok 0,1 °C, zakres sterownika 10–40 °C. */
export function sanitizeRoomTemp(value: number): number {
  if (!Number.isFinite(value)) throw new PelloError(`Nieprawidłowa temperatura: ${value}`);
  const v = Math.min(ROOM_TEMP.max, Math.max(ROOM_TEMP.min, value));
  return Math.round(v * 10) / 10;
}

/** Nazwa zgodna z wymaganiami HomeKit: litery, cyfry, spacje i podstawowa interpunkcja; zaczyna i kończy się literą/cyfrą. */
export function homeKitName(name: string): string {
  const cleaned = name
    .replace(/[^\p{L}\p{N} '.,-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  return cleaned || 'Pokój';
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function msg(e: unknown): string {
  if (e instanceof PelloError) return e.message;
  return e instanceof Error ? e.message : String(e);
}

function describe(tid: WritableRegister): string {
  return {
    kot_tzad: 'temperaturę zadaną kotła',
    cwu_tzad: 'temperaturę zadaną CWU',
    cwu_state: 'tryb CWU',
    zima_lato: 'tryb zima/lato',
  }[tid];
}

/** Zaokrągla i przycina wartość do tego, co sterownik przyjmie. */
export function sanitize(tid: WritableRegister, value: number): number {
  const spec = WRITABLE[tid];
  if (!Number.isFinite(value)) throw new PelloError(`Nieprawidłowa wartość dla ${tid}: ${value}`);
  if ('values' in spec) {
    const v = Math.round(value);
    if (!(spec.values as readonly number[]).includes(v)) throw new PelloError(`Niedozwolona wartość ${tid}=${value}`);
    return v;
  }
  const stepped = Math.round(value / spec.step) * spec.step;
  return Math.min(spec.max, Math.max(spec.min, stepped));
}

function clampTo(v: number | undefined, spec: { min: number; max: number }): number | undefined {
  return v === undefined ? undefined : Math.min(spec.max, Math.max(spec.min, v));
}

function setIf(svc: ServiceClass, ch: WithUUID<new () => CharacteristicClass>, v: number | undefined): void {
  if (v !== undefined) svc.updateCharacteristic(ch, v);
}

/** Ustawia wartość bez walidacji, żeby późniejsze setProps nie ostrzegało o domyślnej wartości spoza zakresu. */
function prime<T extends { value: CharacteristicValue | null }>(ch: T, v: number): T {
  ch.value = v;
  return ch;
}

function firmware(v?: string): string {
  // HomeKit akceptuje najwyżej x.y.z
  const parts = (v ?? '0').split('.').slice(0, 3);
  return parts.join('.');
}
