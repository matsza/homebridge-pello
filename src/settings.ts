export const PLUGIN_NAME = 'homebridge-pello';
export const PLATFORM_NAME = 'PelloBoiler';

export interface PelloPlatformConfig {
  name?: string;
  host: string;
  username: string;
  password: string;
  /** Co ile sekund odpytywać sterownik (min. 10). */
  pollInterval?: number;
  /** Próg „mało pelletu” w %. */
  lowFuelThreshold?: number;
  hotWater?: boolean;
  showFuelTile?: boolean;
  /** Dodatkowo % pelletu na kafelku jako czujnik wilgotności (Home podpisze go „Wilgotność”). */
  fuelAsHumidity?: boolean;
  showAlarmSensor?: boolean;
  showTemperatureSensors?: boolean;
  showSummerSwitch?: boolean;
  /** Pokoje BERO (głowice + czujniki pokojowe) jako termostaty. */
  rooms?: boolean;
  /** Co ile sekund odpytywać pokoje (min. 30). */
  roomPollInterval?: number;
  /** Próg słabej baterii głowic i czujników (%). */
  lowBatteryThreshold?: number;
}

/** Numery urządzeń BERO w sterowniku: pokoje 100–119, głowice 21–70; czujnik pokoju n (0–19) ma numer n+1. */
export const ROOM_VID_FIRST = 100;
export const ROOM_VID_LAST = 119;
export const VALVE_VID_FIRST = 21;
export const VALVE_VID_LAST = 70;

/** Zakres temperatur pokojowych w sterowniku (t_lo / t_norm / t_hi). */
export const ROOM_TEMP = { min: 10, max: 40, step: 0.1 } as const;

/** Wybrana temperatura pokoju (temp_pre). */
export const PRESET_NAMES: Record<number, string> = { 0: 'minimalna', 1: 'obniżona', 2: 'komfortowa', 3: 'komfortowa+' };

/**
 * Tryb ręczny z Home: pokój przełączany na „komfortową+” (temp_pre = 3), a zmiana temperatury w Home
 * zmienia tylko komfortową+ (t_hi). Obniżona i komfortowa należą do programatora i nie są zmieniane.
 */
export const MANUAL_PRESET = 3;

export interface RoomInfo {
  /** Numer urządzenia pokoju (100–119). */
  vid: number;
  /** Numer pokoju 0–19. */
  idx: number;
  name: string;
  /** Numer czujnika pokojowego (idx + 1). Pokój może go nie mieć — wtedy temperatura z głowic. */
  sensorVid: number;
  /** Numery głowic przypisanych do pokoju. */
  valves: number[];
}

/** Rejestry, które wtyczka w ogóle może zapisywać — z zakresami ze sterownika (config/hardware.xml). */
export const WRITABLE = {
  kot_tzad: { min: 42, max: 80, step: 1 },
  cwu_tzad: { min: 20, max: 60, step: 1 },
  cwu_state: { values: [0, 1, 2, 3, 4] },
  zima_lato: { values: [0, 1, 2] },
} as const;

export type WritableRegister = keyof typeof WRITABLE;

/** Czujniki temperatury: rejestr → nazwa. Pokazywane tylko te, które sterownik faktycznie mierzy. */
export const TEMPERATURE_SENSORS: Array<{ tid: string; name: string }> = [
  { tid: 'tpow_value', name: 'Temperatura powrotu' },
  { tid: 'tsp_value', name: 'Temperatura spalin' },
  { tid: 'tzew_act', name: 'Temperatura zewnętrzna' },
  { tid: 'twew_value', name: 'Temperatura wewnętrzna' },
  { tid: 't1_value', name: 'Temperatura za zaworem' },
  { tid: 'temp_tank_hi', name: 'Bufor góra' },
  { tid: 'temp_tank_lo', name: 'Bufor dół' },
  { tid: 'mpl_temp', name: 'Temperatura podajnika' },
];

/** Alarmy sterownika: rejestr → opis (z config/hardware.xml). */
export const ALARMS: Record<string, string> = {
  alarm_ipconflict: 'Konflikt adresów IP',
  alarm_tkot: 'Awaria czujnika kotła',
  alarm_tpow: 'Awaria czujnika powrotu',
  alarm_tpod: 'Awaria czujnika podajnika',
  alarm_tcwu: 'Awaria czujnika CWU',
  alarm_twew: 'Awaria czujnika wewnętrznego',
  alarm_tzew: 'Awaria czujnika zewnętrznego',
  alarm_t1: 'Awaria czujnika T1',
  alarm_t2: 'Awaria czujnika T2',
  alarm_tsp: 'Awaria czujnika spalin',
  alarm_tank_hi: 'Awaria górnego czujnika bufora',
  alarm_tank_lo: 'Awaria dolnego czujnika bufora',
  alarm_tank_hitemp: 'Bufor CO – wysoka temperatura',
  alarm_termik: 'Zadziałał termik kotła',
  alarm_tkot_90: 'Temperatura kotła powyżej 90 °C',
  alarm_tpod_hi: 'Wysoka temperatura podajnika',
  alarm_pod_zaplon: 'Zapłon paliwa w podajniku',
  alarm_zew: 'Alarm zewnętrzny',
  alarm_zasobnik: 'Pusty zasobnik',
  alarm_stb: 'Alarm STB',
  alarm_out_pod: 'Awaria toru mocy podajnika',
  alarm_otw_zasob: 'Otwarty zasobnik',
  alarm_tco1_hi: 'Wysoka temperatura za zaworem 4D',
  alarm_rozp: 'Nieudane rozpalanie',
  alarm_open_door: 'Otwarte drzwi kotła',
  mpl_alarm: 'Alarm modułu pelletowego',
  dp_alarm: 'Alarm czujnika różnicy ciśnień',
};

export const BURNER_STATUS: Record<string, string> = {
  '0': 'stop',
  '1': 'rozpalanie',
  '2': 'grzanie',
  '3': 'wygaszanie',
  '4': 'czyszczenie',
};
