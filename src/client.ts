/**
 * Klient lokalnego API sterownika eSterownik Pello 4.0 („pello WebServer”).
 *
 *  - GET /syncvalues.cgi                         → wszystkie rejestry jako „tid:wartość;tid:wartość;…”
 *  - GET /setregister.cgi?device=0&<tid>=<v>     → zapis rejestru, odpowiedź XML
 *  - GET /info.cgi                               → model, wersje, numer seryjny (XML)
 *
 * Uwierzytelnienie: HTTP Basic. Odpowiedź syncvalues.cgi zawiera też hasła (rejestry auth_*),
 * więc parser je odrzuca i nigdy nie trafiają do logów.
 */

export type PelloValues = Record<string, string>;

export interface PelloInfo {
  type?: string;
  hardwareVersion?: string;
  softwareVersion?: string;
  serialNumber?: string;
  deviceName?: string;
}

export interface PelloClientOptions {
  host: string;
  username: string;
  password: string;
  /** Limit czasu jednego żądania w ms. */
  timeout?: number;
}

export class PelloError extends Error {}

export class PelloClient {
  private readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly timeout: number;
  /** Sterownik to mały serwer — żądania idą po kolei, nigdy równolegle. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: PelloClientOptions) {
    const host = opts.host.replace(/^https?:\/\//, '').replace(/\/+$/, '');
    this.baseUrl = `http://${host}`;
    this.authHeader = 'Basic ' + Buffer.from(`${opts.username}:${opts.password}`).toString('base64');
    this.timeout = opts.timeout ?? 10_000;
  }

  /** Odczyt wszystkich rejestrów. */
  async readAll(): Promise<PelloValues> {
    const text = await this.get('/syncvalues.cgi');
    const values = parseSyncValues(text);
    if (!('kot_tzad' in values) && !('tkot_value' in values)) {
      throw new PelloError('Odpowiedź syncvalues.cgi nie zawiera rejestrów kotła — to chyba nie jest sterownik Pello.');
    }
    return values;
  }

  async readInfo(): Promise<PelloInfo> {
    const xml = await this.get('/info.cgi');
    const attr = (name: string) => {
      const m = xml.match(new RegExp(`<hardware[^>]*\\s${name}="([^"]*)"`));
      return m ? decodeURIComponent(m[1]) : undefined;
    };
    return {
      type: attr('type'),
      hardwareVersion: attr('hardwareversion'),
      softwareVersion: attr('softwareversion'),
      serialNumber: attr('sn'),
      deviceName: attr('device_name'),
    };
  }

  /**
   * Odczyt rejestrów dowolnych urządzeń (pokoje, głowice, czujniki BERO) zapytaniami
   * `getregister.cgi?vid@tid&vid@tid…`. Zwraca mapę „vid@tid” → wartość; rejestry bez aktualnych
   * danych (np. czujnik bez baterii — status „outdated_data”) są pomijane.
   */
  // Sterownik Pello zwraca najwyżej 10 rejestrów na zapytanie — resztę pomija bez błędu.
  async readRegisters(keys: Array<[number, string]>, chunk = 10): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (let i = 0; i < keys.length; i += chunk) {
      const part = keys.slice(i, i + chunk);
      for (const [vid, tid] of part) checkKey(vid, tid);
      const query = part.map(([vid, tid]) => `${vid}@${tid}`).join('&');
      const xml = await this.get(`/getregister.cgi?${query}`);
      for (const [k, v] of parseRegisters(xml)) out.set(k, v);
    }
    return out;
  }

  /** Zapis jednego rejestru (domyślnie sterownika, vid 0). Rzuca PelloError, gdy sterownik nie potwierdzi zapisu. */
  async writeRegister(tid: string, value: string | number, vid = 0): Promise<void> {
    checkKey(vid, tid);
    const v = encodeURIComponent(String(value));
    const xml = await this.get(`/setregister.cgi?device=${vid}&${tid}=${v}`);
    const status = parseSetRegisterStatus(xml, tid);
    if (status !== 'ok') {
      throw new PelloError(`Sterownik odrzucił zapis ${vid ? vid + '@' : ''}${tid}=${value} (status: ${status ?? 'brak'}).`);
    }
  }

  private get(path: string): Promise<string> {
    const run = () => this.doGet(path);
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  private async doGet(path: string): Promise<string> {
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, {
        headers: { Authorization: this.authHeader, 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(this.timeout),
      });
    } catch (e) {
      const cause = (e as { cause?: { code?: string } })?.cause?.code;
      const reason =
        e instanceof Error && e.name === 'TimeoutError'
          ? 'przekroczono czas odpowiedzi'
          : cause ?? (e instanceof Error ? e.message : String(e));
      throw new PelloError(`Brak połączenia ze sterownikiem ${this.baseUrl}: ${reason}`);
    }
    if (res.status === 401) {
      throw new PelloError('Sterownik odrzucił login lub hasło (HTTP 401).');
    }
    if (!res.ok) {
      throw new PelloError(`Sterownik zwrócił HTTP ${res.status} dla ${path.split('?')[0]}.`);
    }
    return res.text();
  }
}

/** Parsuje „0;1796673037;s:1;tid:wartość;…” (pierwsza linia) do słownika; pomija rejestry auth_*. */
export function parseSyncValues(text: string): PelloValues {
  const out: PelloValues = {};
  const firstLine = text.split(/\r\n|\r|\n/)[0] ?? '';
  for (const part of firstLine.split(';')) {
    const i = part.indexOf(':');
    if (i <= 0) continue;
    const key = part.slice(0, i).trim();
    if (!/^[a-z0-9_]+$/i.test(key) || key.startsWith('auth')) continue;
    const raw = part.slice(i + 1);
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      value = raw;
    }
    out[key] = value;
  }
  return out;
}

function checkKey(vid: number, tid: string): void {
  if (!Number.isInteger(vid) || vid < 0 || vid > 255 || !/^[a-z0-9_]+$/i.test(tid)) {
    throw new PelloError(`Nieprawidłowa nazwa rejestru: ${tid}`);
  }
}

/** Parsuje odpowiedź getregister.cgi do mapy „vid@tid” → wartość (bez rejestrów ze statusem błędu). */
export function parseRegisters(xml: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of xml.matchAll(/<reg\b([^>]*)\/?>/g)) {
    const attrs = m[1];
    const vid = attrs.match(/\bvid="(\d+)"/)?.[1];
    const tid = attrs.match(/\btid="([^"]+)"/)?.[1];
    const v = attrs.match(/\bv="([^"]*)"/)?.[1];
    if (vid === undefined || !tid || v === undefined || /\bstatus="/.test(attrs)) continue;
    let value: string;
    try {
      value = decodeURIComponent(v.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    } catch {
      value = v;
    }
    out.set(`${vid}@${tid}`, value);
  }
  return out;
}

/** Wyciąga status zapisu z odpowiedzi setregister.cgi. */
export function parseSetRegisterStatus(xml: string, tid: string): string | undefined {
  const reg = xml.match(new RegExp(`<reg\\b[^>]*\\btid="${tid}"[^>]*>`)) ?? xml.match(/<reg\b[^>]*>/);
  const status = reg?.[0].match(/\bstatus="([^"]*)"/)?.[1];
  if (status) return status;
  return xml.match(/<cmd\b[^>]*\bstatus="([^"]*)"/)?.[1];
}

/** Liczba z rejestru albo undefined, gdy pusty / brak czujnika. */
export function num(values: PelloValues | undefined, tid: string): number | undefined {
  const raw = values?.[tid];
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}
