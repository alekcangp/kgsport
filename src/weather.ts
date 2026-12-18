import { LOCATION } from './config';

/** Таймаут запроса, чтобы интерфейс не ждал «зависшую» сеть. */
const REQUEST_TIMEOUT_MS = 8000;

/** Погода «сейчас»: температура в °C, ветер в м/с и градусах (откуда дует). */
export type CurrentWeather = {
  temperature: number;
  windSpeed: number | null;
  windDirection: number | null;
};

async function fetchJson(url: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Число из ответа API или null, если поля нет. */
function toNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Основной источник — met.no (Норвежский метеорологический институт).
 * Бесплатный, без ключа, с поддержкой CORS; берём первый шаг прогноза «сейчас».
 */
async function fetchFromMetNo(): Promise<CurrentWeather | null> {
  const params = new URLSearchParams({ lat: String(LOCATION.latitude), lon: String(LOCATION.longitude) });
  const data = (await fetchJson(
    `https://api.met.no/weatherapi/locationforecast/2.0/compact?${params.toString()}`,
  )) as {
    properties?: {
      timeseries?: Array<{
        data?: {
          instant?: {
            details?: { air_temperature?: unknown; wind_speed?: unknown; wind_from_direction?: unknown };
          };
        };
      }>;
    };
  };
  const details = data.properties?.timeseries?.[0]?.data?.instant?.details;
  const temperature = toNumber(details?.air_temperature);
  if (temperature === null) return null;
  return {
    temperature,
    windSpeed: toNumber(details?.wind_speed),
    windDirection: toNumber(details?.wind_from_direction),
  };
}

/** Резервный источник — Open-Meteo: бесплатный, без ключа, с поддержкой CORS. */
async function fetchFromOpenMeteo(): Promise<CurrentWeather | null> {
  const params = new URLSearchParams({
    latitude: String(LOCATION.latitude),
    longitude: String(LOCATION.longitude),
    current: 'temperature_2m,wind_speed_10m,wind_direction_10m',
    wind_speed_unit: 'ms',
    timezone: 'auto',
  });
  const data = (await fetchJson(`https://api.open-meteo.com/v1/forecast?${params.toString()}`)) as {
    current?: { temperature_2m?: unknown; wind_speed_10m?: unknown; wind_direction_10m?: unknown };
  };
  const temperature = toNumber(data.current?.temperature_2m);
  if (temperature === null) return null;
  return {
    temperature,
    windSpeed: toNumber(data.current?.wind_speed_10m),
    windDirection: toNumber(data.current?.wind_direction_10m),
  };
}

/**
 * Текущая погода в «Крутой горке» (Омск): температура и ветер.
 * Сначала met.no, при сбое — Open-Meteo. Возвращает null, если данных нет.
 */
export async function fetchCurrentWeather(): Promise<CurrentWeather | null> {
  try {
    const value = await fetchFromMetNo();
    if (value !== null) return value;
  } catch {
    // met.no недоступен — пробуем запасной источник.
  }
  return fetchFromOpenMeteo();
}
