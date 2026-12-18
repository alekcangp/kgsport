import './polyfills';
import 'maplibre-gl/dist/maplibre-gl.css';
import './styles.css';
import type { Map as MapLibreMap, Marker } from 'maplibre-gl';
import QRCode from 'qrcode';
import type { Track } from './types';
import { lineString, nearestPointOnLine } from '@turf/turf';
import { cumulativeDistancesKm, escapeHtml, haversineKm, isViewableTrackFile, lineCoordinates, minMax, positionAtDistance, resolveElevations, slopeAngleAtDistance, trackFileUrl, valueAtDistance } from './track-utils';
import { IMAGERY_TILES_TEMPLATE, imageryTileUrls, TERRAIN_TILES_TEMPLATE, terrainTileUrls, tileBudgetFromEstimate, warmTileCache, type NetworkInformationLike } from './tile-cache';
import { ANDROID_RELEASES_API, ANDROID_URL, SITE_URL } from './config';
import { fetchCurrentWeather, type CurrentWeather } from './weather';
import { installTvMouse } from './tv-mouse';
import { registerSW } from 'virtual:pwa-register';

/** Ошибка загрузки самого модуля карты: её нельзя показывать как ошибку трека. */
class MapModuleLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MapModuleLoadError';
  }
}

/** Отметка о перезагрузке ради свежего хэша чанков (одна на сессию). */
const MAP_RELOAD_STORAGE_KEY = 'kgsport:map-reload';

/**
 * Один раз за сессию перезагружает страницу. После деплоя уже загруженная
 * страница может ссылаться на удалённый хэш чанка maplibre — новая разметка
 * укажет на существующий файл. Повторной перезагрузки не будет.
 */
function reloadForFreshAssets(): boolean {
  // Офлайн перезагрузка ничего не починит — сразу показываем плашку.
  if (navigator.onLine === false) return false;
  try {
    if (sessionStorage.getItem(MAP_RELOAD_STORAGE_KEY)) return false;
    sessionStorage.setItem(MAP_RELOAD_STORAGE_KEY, '1');
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}

let maplibrePromise: Promise<typeof import('maplibre-gl')> | null = null;
function loadMaplibre() {
  maplibrePromise ??= import('maplibre-gl')
    .then((module) => {
      // Worker в обоих вариантах (maplibre 6 и 5) — собранный под Chromium 66
      // IIFE-файл из public/: встроенный воркер maplibre использует современный
      // синтаксис и на Android 9 падает.
      const setWorkerUrl = (module as unknown as { setWorkerUrl?: (url: string) => void }).setWorkerUrl;
      setWorkerUrl?.('./maplibre-gl-worker.mjs');
      // Модуль загрузился — снимаем защиту, чтобы следующий деплой снова мог
      // починиться перезагрузкой.
      try { sessionStorage.removeItem(MAP_RELOAD_STORAGE_KEY); } catch { /* приватный режим */ }
      return module;
    })
    .catch((error: unknown) => {
      // Отказ не кэшируем: следующий вызов должен попробовать снова.
      maplibrePromise = null;
      const message = error instanceof Error ? error.message || error.name : String(error);
      throw new MapModuleLoadError(message);
    });
  return maplibrePromise;
}

const app = document.getElementById('app')!;

let flyMarker: Marker | null = null;
let currentMap: MapLibreMap | null = null;
let elevations: number[] = [];
let currentIdx = 0;
let dists: number[] = [];
let viewerRequestId = 0;
/** Трасса, открытая на карте: защита от повторной активации той же карточки. */
let openTrackId: string | null = null;
let closeActiveDownloadPopup: (() => void) | null = null;
const INSTALL_HINT_DISMISSED_KEY = 'kgsport:install-hint-dismissed';
const APK_UPDATE_DISMISSED_KEY = 'kgsport:apk-update-dismissed';
let homeVideo: HTMLVideoElement | null = null;
let profileDistanceKm = 0;
let profileBase: HTMLCanvasElement | null = null;
const logoMotionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
let sunClockTimer: ReturnType<typeof setInterval> | null = null;
let weatherTimer: ReturnType<typeof setInterval> | null = null;
let lastWeather: CurrentWeather | null = null;

// Dev-предпросмотр времени суток: ?hour=6.5 (фиксированный час) или ?cycle (полный цикл за ~24с).
const sunPreviewParams = new URLSearchParams(window.location.search);
const sunPreviewHourRaw = sunPreviewParams.get('hour');
const sunPreviewHour = sunPreviewHourRaw !== null ? Number(sunPreviewHourRaw) : null;
const sunPreviewCycle = sunPreviewParams.has('cycle');
const sunPreviewActive = sunPreviewCycle || (sunPreviewHour !== null && Number.isFinite(sunPreviewHour));
const sunPreviewCycleStart = Date.now();

// Ручной полный цикл по клику на логотипе.
let manualCycleStart: number | null = null;
let manualCycleStartHour = 0;
let sunCycleFrame: number | null = null;
let sunBadgePersist = false;
const SUN_CYCLE_DURATION_MS = 14000;


let isFlying = false;
const CRUISE_SPEED_KMH = 160;
const GLIDE_MS = 250;
const TRACK_CLICK_TOLERANCE_PX = 24;
const TRACK_HIT_LAYER_IDS = ['track-ascent-line', 'track-descent-line', 'track-flat-line'] as const;
let cruiseDists: number[] = [];
let cruiseDistanceKm = 0;
let lastFrameTime: number | null = null;
let flyRafId: number | null = null;
/** Включается в initViewer, когда данные трека и карта готовы. */
let cruiseToggle: (() => void) | null = null;
/** Геолокация: включается в initViewer, останавливается при уходе с экрана. */
let locateToggle: (() => void) | null = null;
let stopGeolocation: (() => void) | null = null;
/** Отписка от оконных слушателей жестов круиза при удалении карты. */
/** Снятие жестовых слушателей карты (без AbortController — его нет в старых WebView). */
let cruiseGestureCleanup: (() => void) | null = null;

// Палитра Okabe–Ito: цветослепобезопасные цвета для трассы и маркеров.
const OKABE_ITO = {
  orange: '#E69F00',
  skyBlue: '#56B4E9',
  green: '#009E73',
  yellow: '#F0E442',
  reddishPurple: '#CC79A7',
  vermillion: '#D55E00',
} as const;

// CSS-правила маркеров берут цвета из тех же токенов — палитра задана только здесь.
for (const [role, value] of Object.entries(OKABE_ITO)) {
  const token = role.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  document.documentElement.style.setProperty(`--oi-${token}`, value);
}

const SLOPE_ANGLE_DEG = 3; // порог угла наклона: больше 3° — подъём/спуск, меньше — ровно
const SAMPLE_STEP_M = 5;

const UI_ICONS = {
  snowflake: '<path d="M12 2v20M3.34 7l17.32 10M3.34 17 20.66 7M8 4l4 3 4-3M8 20l4-3 4 3M3 10l4-1 1-4M20 10l-4-1-1-4M3 14l4 1 1 4M20 14l-4 1-1 4"/>',
  northeast: '<path d="M7 17 17 7M8 7h9v9"/>',
  mountain: '<path d="m2 20 7-12 4.5 8 2.5-4.5L22 20z"/>',
  left: '<path d="M19 12H5m7 7-7-7 7-7"/>',
  down: '<path d="M12 4v16m-7-7 7 7 7-7"/>',
  play: '<path d="m8 5 12 7-12 7z" fill="currentColor" stroke="none"/>',
  close: '<path d="m18 6-12 12M6 6l12 12"/>',
  locate: '<circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><path d="M12 1.5v3M12 19.5v3M1.5 12h3M19.5 12h3"/>',
  rotateLeft: '<path d="M1 4v6h6"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>',
  rotateRight: '<path d="M23 4v6h-6"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
  tiltUp: '<path d="M4 20h16"/><path d="M12 17V6"/><path d="m8 10 4-4 4 4"/>',
  tiltDown: '<path d="M4 4h16"/><path d="M12 7v11"/><path d="m8 14 4 4 4-4"/>',
  compass: '<circle cx="12" cy="12" r="9"/><path d="m15.4 8.6-2.3 5.8-5.1 1 2.3-5.8z" fill="currentColor" stroke="none"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M19.07 4.93l-1.41 1.41M6.34 17.66l-1.41 1.41"/>',
  sprout: '<path d="M12 21v-8"/><path d="M12 13c-3.3 0-6-2.7-6-6 3.3 0 6 2.7 6 6z"/><path d="M12 13c3.3 0 6-2.7 6-6-3.3 0-6 2.7-6 6z"/>',
  install: '<rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M12 7v7m-3-3 3 3 3-3"/><path d="M10 17h4"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  leaf: '<path d="M5 19c0-8.3 5.7-14 14-14 0 8.3-5.7 14-14 14z"/><path d="M5 19c3.3-4.7 7.3-8 11-9"/>',
  share: '<path d="M12 15V4m-4 4 4-4 4 4"/><path d="M5 13v6a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-6"/>',
  gift: '<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M5 12v8a1 1 0 0 0 1 1h4v-9M15 12v9h4a1 1 0 0 0 1-1v-8M12 8v13"/><path d="M12 8C12 5.5 10.5 4 9 4a2 2 0 0 0 0 4M12 8c0-2.5 1.5-4 3-4a2 2 0 0 1 0 4"/>',
} as const;

function uiIcon(name: keyof typeof UI_ICONS): string {
  return `<svg class="ui-icon ui-icon-${name}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${UI_ICONS[name]}</svg>`;
}

/**
 * Рисует QR-код. Версия зафиксирована (сетка 41×41 модуль): оба кода на главном
 * экране имеют одинаковую плотность и рисуются симметрично в своих плашках.
 * Отступ 3 модуля: белая тихая зона не даёт скруглению углов плитки
 * задевать угловые метки кода.
 */
type QrCanvasOptions = NonNullable<Parameters<typeof QRCode.toCanvas>[2]>;

function renderQr(canvas: HTMLCanvasElement | null, url: string) {
  if (!canvas) return;
  drawQr(canvas, url, {
    width: canvas.width,
    margin: 3,
    version: 6,
    color: { dark: '#10251f', light: '#ffffff' },
  });
}

/**
 * Рисует QR-код с заданными опциями, а если ссылка не влезла в выбранную
 * версию кода — повторяет без фиксации версии. Иначе QRCode отдаёт ошибку
 * и плитка остаётся пустой (например, после удлинения ссылки на APK).
 */
function drawQr(canvas: HTMLCanvasElement, url: string, options: QrCanvasOptions) {
  QRCode.toCanvas(canvas, url, options, (err) => {
    if (!err) return;
    const fallback = { ...options };
    delete fallback.version;
    QRCode.toCanvas(canvas, url, fallback, (retryError) => {
      if (retryError) console.error('QR code error:', retryError);
    });
  });
}

function isHomeScreenVisible(): boolean {
  const homeScreen = document.getElementById('home-screen');
  return !!homeScreen && !homeScreen.hidden;
}

/** Цвет главного экрана: он же используется для системных панелей в APK. */
const HOME_THEME_COLOR = '#102536';

/** Экран трасс и карта: первый стоп градиента .routes-screen и фон .map-view. */
const ROUTES_THEME_COLOR = '#10251f';

/**
 * Мост в APK: в браузере полосы сверху и снизу красит meta theme-color, а WebView
 * её игнорирует, поэтому нативный слой получает цвет текущего экрана явно.
 */
type SystemBarsBridge = { setColor?: (color: string) => void };

function pushSystemBarColor(color: string) {
  const bridge = (window as Window & { KgsTheme?: SystemBarsBridge }).KgsTheme;
  bridge?.setColor?.(color);
}

function setThemeColor(color: string) {
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute('content', color);
  document.documentElement.style.backgroundColor = color;
  document.body.style.backgroundColor = color;
  pushSystemBarColor(color);
}

function resetScrollPosition() {
  const scrollingElement = document.scrollingElement;
  if (scrollingElement) scrollingElement.scrollTo({ top: 0, behavior: 'instant' });
  document.documentElement.scrollTo({ top: 0, behavior: 'instant' });
  document.body.scrollTo({ top: 0, behavior: 'instant' });
  document.getElementById('home-screen')?.scrollTo({ top: 0, behavior: 'instant' });
  document.getElementById('routes-screen')?.scrollTo({ top: 0, behavior: 'instant' });
}

/** Загружает видео только когда главный экран видим и анимация не отключена. */
function syncLogoMotion() {
  const video = homeVideo;
  if (!video) return;

  const shouldPlay = !logoMotionPreference.matches && isHomeScreenVisible();
  if (!shouldPlay) {
    video.pause();
    if (video.hasAttribute('src')) {
      video.removeAttribute('src');
      video.load();
    }
    return;
  }

  if (!video.hasAttribute('src')) {
    video.src = './og-video.mp4';
    video.load();
    void video.play().catch(() => {});
  }
}

logoMotionPreference.addEventListener('change', syncLogoMotion);

/** Реальный час суток по системным часам (0..24). */
function realHourOfDay(): number {
  const now = new Date();
  return now.getHours() + now.getMinutes() / 60;
}

/**
 * Текущий час суток (0..24). В режиме предпросмотра (?hour / ?cycle) берётся не из системных часов.
 */
function currentHourOfDay(): number {
  if (manualCycleStart !== null) {
    const progress = (Date.now() - manualCycleStart) / SUN_CYCLE_DURATION_MS;
    return (manualCycleStartHour + progress * 24) % 24;
  }
  if (sunPreviewCycle) {
    const elapsedSec = (Date.now() - sunPreviewCycleStart) / 1000;
    return (elapsedSec % 24);
  }
  if (sunPreviewActive && sunPreviewHour !== null) {
    return ((sunPreviewHour % 24) + 24) % 24;
  }
  return realHourOfDay();
}

/**
 * Сезон по текущему месяцу (зима: дек–фев, весна: мар–май, лето: июн–авг, осень: сен–ноя).
 * С 1 по 7 января показываем новогоднее поздравление.
 */
function currentSeason(now = new Date()): { label: string; icon: keyof typeof UI_ICONS } {
  const month = now.getMonth(); // 0 — январь
  const day = now.getDate();
  if (month === 0 && day <= 7) return { label: 'С НОВЫМ ГОДОМ', icon: 'gift' };
  if (month === 11 || month <= 1) return { label: 'ЗИМНИЙ СЕЗОН', icon: 'snowflake' };
  if (month <= 4) return { label: 'ВЕСЕННИЙ СЕЗОН', icon: 'sprout' };
  if (month <= 7) return { label: 'ЛЕТНИЙ СЕЗОН', icon: 'sun' };
  return { label: 'ОСЕННИЙ СЕЗОН', icon: 'leaf' };
}

/** Обновляет иконку и подпись сезона в шапке по текущей дате. */
function updateSeason() {
  const season = currentSeason();
  const icon = document.querySelector<HTMLElement>('.season-icon');
  const label = document.querySelector<HTMLElement>('.season-label');
  if (icon) icon.innerHTML = uiIcon(season.icon);
  if (label) label.textContent = season.label;
}

/**
 * Плавно ведёт солнце по дуге и меняет его тон по текущему времени суток.
 * Позиция и цвет намеренно приглушены, чтобы не отвлекать от контента.
 */
function updateSunByTime() {
  const sun = document.querySelector<HTMLElement>('.hero-sun');
  const home = document.querySelector<HTMLElement>('.home-screen');
  if (!sun && !home) return;

  const hours = currentHourOfDay();

  // Условный «день»: от рассвета ~05:30 до заката ~20:00.
  const dawn = 5.5;
  const dusk = 20;
  const dayProgress = (hours - dawn) / (dusk - dawn);
  const fromHorizon = Math.min(1, Math.max(0, dayProgress));
  const isNight = dayProgress < 0 || dayProgress > 1;

  const arc = Math.sin(Math.PI * fromHorizon); // 0 у горизонта, 1 в зените

  if (sun) {
    const left = 16 + fromHorizon * 62;          // восток → запад: 16%..78%
    const bottom = 8 + arc * 24;                  // дуга подъёма: 8%..32%
    const opacity = isNight ? 0.04 : 0.12 + arc * 0.45; // максимум ~0.57
    const hue = 18 + arc * 16;                    // у горизонта краснее, в зените золотистее

    sun.style.setProperty('--sun-left', `${left.toFixed(2)}%`);
    sun.style.setProperty('--sun-bottom', `${bottom.toFixed(2)}%`);
    sun.style.setProperty('--sun-opacity', opacity.toFixed(3));
    sun.style.setProperty('--sun-hue', `${hue.toFixed(1)}deg`);
  }

  if (home) {
    // Горы: у горизонта тёплый оранжевый, в зените холодный синий, ночью тёмно-синий.
    const warmth = isNight ? 0 : 1 - arc;
    const hue = 206 - warmth * 176;
    // Базы заметно темнее фона, вершины светлее и плотнее — иначе силуэты
    // сливаются с градиентом неба на ТВ-матрицах с низким контрастом.
    const farBase = `hsl(${hue.toFixed(1)} 30% ${(isNight ? 8 : 10 + arc * 5).toFixed(1)}%)`;
    const nearBase = `hsl(${hue.toFixed(1)} 34% ${(isNight ? 6 : 7 + arc * 4).toFixed(1)}%)`;
    const farTop = `hsl(${hue.toFixed(1)} 45% 72% / ${isNight ? 0.32 : 0.7})`;
    const nearTop = `hsl(${hue.toFixed(1)} 42% 86% / ${isNight ? 0.4 : 0.85})`;

    home.style.setProperty('--mount-far-base', farBase);
    home.style.setProperty('--mount-far-top', farTop);
    home.style.setProperty('--mount-near-base', nearBase);
    home.style.setProperty('--mount-near-top', nearTop);
  }

  const clock = document.querySelector<HTMLElement>('.header-clock-time');
  if (clock) {
    const hh = Math.floor(hours) % 24;
    const mm = Math.floor((hours - Math.floor(hours)) * 60);
    clock.textContent = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  }

  updateSeason();
}

/** Показывает часы в шапке. */
function showSunClock() {
  const clock = document.querySelector<HTMLElement>('.header-clock');
  if (clock) clock.hidden = false;
}

/** Прячет часы в шапке (в режиме предпросмотра всегда оставляем видимыми). */
function hideSunClock() {
  if (sunPreviewActive) return;
  const clock = document.querySelector<HTMLElement>('.header-clock');
  if (clock) clock.hidden = true;
}

/** Запускает полный суточный цикл (от текущего часа и обратно) за ~14с. */
function runSunCycle() {
  if (sunCycleFrame !== null) cancelAnimationFrame(sunCycleFrame);
  manualCycleStart = Date.now();
  manualCycleStartHour = realHourOfDay();
  // Клик переключает: после первого цикла часы остаются, после повторного — скрываются.
  sunBadgePersist = !sunBadgePersist;
  document.documentElement.classList.add('sun-cycle');
  showSunClock();

  const step = () => {
    updateSunByTime();
    if (manualCycleStart !== null && Date.now() - manualCycleStart < SUN_CYCLE_DURATION_MS) {
      sunCycleFrame = requestAnimationFrame(step);
      return;
    }
    sunCycleFrame = null;
    manualCycleStart = null;
    document.documentElement.classList.remove('sun-cycle');
    if (!sunBadgePersist) hideSunClock();
    updateSunByTime();
  };
  step();
}

function startSunClock() {
  if (sunPreviewActive) {
    document.documentElement.classList.add('sun-preview');
    showSunClock();
  }
  updateSunByTime();
  sunClockTimer ??= setInterval(updateSunByTime, sunPreviewCycle ? 250 : 60000);
}

/** Форматирует температуру: «−12°». */
function formatTemperature(value: number): string {
  const rounded = Math.round(value);
  return `${rounded < 0 ? '\u2212' : ''}${Math.abs(rounded)}°`;
}

/** Стороны света по кругу: 0° — север, 90° — восток. */
const WIND_DIRECTIONS = ['С', 'СВ', 'В', 'ЮВ', 'Ю', 'ЮЗ', 'З', 'СЗ'];

/** Направление ветра словами: 45° — «СВ». */
function formatWindDirection(degrees: number): string {
  const index = Math.round(((degrees % 360) + 360) % 360 / 45) % WIND_DIRECTIONS.length;
  return WIND_DIRECTIONS[index];
}

/** Текст погоды в шапке: «−12° · СВ 4 м/с». */
function formatWeather(weather: CurrentWeather): string {
  const parts = [formatTemperature(weather.temperature)];
  if (weather.windSpeed !== null) {
    const speed = `${Math.round(weather.windSpeed)} м/с`;
    parts.push(weather.windDirection === null
      ? speed
      : `${formatWindDirection(weather.windDirection)} ${speed}`);
  }
  return parts.join(' · ');
}

/** Показывает погоду в шапке или прячет, если данных нет. */
function showWeather(weather: CurrentWeather | null) {
  const el = document.querySelector<HTMLElement>('.header-temp');
  if (!el) return;
  if (weather === null) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.textContent = formatWeather(weather);
  el.hidden = false;
}

/** Тянет текущую погоду. Без сети/при ошибке — не показываем (как и просили). */
async function refreshWeather() {
  try {
    const value = await fetchCurrentWeather();
    lastWeather = value;
    showWeather(value);
  } catch {
    lastWeather = null;
    showWeather(null);
  }
}

function startWeatherClock() {
  showWeather(lastWeather);
  void refreshWeather();
  // init() может выполниться повторно (кнопка «Повторить»), поэтому прошлый
  // таймер гасим — иначе опросы погоды копятся с каждым повтором.
  if (weatherTimer !== null) clearInterval(weatherTimer);
  weatherTimer = setInterval(() => { void refreshWeather(); }, 15 * 60 * 1000);
}

let profileResizeFrame: number | null = null;
window.addEventListener('resize', () => {
  if (profileResizeFrame !== null) return;
  profileResizeFrame = requestAnimationFrame(() => {
    profileResizeFrame = null;
    profileBase = null;
    if (elevations.length && dists.length) redrawProfile();
  });
});

async function loadTracks(): Promise<Track[]> {
  const res = await fetch('./tracks.json');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data: unknown = await res.json();
  if (!Array.isArray(data)) throw new Error('Некорректный формат tracks.json');
  return data as Track[];
}

const TILE_WARMUP_STORAGE_KEY = 'kgsport:tiles-warmup';
const TILE_WARMUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
// Один запуск — одна порция: приложение на ТВ висит сутками, а трафик на базе
// ограничен, поэтому весь объём (z16 по всем трассам) качается за несколько стартов.
const TILE_WARMUP_CHUNK = 800;
const IMAGERY_CACHE_NAME = 'esri-imagery-tiles';
let tileWarmupStarted = false;

interface TileWarmupState {
  /** Индекс в списке тайлов, с которого продолжать цикл. */
  offset: number;
  /** Когда цикл полностью пройден; 0 — цикл не завершён. */
  doneAt: number;
}

function readTileWarmupState(): TileWarmupState {
  try {
    const raw = localStorage.getItem(TILE_WARMUP_STORAGE_KEY);
    if (!raw) return { offset: 0, doneAt: 0 };
    const parsed: unknown = JSON.parse(raw);
    // Старый формат — просто отметка времени последнего прогрева.
    if (typeof parsed === 'number') {
      return { offset: 0, doneAt: Number.isFinite(parsed) ? Math.max(0, parsed) : 0 };
    }
    const state = parsed as Partial<TileWarmupState> | null;
    return {
      offset: Math.max(0, Math.floor(Number(state?.offset) || 0)),
      doneAt: Math.max(0, Number(state?.doneAt) || 0),
    };
  } catch {
    return { offset: 0, doneAt: 0 };
  }
}

function writeTileWarmupState(state: TileWarmupState) {
  try {
    localStorage.setItem(TILE_WARMUP_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // localStorage может быть недоступен — прогрев просто повторится позже.
  }
}

/**
 * Кэш тайлов на месте. Нативная часть стирает Service Worker и кэши при смене
 * versionCode APK, поэтому пустой кэш означает новый цикл прогрева.
 */
async function tileCachesPresent(): Promise<boolean> {
  try {
    if (!('caches' in window)) return false;
    return (await caches.keys()).includes(IMAGERY_CACHE_NAME);
  } catch {
    return false;
  }
}

/** Сколько тайлов можно скачать с учётом свободной квоты хранилища. */
async function tileWarmupBudget(): Promise<number> {
  try {
    return tileBudgetFromEstimate(await navigator.storage?.estimate?.());
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function whenServiceWorkerControls(): Promise<void> {
  if (!('serviceWorker' in navigator)) return Promise.resolve();
  if (navigator.serviceWorker.controller) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(done, 10000);
    navigator.serviceWorker.addEventListener('controllerchange', done, { once: true });
  });
}

function shouldWarmTiles(state: TileWarmupState): boolean {
  const connection = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (connection?.saveData) return false;
  // Цикл не завершён — продолжаем с того места, где остановились.
  if (state.offset > 0) return true;
  return !(state.doneAt > 0 && Date.now() - state.doneAt < TILE_WARMUP_INTERVAL_MS);
}

function runWhenIdle(task: () => void) {
  const idle = (window as Window & {
    requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
  }).requestIdleCallback;
  if (idle) idle(task, { timeout: 5000 });
  else window.setTimeout(task, 3000);
}

/**
 * Прогревает тайлы подложки вокруг всех трасс для офлайн-карт: по порции за
 * запуск, пока не пройдёт весь список, затем повторяет проход раз в сутки.
 */
function scheduleTileWarmup(tracks: Track[]) {
  if (import.meta.env.DEV || tileWarmupStarted) return;

  const bboxes = tracks
    .filter(t => isViewableTrackFile(t.file) && Array.isArray(t.bbox) && t.bbox.length === 4)
    .map(t => t.bbox);
  if (!bboxes.length) return;

  const urls = bboxes.flatMap(bbox => [...imageryTileUrls(bbox), ...terrainTileUrls(bbox)]);
  if (!urls.length) return;

  void (async () => {
    // После обновления APK кэш тайлов стёрт, а отметка в localStorage осталась:
    // начинаем цикл заново, иначе офлайн-подложки не будет ещё сутки.
    let state = readTileWarmupState();
    if (!(await tileCachesPresent())) state = { offset: 0, doneAt: 0 };
    if (!shouldWarmTiles(state)) return;

    tileWarmupStarted = true;
    await whenServiceWorkerControls();
    // Без контроллера кэш не наполнится: снимаем отметку, чтобы прогрев
    // повторился при следующем запуске или повторе init().
    if (!navigator.serviceWorker?.controller) { tileWarmupStarted = false; return; }

    const budget = await tileWarmupBudget();
    const start = state.offset % urls.length;
    const limit = Math.min(TILE_WARMUP_CHUNK, urls.length - start, budget);
    if (limit <= 0) return;

    // Иначе WebView вправе вытеснить кэш тайлов, и офлайн-карта пропадёт.
    void navigator.storage?.persist?.();

    runWhenIdle(() => {
      void warmTileCache(urls.slice(start, start + limit), 5, limit).then((warmed) => {
        // Ничего не скачалось (офлайн) — порцию не сдвигаем, повторим в следующий раз.
        if (!warmed) return;
        // Сдвигаем ровно на скачанное: если часть тайлов не пришла, они не выпадут
        // из цикла. Последняя порция завершает проход, даже если что-то не скачалось.
        const reachedEnd = start + limit >= urls.length;
        const next = reachedEnd || warmed >= limit ? start + limit : start + warmed;
        writeTileWarmupState(next >= urls.length
          ? { offset: 0, doneAt: Date.now() }
          : { offset: next, doneAt: 0 });
      });
    });
  })();
}

function destroyMap() {
  hideMapFallback();
  if (flyRafId !== null) cancelAnimationFrame(flyRafId);
  flyRafId = null;
  isFlying = false;
  cruiseToggle = null;
  locateToggle = null;
  stopGeolocation?.();
  stopGeolocation = null;
  if (flyMarker) {
    flyMarker.remove();
    flyMarker = null;
  }
  const map = currentMap;
  currentMap = null;
  if (cruiseGestureCleanup) { cruiseGestureCleanup(); cruiseGestureCleanup = null; }
  if (map) {
    try {
      map.remove();
    } catch {
      // Карта уже могла быть удалена.
    }
  }
}

function showLoadError(error: unknown) {
  document.body.classList.remove('map-open');
  resetScrollPosition();
  console.error('Track loading error:', error);
  closeActiveDownloadPopup?.();
  homeVideo = null;
  destroyMap();
  app.innerHTML = `
    <div class="app-error" role="alert">
      <div class="app-error-panel">
        <span class="app-error-eyebrow">КРУТАЯ ГОРКА · ОМСК</span>
        <h1>Не удалось загрузить трассы</h1>
        <p>Проверьте подключение к интернету и попробуйте ещё раз.</p>
        <button id="retry-load" class="primary-cta" type="button">Повторить</button>
      </div>
    </div>`;
  const retryButton = document.getElementById('retry-load') as HTMLButtonElement;
  retryButton.addEventListener('click', () => {
    retryButton.disabled = true;
    void init();
  });
}

/**
 * Системная кнопка «Назад» в APK: закрывает верхний слой (окно загрузки, карту,
 * список трасс), а не уводит из приложения. Вызывается из MainActivity, поэтому
 * сама по себе ничего не слушает в браузере.
 */
function handleSystemBack(): 'handled' | 'exit' {
  const popupClose = document.getElementById('download-popup-close');
  if (popupClose) {
    popupClose.click();
    return 'handled';
  }
  const mapBack = document.getElementById('back');
  if (mapBack) {
    mapBack.click();
    return 'handled';
  }
  const routesScreen = document.getElementById('routes-screen');
  if (routesScreen && !routesScreen.hidden) {
    document.getElementById('show-home')?.click();
    return 'handled';
  }
  return 'exit';
}

(window as Window & { KgsBack?: () => string }).KgsBack = handleSystemBack;

/** Подавление pushState, пока экран меняется по событию popstate. */
let suppressHistoryPush = false;

/** Отмечает экран в истории браузера: в APK навигацией управляет KgsBack. */
function pushHistoryState(view: 'routes' | 'map') {
  if (IS_TV_APK || suppressHistoryPush) return;
  try {
    history.pushState({ kgsView: view }, '');
  } catch {
    // pushState может быть недоступен — навигация просто останется без истории.
  }
}

/** Кнопка «К трассам»: в браузере шагаем назад по истории, а не плодим записи. */
function goBackFromMap() {
  if (!IS_TV_APK && history.state?.kgsView === 'map') {
    history.back();
    return;
  }
  void returnToGallery();
}

/** Кнопка «На главную»: в браузере тоже шагаем назад по истории. */
function goHomeFromRoutes() {
  if (!IS_TV_APK && history.state?.kgsView === 'routes') {
    history.back();
    return;
  }
  showScreen('home');
}

function showScreen(screen: 'home' | 'routes') {
  const homeScreen = document.getElementById('home-screen');
  const routesScreen = document.getElementById('routes-screen');
  if (!homeScreen || !routesScreen) return;

  homeScreen.hidden = screen !== 'home';
  routesScreen.hidden = screen !== 'routes';
  // Верх экрана трасс — это собственный фон страницы (#10251f), а не --forest-deep.
  setThemeColor(screen === 'home' ? HOME_THEME_COLOR : ROUTES_THEME_COLOR);
  resetScrollPosition();
  syncLogoMotion();
  // В браузере отмечаем список трасс в истории, чтобы «назад» вела на главную.
  if (screen === 'routes') pushHistoryState('routes');

  if (screen === 'routes') {
    document.querySelectorAll<HTMLCanvasElement>('.canvas-thumb:not([data-drawn]):not([data-drawing])').forEach((canvas) => {
      const track = currentTracks.find(item => item.id === canvas.dataset.id);
      if (!track) return;
      canvas.dataset.drawing = 'true';
      void drawThumbnail(track)
        .then(() => { canvas.dataset.drawn = 'true'; })
        .catch(error => console.error(`Track thumbnail error (${track.file}):`, error))
        .finally(() => { delete canvas.dataset.drawing; });
    });
  }
  maybeApplyServiceWorkerUpdate();
}

let currentTracks: Track[] = [];

/** Уточнённая сложность отдельных трасс: она не всегда совпадает с цифрой категории. */
const DIFFICULTY_WORD_OVERRIDES: Record<string, string> = {
  '1A': 'СРЕДНЯЯ',
  '1B': 'ЛЁГКАЯ',
  '3A': 'СЛОЖНАЯ',
  '3B': 'СРЕДНЯЯ',
  '5A': 'ЭКСПЕРТНАЯ',
  '5B': 'СРЕДНЯЯ',
};

/** Короткие описания трасс для карточек: в GPX их нет, поэтому держим здесь. */
const TRACK_DESCRIPTIONS: Record<string, string> = {
  '1A': 'Спринт с горкой',
  '1B': 'Самый простой круг',
  '3A': 'Тренировочный круг с подъёмами и спусками',
  '3B': 'Средний круг без резких перепадов',
  '5A': 'Длинный круг на выносливость, максимальный набор',
  '5B': 'Средний круг с виражами',
};

/** Сложность словами: для трасс из списка выше — явное значение, иначе по цифре категории. */
function difficultyWord(id: string) {
  const override = DIFFICULTY_WORD_OVERRIDES[id];
  if (override) return override;
  const level = Number.parseInt(id, 10);
  if (level <= 2) return 'ЛЁГКАЯ';
  if (level <= 4) return 'СРЕДНЯЯ';
  return 'ЭКСПЕРТНАЯ';
}

/** Цветовая маркировка сложности: зелёный — лёгкая, синий — средняя, янтарный — сложная, красный — экспертная. */
function difficultyLevel(id: string) {
  const word = difficultyWord(id);
  if (word === 'ЛЁГКАЯ') return 'easy';
  if (word === 'СРЕДНЯЯ') return 'medium';
  if (word === 'СЛОЖНАЯ') return 'advanced';
  return 'hard';
}

/** Длина округляется до 500 м: 1,59 → «1,5», 3,15 → «3». */
function roundedDistanceLabel(distanceKm: number) {
  return (Math.round(distanceKm * 2) / 2).toLocaleString('ru-RU', { maximumFractionDigits: 1 });
}

function renderGallery(tracks: Track[]) {
  currentTracks = tracks;
  const viewableTracks = tracks.filter(t => isViewableTrackFile(t.file));
  const maxAscentM = Math.max(0, ...viewableTracks.map(track => track.ascentM));
  const maxDistanceLabel = roundedDistanceLabel(Math.max(0, ...viewableTracks.map(track => track.distanceKm)));

  app.innerHTML = `
    <div class="landing-page">
      <main>
        <section id="home-screen" class="home-screen" aria-labelledby="hero-title">
          <div class="hero-sun" aria-hidden="true"></div>
          <header class="site-header">
            <span class="header-kicker"><span class="status-dot"></span><span class="header-place">КРУТАЯ ГОРКА <i>·</i> ОМСК</span><span class="header-temp" hidden></span></span>
            <span class="header-clock" aria-hidden="true" hidden><span class="header-clock-ghost">88:88</span><span class="header-clock-time">--:--</span></span>
            <span class="header-link"><span class="season-icon">${uiIcon('snowflake')}</span> <span class="season-label">ЗИМНИЙ СЕЗОН</span></span>
          </header>

          <div id="install-hint" class="install-hint-slot"></div>
        <div class="hero-section" aria-labelledby="hero-title">
          <div class="hero-copy">
            <div class="hero-eyebrow"><span class="eyebrow-rule"></span> КРОСС-КАНТРИ · ЛЫЖНЫЕ ГОНКИ</div>
            <h1 id="hero-title">ТВОЙ ТЕМП.<br>ТВОЯ <span>ТРАССА.</span></h1>
            <p class="hero-description">Свежий воздух и трасса под настроение. Изучай трассы «Крутой горки» и выбирай свою.</p>
            <button id="show-routes" class="primary-cta" type="button">Выбрать трассу ${uiIcon('northeast')}</button>
            <div class="hero-note"><span class="hero-note-line"></span> Твой следующий день начинается здесь</div>
          </div>

          <div class="hero-side">
            <div class="hero-art">
              <span class="art-label"><span class="art-label-dot"></span> ТВОЯ ТОЧКА СТАРТА</span>
              <div class="hero-logo-stage">
                <div class="art-orbit art-orbit-one"></div>
                <div class="art-orbit art-orbit-two"></div>
                <div class="snowfall" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>
                <button class="hero-logo-frame" type="button" aria-label="Крутая горка — лыжные трассы">
                  <video id="hero-logo-video" class="hero-logo-video" autoplay muted loop playsinline preload="none" poster="./og-image.png" aria-hidden="true"></video>
                  <img class="hero-logo-fallback" src="./og-image.png" alt="" aria-hidden="true">
                </button>
              </div>
              <span class="art-coordinate">55°21′49″N &nbsp; 73°13′00″E</span>
            </div>
          </div>
          <div class="hero-bottom">
            <div class="hero-facts" aria-label="Кратко о трассах">
              <div class="hero-fact"><strong>${viewableTracks.length}</strong><span>ТРАСС</span></div>
              <div class="hero-fact"><strong>${maxDistanceLabel}<i> км</i></strong><span>МАКС. ДЛИНА</span></div>
              <div class="hero-fact"><strong>${maxAscentM}<i> м</i></strong><span>НАБОР ВЫСОТЫ</span></div>
            </div>
            <div class="hero-qr-row">
              <button class="qr-item" type="button">
                <canvas id="site-qr" width="144" height="144" role="img" aria-label="QR-код: веб-сайт Крутая горка"></canvas>
                <span class="qr-caption">Веб-сайт</span>
              </button>
              <button class="qr-item" type="button">
                <canvas id="android-qr" width="144" height="144" role="img" aria-label="QR-код: APK-приложение для Android"></canvas>
                <span class="qr-caption">Скачать</span>
              </button>
            </div>
          </div>

        </div>
        </section>

        <section id="routes-screen" class="routes-screen" aria-labelledby="routes-title" hidden>
          <header class="routes-header">
            <button id="show-home" class="back-home" type="button">${uiIcon('left')} На главную</button>
            <span class="routes-brand">КРУТАЯ ГОРКА <i>·</i> ОМСК</span>
          </header>
          <div class="routes-section">
            <div class="section-heading">
              <div><div class="section-eyebrow"><span>01</span> ВЫБЕРИ ТРАССУ</div><h2 id="routes-title">Трассы <span>для любого уровня</span></h2></div>
            </div>
            <div id="grid" class="track-grid"></div>
            <div class="routes-footer"><span>КРУТАЯ ГОРКА · ОМСК</span><span>ВСТРЕТИМСЯ НА ТРАССЕ ${uiIcon('northeast')}</span></div>
          </div>
        </section>
      </main>
    </div>`;

  renderInstallHint();
  document.getElementById('show-routes')!.addEventListener('click', () => showScreen('routes'));
  document.getElementById('show-home')!.addEventListener('click', () => goHomeFromRoutes());

  // Клик по логотипу запускает полный суточный цикл солнца и гор.
  const logoFrame = document.querySelector<HTMLElement>('.hero-logo-frame');
  if (logoFrame) attachActivation(logoFrame, runSunCycle);

  homeVideo = document.getElementById('hero-logo-video') as HTMLVideoElement | null;

  const grid = document.getElementById('grid')!;
  for (const t of viewableTracks) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'track-card';
    const distanceLabel = roundedDistanceLabel(t.distanceKm);
    const word = difficultyWord(t.id);
    const description = TRACK_DESCRIPTIONS[t.id];
    card.setAttribute('aria-label', `${t.name}, примерно ${distanceLabel} км, сложность — ${word.toLowerCase()}, набор высоты ${t.ascentM} метров`);
    const trackName = escapeHtml(t.name);
    const trackId = escapeHtml(t.id);
    card.innerHTML = `
      <div class="track-art">
        <canvas class="canvas-thumb" data-id="${trackId}" aria-hidden="true"></canvas>
        <span class="track-open">${uiIcon('northeast')}</span>
      </div>
      <div class="track-card-content">
        <div class="track-title-row"><h3>${trackName} <span class="track-length">~ ${distanceLabel} км</span></h3></div>
        ${description ? `<p class="track-desc">${escapeHtml(description)}</p>` : ''}
        <div class="track-card-bottom"><span class="track-difficulty"><strong class="difficulty-${difficultyLevel(t.id)}">${word}</strong></span><span class="track-ascent">${uiIcon('mountain')} ${t.ascentM} м <i>набор высоты</i></span></div>
      </div>`;
    const openTrack = () => showViewer(t);
    attachActivation(card, openTrack);
    grid.appendChild(card);
  }
  renderQr(document.getElementById('site-qr') as HTMLCanvasElement, SITE_URL);
  renderQr(document.getElementById('android-qr') as HTMLCanvasElement, ANDROID_URL);
  attachQrTrigger('site-qr', () => openQrPopup({
    eyebrow: 'ВЕБ-САЙТ',
    title: 'Открыть на телефоне',
    subtitle: SITE_URL.replace(/^https?:\/\//, '').replace(/\/$/, ''),
    url: SITE_URL,
    share: true,
    hint: 'Наведите камеру телефона — сайт откроется в браузере',
  }));
  attachQrTrigger('android-qr', () => {
    // Открытие попапа — явный запрос актуальной версии: кэш с прошлой
    // проверки может быть свежим по времени, но уже устаревшим по факту
    // (APK переустановили, релиз опубликовали минуту назад).
    refreshApkRelease(true);
    openQrPopup({
      eyebrow: 'ПРИЛОЖЕНИЕ ДЛЯ ANDROID',
      title: 'Установить на смартфон',
      subtitle: apkReleaseLabel(),
      liveSubtitle: apkReleaseLabel,
      url: ANDROID_URL,
      // На телефоне кнопка обновляет приложение, на ТВ её скрываем.
      download: !IS_TV_APK,
      hint: 'Отсканируйте QR-код камерой телефона',
    });
  });

  // Экран мог быть пересоздан (например, возврат с карты трассы). Восстанавливаем
  // актуальное положение/цвет солнца и гор, показываем часы и последнюю температуру.
  if (sunPreviewActive || sunBadgePersist) showSunClock();
  updateSunByTime();
  updateSeason();
  showWeather(lastWeather);
}

async function drawThumbnail(t: Track) {
  const canvas = Array.from(document.querySelectorAll<HTMLCanvasElement>('.canvas-thumb'))
    .find((item) => item.dataset.id === t.id);
  if (!canvas) return;
  const res = await fetch(trackFileUrl(t.file));
  if (!res.ok) throw new Error(`Не удалось загрузить трассу ${t.file}: HTTP ${res.status}`);
  const text = await res.text();
  const coords = await parseCoords(t.file, text);
  const ctx = canvas.getContext('2d')!;
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const w = Math.max(1, canvas.clientWidth || canvas.offsetWidth || 360);
  const h = Math.max(1, canvas.clientHeight || canvas.offsetHeight || 175);
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#152821';
  ctx.fillRect(0, 0, w, h);
  if (coords.length < 2) return;
  const xs = coords.map(c => c[0]), ys = coords.map(c => c[1]);
  const xRange = minMax(xs), yRange = minMax(ys);
  if (!xRange || !yRange) return;
  const [minx, maxx] = xRange;
  const [miny, maxy] = yRange;
  const pad = 8;
  const rangeX = maxx - minx || 1, rangeY = maxy - miny || 1;
  const scale = Math.min((w - 2*pad) / rangeX, (h - 2*pad) / rangeY);
  const offX = (w - rangeX * scale) / 2;
  const offY = (h - rangeY * scale) / 2;
  const sx = (x: number) => offX + (x - minx) * scale;
  const sy = (y: number) => h - offY - (y - miny) * scale;
  ctx.strokeStyle = 'rgba(240, 228, 66, 0.12)';
  ctx.lineWidth = 10;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  coords.forEach((c, i) => { const x = sx(c[0]), y = sy(c[1]); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();
  ctx.strokeStyle = OKABE_ITO.yellow;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  coords.forEach((c, i) => { const x = sx(c[0]), y = sy(c[1]); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();
}
/** Тексты плашки «карта не показалась» — держим рядом, чтобы править в одном месте. */
/** Одно короткое сообщение для любой ошибки карты. */
const MAP_FALLBACK_TEXT = {
  error: {
    title: 'Карта не загрузилась',
    text: 'Проверьте подключение к интернету. Профиль высот и данные трассы работают.',
  },
} as const;

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  return String(error);
}

let webglSupport: { webgl2: boolean; webgl1: boolean } | null = null;

/** Проба WebGL на одноразовом canvas: результат кешируется на всю сессию. */
function detectWebgl(): { webgl2: boolean; webgl1: boolean } {
  if (webglSupport) return webglSupport;
  // Canvas навсегда отдаёт контекст одного типа: вторая проба на том же
  // элементе всегда вернёт null. Поэтому каждую версию пробуем на своём canvas.
  const probe = (contextId: string): boolean => {
    try {
      return !!document.createElement('canvas').getContext(contextId);
    } catch {
      return false;
    }
  };
  const support = {
    webgl2: !!window.WebGL2RenderingContext && probe('webgl2'),
    webgl1: probe('webgl') || probe('experimental-webgl'),
  };
  webglSupport = support;
  return support;
}

/**
 * Плашка внутри области карты: шапка, профиль и кнопки остаются рабочими,
 * а вместо пустого тёмного прямоугольника видна причина.
 */
const MAP_FALLBACK_HIDE_MS = 6000;
let mapFallbackTimer: number | null = null;

function hideMapFallback() {
  if (mapFallbackTimer !== null) { window.clearTimeout(mapFallbackTimer); mapFallbackTimer = null; }
  document.getElementById('map')?.querySelector('.map-fallback')?.remove();
}

function showMapFallback(title: string, text: string, details?: string) {
  const container = document.getElementById('map');
  if (!container) return;
  let card = container.querySelector<HTMLElement>('.map-fallback');
  if (!card) {
    card = document.createElement('div');
    card.className = 'map-fallback';
    card.setAttribute('role', 'status');
    const heading = document.createElement('strong');
    heading.className = 'map-fallback-title';
    const body = document.createElement('p');
    body.className = 'map-fallback-text';
    const note = document.createElement('p');
    note.className = 'map-fallback-details';
    card.appendChild(heading);
    card.appendChild(body);
    card.appendChild(note);
    container.appendChild(card);
  }
  const headingEl = card.querySelector<HTMLElement>('.map-fallback-title');
  const bodyEl = card.querySelector<HTMLElement>('.map-fallback-text');
  const noteEl = card.querySelector<HTMLElement>('.map-fallback-details');
  if (headingEl) headingEl.textContent = title;
  if (bodyEl) bodyEl.textContent = text;
  if (noteEl) {
    noteEl.textContent = details ?? '';
    noteEl.hidden = !details;
  }
  if (mapFallbackTimer !== null) window.clearTimeout(mapFallbackTimer);
  mapFallbackTimer = window.setTimeout(() => {
    mapFallbackTimer = null;
    card?.remove();
  }, MAP_FALLBACK_HIDE_MS);
}

function showViewer(t: Track) {
  // Повторная активация карточки (двойной Enter на пульте) не должна
  // добавлять вторую запись в историю браузера.
  if (openTrackId === t.id) return;
  openTrackId = t.id;
  const requestId = ++viewerRequestId;
  pushHistoryState('map');
  homeVideo = null;
  setThemeColor(ROUTES_THEME_COLOR);
  resetScrollPosition();
  document.body.classList.add('map-open');
  const trackName = escapeHtml(t.name);
  const fileFormat = t.file.toLowerCase().endsWith('.kml') ? 'KML' : 'GPX';
  app.innerHTML = `
    <div class="map-view">
      <header class="map-toolbar">
        <button id="back" class="map-back" type="button">${uiIcon('left')} К трассам</button>
        <div class="map-track-heading"><h1>${trackName}</h1></div>
        <div class="map-track-stats" aria-label="Показатели текущей точки трассы">
          <div class="map-stat"><span>УКЛОН</span><strong id="stat-angle">—</strong></div>
          <div class="map-stat"><span>ВЫСОТА</span><strong id="stat-elevation">—</strong></div>
          <div class="map-stat"><span>ПРОЙДЕНО</span><strong id="stat-distance">—</strong></div>
        </div>
        <div class="map-actions"><button id="locate" class="map-action map-action-icon" type="button" aria-label="Моё местоположение" aria-pressed="false" title="Моё местоположение">${uiIcon('locate')}</button><button id="cruise" class="map-action map-action-primary" type="button" title="Автопроезд по трассе">${uiIcon('play')} Круиз</button><button id="download" class="map-action" type="button">${uiIcon('down')} ${fileFormat}</button></div>
      </header>
      <div id="map" class="track-map" tabindex="0" aria-label="Карта трассы"><p id="geo-status" class="geo-status" role="status" aria-live="polite" hidden></p><div class="map-orient" role="group" aria-label="Вид карты"><button id="zoom-in" class="map-orient-btn map-orient-zoom-in" type="button" aria-label="Приблизить" title="Приблизить">${uiIcon('plus')}</button><button id="zoom-out" class="map-orient-btn map-orient-zoom-out" type="button" aria-label="Отдалить" title="Отдалить">${uiIcon('minus')}</button><button id="view-up" class="map-orient-btn map-orient-up" type="button" aria-label="Наклонить выше" title="Наклонить выше">${uiIcon('tiltUp')}</button><button id="view-left" class="map-orient-btn map-orient-left" type="button" aria-label="Повернуть влево" title="Повернуть влево">${uiIcon('rotateLeft')}</button><button id="view-reset" class="map-orient-btn map-orient-center" type="button" aria-label="Сбросить вид" title="Сбросить вид">${uiIcon('compass')}</button><button id="view-right" class="map-orient-btn map-orient-right" type="button" aria-label="Повернуть вправо" title="Повернуть вправо">${uiIcon('rotateRight')}</button><button id="view-down" class="map-orient-btn map-orient-down" type="button" aria-label="Наклонить ниже" title="Наклонить ниже">${uiIcon('tiltDown')}</button></div></div>
      <section class="profile-panel" aria-label="Профиль высот трассы">
        <div class="profile-heading"><strong>ПРОФИЛЬ ВЫСОТ</strong><span class="profile-legend"><i class="slope-key slope-ascent"></i>подъём <i class="slope-key slope-flat"></i>ровно <i class="slope-key slope-descent"></i>спуск</span><span class="profile-hint">Нажмите на график или карту, чтобы выбрать точку</span></div>
        <canvas id="profile" class="profile-canvas" tabindex="0" aria-label="Профиль высот: влево-вправо двигают метку, вверх — на карту"></canvas>
        <p id="profile-note" class="profile-note" role="status" hidden>Высоты для этой трассы недоступны</p>
      </section>
    </div>`;
  document.getElementById('back')!.addEventListener('click', () => { goBackFromMap(); });
  // Слушатели навешиваем сразу: кнопка «Скачать» не зависит от загрузки карты,
  // а «Круиз» включится, когда initViewer будет готов (cruiseToggle).
  cruiseToggle = null;
  const cruiseButton = document.getElementById('cruise') as HTMLButtonElement;
  cruiseButton.disabled = true;
  cruiseButton.addEventListener('click', () => cruiseToggle?.());
  locateToggle = null;
  const locateButton = document.getElementById('locate') as HTMLButtonElement;
  locateButton.disabled = true;
  locateButton.addEventListener('click', () => locateToggle?.());
  document.getElementById('download')!.addEventListener('click', () => openDownloadPopup(t));
  // Пульт: пока фокус на карте, стрелки панорамируют; Enter уводит в шапку.
  document.getElementById('map')?.focus({ preventScroll: true });
  void initViewer(t, requestId).catch((error: unknown) => {
    if (requestId !== viewerRequestId) return;
    console.error('Track loading error:', error);
    // Старый хэш чанка после деплоя лечится только свежей разметкой.
    if (error instanceof MapModuleLoadError && reloadForFreshAssets()) return;
    showMapFallback(MAP_FALLBACK_TEXT.error.title, MAP_FALLBACK_TEXT.error.text, `Ошибка: ${errorText(error)}`);
  });
}

async function returnToGallery() {
  closeActiveDownloadPopup?.();
  document.body.classList.remove('map-open');
  resetScrollPosition();
  viewerRequestId++;
  openTrackId = null;
  elevations = [];
  dists = [];
  profileDistanceKm = 0;
  profileBase = null;
  destroyMap();

  try {
    const tracks = currentTracks.length ? currentTracks : await loadTracks();
    renderGallery(tracks);
    showScreen('routes');
  } catch (error) {
    showLoadError(error);
  }
}

async function initViewer(t: Track, requestId: number) {
  elevations = [];
  dists = [];
  profileDistanceKm = 0;
  profileBase = null;
  if (flyMarker) { flyMarker.remove(); flyMarker = null; }
  currentIdx = 0; isFlying = false;
  const res = await fetch(trackFileUrl(t.file));
  if (requestId !== viewerRequestId) return;
  if (!res.ok) throw new Error(`Не удалось загрузить трассу ${t.file}: HTTP ${res.status}`);
  const text = await res.text();
  if (requestId !== viewerRequestId) return;
  const coords = await parseCoords(t.file, text);
  if (requestId !== viewerRequestId) return;
  if (coords.length < 2) throw new Error(`В трассе ${t.file} недостаточно точек`);
  dists = cumulativeDistancesKm(coords);
  updateMarkerStats(true);
  // Профиль не зависит от тайлов карты, поэтому строим его сразу после разбора трека.
  showProfile(coords, resolveElevations(t.elevations, coords));
  const maplibre = await loadMaplibre();
  if (requestId !== viewerRequestId) return;

  // no token needed for Esri imagery
  const lngs = coords.map(c => c[0]), lats = coords.map(c => c[1]);
  const [minLng, maxLng] = minMax(lngs)!;
  const [minLat, maxLat] = minMax(lats)!;
  const pad = 0.05;
  const glSupport = detectWebgl();
  if (!glSupport.webgl2 && !glSupport.webgl1) {
    showMapFallback(MAP_FALLBACK_TEXT.error.title, MAP_FALLBACK_TEXT.error.text, 'WebGL2: нет · WebGL1: нет');
    return;
  }

  let map: MapLibreMap;
  try {
    map = new maplibre.Map({
    container: 'map',
    // Малый кэш тайлов, без кросс-фейда: на ТВ большой кэш (512 тайлов)
    // выбивал текстуры из памяти, и карта при перемещении мигала.
    maxTileCacheSize: 96,
    maxTileCacheZoomLevels: 2,
    refreshExpiredTiles: false,
    fadeDuration: 0,
    renderWorldCopies: false,
    canvasContextAttributes: { antialias: false, powerPreference: 'high-performance' },
    style: {
      version: 8,
      sources: {
        esri: {
          type: 'raster',
          tiles: [IMAGERY_TILES_TEMPLATE],
          tileSize: 256,
          // При наклоне MapLibre просит тайлы ближе к камере на зум выше.
          // У Esri выше 17 в этих местах нет снимков — вместо них серая
          // заглушка «Map data not yet available». Ограничиваем источник,
          // чтобы такие тайлы растягивались из 17-го зума.
          maxzoom: 17,
          attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
        },
        terrain: {
          type: 'raster-dem',
          tiles: [TERRAIN_TILES_TEMPLATE],
          tileSize: 256,
          encoding: 'terrarium',
          maxzoom: 15,
          attribution: 'Terrain © Mapzen, AWS Open Data',
        }
      },
      layers: [{ id: 'esri-layer', type: 'raster', source: 'esri', paint: { 'raster-fade-duration': 0 } }],
      terrain: { source: 'terrain', exaggeration: 1.5 }
    },
    center: [coords[0][0], coords[0][1]],
    zoom: 15,
    minZoom: 13,
    maxZoom: 17,
    pitch: 45,
    bearing: 0,
    minPitch: 0,
    maxPitch: 75,
    maxBounds: [[minLng - pad, minLat - pad], [maxLng + pad, maxLat + pad]]
    });
  } catch (error) {
    console.error('Map creation error:', error);
    const name = error instanceof Error ? error.name : '';
    if (name === 'GPUInitializationError') {
      showMapFallback(MAP_FALLBACK_TEXT.error.title, MAP_FALLBACK_TEXT.error.text, 'Ошибка: GPUInitializationError');
    } else {
      showMapFallback(MAP_FALLBACK_TEXT.error.title, MAP_FALLBACK_TEXT.error.text, `Ошибка: ${errorText(error)}`);
    }
    return;
  }
  currentMap = map;

  // Пока стиль не загрузился, любая ошибка карты означает пустой экран — показываем
  // причину. После успешного load карта работает, и ошибки тайлов дают только статус.
  let mapLoaded = false;
  let mapFallbackKind: 'error' | null = null;
  map.on('error', (event: unknown) => {
    console.error('Map error:', event);
    // До первой загрузки стиля любая ошибка означает пустой экран — показываем причину.
    if (!mapLoaded) {
      if (mapFallbackKind !== null) return;
      mapFallbackKind = 'error';
      const original = (event as { error?: unknown })?.error;
      const message = original ? errorText(original) : '';
      showMapFallback(MAP_FALLBACK_TEXT.error.title, MAP_FALLBACK_TEXT.error.text, message ? `Ошибка: ${message}` : undefined);
    }
  });
  map.once('load', () => {
    mapLoaded = true;
  });

  const cruiseButton = document.getElementById('cruise') as HTMLButtonElement;
  const setCruiseState = (active: boolean) => {
    cruiseButton.innerHTML = active ? `${uiIcon('close')} Стоп` : `${uiIcon('play')} Круиз`;
  };
  const stopCruise = () => {
    if (flyRafId !== null) cancelAnimationFrame(flyRafId);
    flyRafId = null;
    isFlying = false;
    lastFrameTime = null;
    setCruiseState(false);
  };

  const totalDistanceKm = () => dists[dists.length - 1] ?? 0;

  /**
   * Держит метку круиза в кадре, не центрируя карту: пока метка внутри
   * безопасной зоны — камеру не трогаем (пользователь может свободно
   * перетаскивать карту). Если метка подошла к краю — сдвигаем камеру
   * ровно настолько, чтобы вернуть её в зону.
   *
   * Пока пользователь сам двигает карту (drag/zoom/pinch) и короткое время
   * после — автоподвод полностью отключён: иначе анимация подвода
   * перехватывает управление и карту «не отпускает».
   */
  const CRUISE_EDGE_MARGIN = 0.15; // за этой границей начинаем подвод
  const CRUISE_INNER_MARGIN = 0.3; // куда возвращаем метку (гистерезис)
  let cruiseFollowSuspended = false;
  let cruiseFollowTimer: number | null = null;
  let nextCruiseNudgeAt = 0;

  const suspendCruiseFollow = () => {
    cruiseFollowSuspended = true;
    // Останавливаем только анимацию подвода камеры, не трогая жесты
    // пользователя (stop(true) сохраняет активный drag/zoom).
    const camera = map as unknown as { isEasing?: () => boolean; stop: (allowGestures?: boolean) => unknown };
    if (camera.isEasing?.()) camera.stop(true);
    if (cruiseFollowTimer !== null) window.clearTimeout(cruiseFollowTimer);
  };
  const scheduleCruiseFollowResume = () => {
    if (cruiseFollowTimer !== null) window.clearTimeout(cruiseFollowTimer);
    cruiseFollowTimer = window.setTimeout(() => {
      cruiseFollowSuspended = false;
      cruiseFollowTimer = null;
    }, 400);
  };
  map.on('dragstart', suspendCruiseFollow);
  map.on('zoomstart', suspendCruiseFollow);
  map.on('rotatestart', suspendCruiseFollow);
  map.on('pitchstart', suspendCruiseFollow);
  map.on('dragend', scheduleCruiseFollowResume);
  map.on('zoomend', scheduleCruiseFollowResume);
  map.on('rotateend', scheduleCruiseFollowResume);
  map.on('pitchend', scheduleCruiseFollowResume);

  // Дублируем на уровне канваса и окна: события карты не всегда приходят
  // (например, при синтетических жестах), а жест пользователя надо поймать
  // в любом случае — и обязательно отпустить после окончания.
  const gestureCanvas = map.getCanvas();
  const onGestureWheel = () => {
    suspendCruiseFollow();
    scheduleCruiseFollowResume();
  };
  // Слушатели снимаем вручную при уходе с карты: addEventListener({ signal })
  // поддерживается только с Chromium 90, а в старом WebView молча не работает.
  const gestureListeners: Array<[EventTarget, string, EventListener, AddEventListenerOptions | undefined]> = [
    [gestureCanvas, 'pointerdown', suspendCruiseFollow, undefined],
    [gestureCanvas, 'mousedown', suspendCruiseFollow, undefined],
    [gestureCanvas, 'touchstart', suspendCruiseFollow, { passive: true }],
    [gestureCanvas, 'wheel', onGestureWheel, { passive: true }],
    [window, 'pointerup', scheduleCruiseFollowResume, undefined],
    [window, 'pointercancel', scheduleCruiseFollowResume, undefined],
    [window, 'mouseup', scheduleCruiseFollowResume, undefined],
    [window, 'touchend', scheduleCruiseFollowResume, undefined],
    [window, 'touchcancel', scheduleCruiseFollowResume, undefined],
  ];
  for (const [target, type, handler, options] of gestureListeners) {
    target.addEventListener(type, handler, options);
  }
  cruiseGestureCleanup = () => {
    for (const [target, type, handler, options] of gestureListeners) {
      target.removeEventListener(type, handler, options);
    }
  };

  // --- Ориентация вида: поворот/наклон/сброс кнопками ---
  // Нужно на Android TV и для USB-мыши, где нет правой кнопки, а штатный
  // поворот MapLibre работает только на ПКМ или Ctrl+ЛКМ.
  const BEARING_STEP = 15;
  const PITCH_STEP = 10;
  const PITCH_MIN = 0;
  const PITCH_MAX = 75;
  const RESET_PITCH = 45;
  let viewBearing = map.getBearing();
  let viewPitch = map.getPitch();

  const applyView = () => {
    viewPitch = Math.min(Math.max(viewPitch, PITCH_MIN), PITCH_MAX);
    viewBearing = ((viewBearing + 540) % 360) - 180;
    map.easeTo({
      bearing: viewBearing,
      pitch: viewPitch,
      duration: 200,
      essential: true,
      freezeElevation: true,
    });
  };

  type ViewAction = 'left' | 'right' | 'up' | 'down' | 'reset' | 'zoomIn' | 'zoomOut';
  // Кнопки масштаба: меняем только zoom, ориентация и центр остаются как есть.
  const ZOOM_STEP = 0.75;
  const zoomStep = (direction: 1 | -1) => {
    const next = map.getZoom() + direction * ZOOM_STEP;
    map.easeTo({
      zoom: Math.min(Math.max(next, map.getMinZoom()), map.getMaxZoom()),
      duration: 160,
      essential: true,
      freezeElevation: true,
    });
  };
  const viewStep = (action: ViewAction) => {
    if (action === 'zoomIn' || action === 'zoomOut') {
      zoomStep(action === 'zoomIn' ? 1 : -1);
      return;
    }
    if (action === 'reset') {
      viewBearing = 0;
      viewPitch = RESET_PITCH;
    } else if (action === 'left') viewBearing -= BEARING_STEP;
    else if (action === 'right') viewBearing += BEARING_STEP;
    else if (action === 'up') viewPitch += PITCH_STEP;
    else viewPitch -= PITCH_STEP;
    applyView();
  };

  const viewControls: Array<[string, ViewAction]> = [
    ['view-left', 'left'],
    ['view-right', 'right'],
    ['view-up', 'up'],
    ['view-down', 'down'],
    ['zoom-in', 'zoomIn'],
    ['zoom-out', 'zoomOut'],
    ['view-reset', 'reset'],
  ];
  for (const [id, action] of viewControls) {
    const button = document.getElementById(id) as HTMLButtonElement | null;
    if (!button) continue;
    let holdTimer: number | null = null;
    let pointerDownOccurred = false;
    let pointerDownClearTimer: number | null = null;
    const clearPointerDownFlag = () => {
      if (pointerDownClearTimer !== null) { window.clearTimeout(pointerDownClearTimer); pointerDownClearTimer = null; }
      pointerDownClearTimer = window.setTimeout(() => {
        pointerDownOccurred = false;
        pointerDownClearTimer = null;
      }, 0);
    };
    const stopHold = () => {
      if (holdTimer !== null) { window.clearInterval(holdTimer); holdTimer = null; }
      scheduleCruiseFollowResume();
      clearPointerDownFlag();
    };
    button.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      pointerDownOccurred = true;
      // Синхронизируем цель с текущим видом (учитываем внешние изменения).
      viewBearing = map.getBearing();
      viewPitch = map.getPitch();
      suspendCruiseFollow();
      viewStep(action);
      if (action !== 'reset') holdTimer = window.setInterval(() => viewStep(action), 220);
      try { button.setPointerCapture(event.pointerId); } catch { /* синтетические события */ }
    });
    button.addEventListener('pointerup', stopHold);
    button.addEventListener('pointercancel', stopHold);
    button.addEventListener('lostpointercapture', stopHold);
    button.addEventListener('click', () => {
      // Реальный клик мыши/тача: шаг уже сделан в pointerdown — не дублируем.
      if (pointerDownOccurred) {
        if (pointerDownClearTimer !== null) { window.clearTimeout(pointerDownClearTimer); pointerDownClearTimer = null; }
        pointerDownOccurred = false;
        return;
      }
      // Активация с клавиатуры или пульта (Enter/Space) идёт без pointerdown.
      viewBearing = map.getBearing();
      viewPitch = map.getPitch();
      suspendCruiseFollow();
      viewStep(action);
      scheduleCruiseFollowResume();
    });
  }

  const keepCruiseMarkerVisible = (lng: number, lat: number) => {
    // Пока пользователь управляет картой — не вмешиваемся вообще.
    if (cruiseFollowSuspended) return;
    // Не запускаем новый подвод, пока идёт предыдущий (защита от «микро-сдвигов»).
    const now = performance.now();
    if (now < nextCruiseNudgeAt) return;
    const canvas = map.getCanvas();
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    const point = map.project([lng, lat]);
    const edgeX = w * CRUISE_EDGE_MARGIN;
    const edgeY = h * CRUISE_EDGE_MARGIN;
    const outside = point.x < edgeX || point.x > w - edgeX
      || point.y < edgeY || point.y > h - edgeY;
    if (!outside) return;
    // Возвращаем метку не к самой границе, а вглубь зоны — тогда подвод
    // не срабатывает на следующем кадре (гистерезис, меньше микро-сдвигов).
    const insideX = w * CRUISE_INNER_MARGIN;
    const insideY = h * CRUISE_INNER_MARGIN;
    const targetX = Math.min(Math.max(point.x, insideX), w - insideX);
    const targetY = Math.min(Math.max(point.y, insideY), h - insideY);
    // Новый центр — так, чтобы метка оказалась в целевой точке зоны.
    const center = map.unproject([w / 2 + (point.x - targetX), h / 2 + (point.y - targetY)]);
    // freezeElevation: не пересчитываем высоту рельефа, иначе маркеры дрожат.
    map.easeTo({ center: [center.lng, center.lat], duration: 200, essential: true, freezeElevation: true });
    nextCruiseNudgeAt = now + 260;
  };

  /**
   * Ставит метку на дистанцию и синхронизирует карту, профиль и тулбар.
   * `marker: false` двигает только профиль, не показывая маркер круиза
   * (так делает геолокация — у неё своя синяя точка).
   * `follow: true` — не центрировать карту, лишь удерживать метку в кадре.
   */
  const applySeek = (km: number, options: { pan?: boolean; marker?: boolean; follow?: boolean } = {}) => {
    if (!dists.length) return;
    const total = totalDistanceKm();
    const target = Math.min(Math.max(km, 0), total);
    const position = positionAtDistance(dists, coords, target);
    if (!position) return;

    profileDistanceKm = target;
    cruiseDistanceKm = target;
    currentIdx = position.index;

    if (flyMarker) {
      const el = flyMarker.getElement();
      const show = options.marker !== false && target > 0 && target < total;
      el.style.display = show ? '' : 'none';
      flyMarker.setLngLat([position.lng, position.lat]);
    }

    if (options.pan !== false) {
      try {
        if (options.follow) {
          keepCruiseMarkerVisible(position.lng, position.lat);
        } else {
          map.panTo([position.lng, position.lat], { animate: false, duration: 0 });
        }
      } catch {}
    }

    redrawProfile();
    updateMarkerStats();
  };

  let seekRafId: number | null = null;
  const cancelSeekAnimation = () => {
    if (seekRafId !== null) cancelAnimationFrame(seekRafId);
    seekRafId = null;
  };

  /** Плавно подводит метку к дистанции — короткое нажатие на профиль. */
  const glideToDistance = (km: number) => {
    cancelSeekAnimation();
    stopCruise();
    const total = totalDistanceKm();
    if (!total) return;

    const target = Math.min(Math.max(km, 0), total);
    const from = profileDistanceKm;
    if (Math.abs(target - from) < 1e-6 || logoMotionPreference.matches) {
      applySeek(target);
      updateMarkerStats(true);
      return;
    }

    const started = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - started) / GLIDE_MS);
      const eased = 1 - (1 - t) ** 3;
      applySeek(from + (target - from) * eased);
      if (t < 1) seekRafId = requestAnimationFrame(step);
      else {
        seekRafId = null;
        updateMarkerStats(true);
      }
    };
    seekRafId = requestAnimationFrame(step);
  };

  /** Ручная установка метки: останавливает круиз. */
  const seekToDistance = (km: number, options: { pan?: boolean } = {}) => {
    cancelSeekAnimation();
    stopCruise();
    applySeek(km, options);
    updateMarkerStats(true);
  };

  // Профиль доступен для указателя и клавиатуры сразу, ещё до загрузки тайлов карты.
  const profileCanvas = document.getElementById('profile') as HTMLCanvasElement;
  let activePointerId: number | null = null;
  let dragging = false;
  let pressClientX = 0;
  let pointerTargetKm = 0;
  let pointerSeekRaf: number | null = null;

  const kmFromClientX = (clientX: number) => {
    const rect = profileCanvas.getBoundingClientRect();
    const width = rect.width || 1;
    const total = dists[dists.length - 1] ?? 0;
    const ratio = Math.min(Math.max((clientX - rect.left) / width, 0), 1);
    return ratio * total;
  };

  const flushPointerSeek = () => {
    pointerSeekRaf = null;
    applySeek(pointerTargetKm);
  };

  const queuePointerSeek = (km: number) => {
    pointerTargetKm = km;
    if (pointerSeekRaf !== null) return;
    pointerSeekRaf = requestAnimationFrame(flushPointerSeek);
  };

  const endPointerSeek = (event: PointerEvent) => {
    if (activePointerId !== event.pointerId) return;
    if (dragging) {
      if (pointerSeekRaf !== null) { cancelAnimationFrame(pointerSeekRaf); pointerSeekRaf = null; }
      applySeek(kmFromClientX(event.clientX));
      updateMarkerStats(true);
    }
    if (profileCanvas.hasPointerCapture(event.pointerId)) profileCanvas.releasePointerCapture(event.pointerId);
    activePointerId = null;
    dragging = false;
  };

  profileCanvas.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (!dists.length) return;
    activePointerId = event.pointerId;
    dragging = false;
    pressClientX = event.clientX;
    profileCanvas.focus({ preventScroll: true });
    event.preventDefault();
    try { profileCanvas.setPointerCapture(event.pointerId); } catch { /* синтетические события без захвата */ }
    glideToDistance(kmFromClientX(event.clientX));
  });

  profileCanvas.addEventListener('pointermove', (event) => {
    if (activePointerId !== event.pointerId) return;
    if (!dragging && Math.abs(event.clientX - pressClientX) < 3) return;
    if (!dragging) {
      dragging = true;
      cancelSeekAnimation();
    }
    event.preventDefault();
    queuePointerSeek(kmFromClientX(event.clientX));
  });

  profileCanvas.addEventListener('pointerup', endPointerSeek);
  profileCanvas.addEventListener('pointercancel', endPointerSeek);

  profileCanvas.addEventListener('keydown', (event) => {
    // Вверх/вниз уводят фокус с графика (иначе пульт застревал на профиле),
    // влево/вправо двигают метку.
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const target = document.getElementById(event.key === 'ArrowUp' ? 'map' : 'back');
      if (target) target.focus({ preventScroll: true });
      return;
    }
    if (!dists.length) return;
    const total = dists[dists.length - 1] ?? 0;
    const stepKm = event.shiftKey ? 0.5 : 0.05;
    let next: number | null = null;
    if (event.key === 'ArrowLeft') next = profileDistanceKm - stepKm;
    else if (event.key === 'ArrowRight') next = profileDistanceKm + stepKm;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = total;
    if (next === null) return;
    event.preventDefault();
    seekToDistance(next);
  });

  const flyStep = (timestamp: number) => {
    if (!isFlying) return;

    const total = cruiseDists[cruiseDists.length - 1] ?? 0;
    if (!(total > 0)) return;
    if (lastFrameTime !== null) {
      const deltaSeconds = Math.min((timestamp - lastFrameTime) / 1000, 0.1);
      cruiseDistanceKm = (cruiseDistanceKm + (CRUISE_SPEED_KMH / 3600) * deltaSeconds) % total;
    }
    lastFrameTime = timestamp;

    applySeek(cruiseDistanceKm, { pan: !logoMotionPreference.matches, follow: true });
    if (isFlying) flyRafId = requestAnimationFrame(flyStep);
  };

  cruiseToggle = () => {
    if (!isFlying) {
      // Геолокация и круиз ведут профиль через один и тот же applySeek():
      // при включённом GPS-слежении каждый фикс перебивал бы прогресс круиза.
      if (geoActive) stopGeo();
      isFlying = true;
      cruiseDists = dists.length === coords.length ? dists : cumulativeDistancesKm(coords);
      const total = cruiseDists[cruiseDists.length - 1] ?? 0;
      if (profileDistanceKm >= total - 1e-9) profileDistanceKm = 0;
      cruiseDistanceKm = profileDistanceKm;
      lastFrameTime = null;
      if (!flyMarker) {
        flyMarker = new maplibre.Marker({ color: OKABE_ITO.orange, subpixelPositioning: true })
          .setLngLat(coords[currentIdx] as [number, number])
          .addTo(map);
      }
      setCruiseState(true);
      flyRafId = requestAnimationFrame(flyStep);
    } else {
      stopCruise();
    }
  };
  cruiseButton.disabled = false;

  map.on('click', (event) => {
    if (!dists.length) return;
    const snapped = nearestPointOnLine(
      lineString(coords),
      [event.lngLat.lng, event.lngLat.lat],
      { units: 'kilometers' },
    );
    const snappedPoint = snapped.geometry.coordinates as [number, number];
    const screen = map.project(snappedPoint);
    if (Math.hypot(screen.x - event.point.x, screen.y - event.point.y) > TRACK_CLICK_TOLERANCE_PX) return;

    const alongKm = snapped.properties.totalDistance ?? snapped.properties.location;
    if (typeof alongKm !== 'number' || !Number.isFinite(alongKm)) return;
    seekToDistance(alongKm, { pan: false });
  });

  map.on('mousemove', (event) => {
    const layers = TRACK_HIT_LAYER_IDS.filter(layer => map.getLayer(layer));
    if (!layers.length) return;
    const hits = map.queryRenderedFeatures(event.point, { layers });
    map.getCanvas().style.cursor = hits.length ? 'pointer' : '';
  });

  // --- Геолокация: кнопка «Я», маркер, расстояние до трассы и позиция на профиле ---
  const ON_TRACK_KM = 0.01;
  const locateButton = document.getElementById('locate') as HTMLButtonElement;
  const geoStatus = document.getElementById('geo-status');
  let geoWatchId: number | null = null;
  let geoMarker: Marker | null = null;
  let geoActive = false;
  // Одна повторная попытка с сетевыми координатами (ТВ без GPS).
  let geoCoarseRetry = false;
  // Пока геолокация включена, снимаем ограничение карты по bbox трассы,
  // чтобы можно было показать точку за её пределами. При выключении вернём.
  let savedMaxBounds: ReturnType<MapLibreMap['getMaxBounds']> = null;

  const setLocateState = (active: boolean) => {
    geoActive = active;
    locateButton.classList.toggle('is-active', active);
    locateButton.setAttribute('aria-pressed', String(active));
  };

  let geoStatusTimer: number | null = null;
  const hideGeoStatus = () => {
    if (geoStatusTimer !== null) { window.clearTimeout(geoStatusTimer); geoStatusTimer = null; }
    if (geoStatus) { geoStatus.hidden = true; geoStatus.textContent = ''; }
  };

  const showGeoStatus = (text: string) => {
    if (geoStatusTimer !== null) { window.clearTimeout(geoStatusTimer); geoStatusTimer = null; }
    if (!geoStatus) return;
    geoStatus.hidden = false;
    geoStatus.textContent = text;
  };

  // Разовые сообщения (ошибки доступа и т.п.) прячем автоматически по таймеру.
  const showGeoStatusTemporary = (text: string, ms = 5000) => {
    showGeoStatus(text);
    geoStatusTimer = window.setTimeout(hideGeoStatus, ms);
  };

  const clearGeoWatch = () => {
    if (geoWatchId !== null) navigator.geolocation.clearWatch(geoWatchId);
    geoWatchId = null;
  };

  const startGeoWatch = (highAccuracy: boolean) => {
    geoWatchId = navigator.geolocation.watchPosition(onGeoFix, onGeoError, {
      enableHighAccuracy: highAccuracy,
      maximumAge: highAccuracy ? 5000 : 60000,
      timeout: highAccuracy ? 15000 : 20000,
    });
  };

  /** Признак APK-оболочки: мост KgsTheme есть только там. */
  const isApkShell = () =>
    typeof (window as Window & { KgsTheme?: unknown }).KgsTheme !== 'undefined';

  /** Трасса хотя бы частично видна в текущем окне карты. */
  const isTrackVisible = () => {
    const b = map.getBounds();
    return b.getWest() <= maxLng && b.getEast() >= minLng && b.getSouth() <= maxLat && b.getNorth() >= minLat;
  };

  const leaveGeo = () => {
    clearGeoWatch();
    if (geoMarker) { geoMarker.remove(); geoMarker = null; }
    setLocateState(false);
    if (savedMaxBounds) { map.setMaxBounds(savedMaxBounds); savedMaxBounds = null; }
    // Если трасса и так в кадре (точка была рядом) — камеру не трогаем.
    // Если уехали далеко — сразу показываем всю трассу, без анимации скролла.
    if (!isTrackVisible()) {
      map.jumpTo({ center: [coords[0][0], coords[0][1]], zoom: 15, pitch: 45, bearing: 0 });
    }
  };

  const stopGeo = () => {
    leaveGeo();
    hideGeoStatus();
    geoCoarseRetry = false;
  };
  stopGeolocation = stopGeo;

  const geoErrorMessage = (error: GeolocationPositionError) => {
    if (error.code === error.PERMISSION_DENIED) return 'Доступ к геолокации запрещён';
    if (error.code === error.POSITION_UNAVAILABLE && isApkShell()) return 'На этом устройстве нет GPS';
    return 'Не удалось определить местоположение';
  };

  const onGeoError = (error: GeolocationPositionError) => {
    if (!geoActive) return;
    // На ТВ-боксе без GPS точный провайдер часто отваливается по таймауту:
    // один раз пробуем сетевые координаты, прежде чем показывать ошибку.
    if (error.code !== error.PERMISSION_DENIED && !geoCoarseRetry) {
      geoCoarseRetry = true;
      clearGeoWatch();
      showGeoStatus('Уточняем местоположение по сети…');
      try {
        startGeoWatch(false);
        return;
      } catch {
        // провайдер недоступен вовсе — показываем ошибку ниже
      }
    }
    leaveGeo();
    showGeoStatusTemporary(geoErrorMessage(error));
  };

  const onGeoFix = (position: GeolocationPosition) => {
    if (!geoActive || currentMap !== map) return;
    const lngLat: [number, number] = [position.coords.longitude, position.coords.latitude];

    if (!geoMarker) {
      const el = document.createElement('div');
      el.className = 'geo-marker';
      el.setAttribute('aria-hidden', 'true');
      geoMarker = new maplibre.Marker({ element: el, anchor: 'center', subpixelPositioning: true }).setLngLat(lngLat).addTo(map);
      const zoom = Math.max(map.getZoom(), 15);
      // Далеко за пределами экрана — прыгаем сразу, иначе анимация уводит камеру
      // через всю карту и точку не видно, пока она не доедет.
      if (map.getBounds().contains(lngLat)) map.easeTo({ center: lngLat, zoom, duration: 600, freezeElevation: true });
      else map.jumpTo({ center: lngLat, zoom });
    } else {
      geoMarker.setLngLat(lngLat);
      if (!map.getBounds().contains(lngLat)) map.jumpTo({ center: lngLat });
    }

    const snapped = nearestPointOnLine(lineString(coords), lngLat, { units: 'kilometers' });
    const offKm = snapped.properties.dist;
    const alongKm = snapped.properties.totalDistance ?? snapped.properties.location;

    if (Number.isFinite(offKm) && offKm <= ON_TRACK_KM && Number.isFinite(alongKm)) {
      showGeoStatus('На трассе');
      applySeek(alongKm, { pan: false, marker: false });
    } else {
      const offM = Number.isFinite(offKm) ? Math.max(0, Math.round(offKm * 1000)) : null;
      showGeoStatus(offM === null ? 'Вы не на трассе' : `До трассы ${offM} м`);
    }
  };

  const startGeo = () => {
    if (geoActive) return;
    if (!('geolocation' in navigator)) {
      showGeoStatusTemporary('Геолокация не поддерживается');
      return;
    }
    stopCruise();
    setLocateState(true);
    if (!savedMaxBounds) savedMaxBounds = map.getMaxBounds();
    map.setMaxBounds(null);
    showGeoStatus('Определяем местоположение…');
    geoCoarseRetry = false;
    try {
      startGeoWatch(true);
    } catch {
      setLocateState(false);
      showGeoStatusTemporary('Не удалось определить местоположение');
    }
  };

  locateToggle = () => { if (geoActive) stopGeo(); else startGeo(); };
  locateButton.disabled = false;

  map.on('load', () => {
    const startEl = document.createElement('div');
    startEl.className = 'track-marker start';
    startEl.textContent = '\u0421';
    const startMarker = new maplibre.Marker({ element: startEl, anchor: 'bottom', subpixelPositioning: true })
      .setLngLat(coords[0] as [number, number]).addTo(map);

    const finishEl = document.createElement('div');
    finishEl.className = 'track-marker finish';
    finishEl.textContent = '\u0424';
    const finishMarker = new maplibre.Marker({ element: finishEl, anchor: 'bottom', subpixelPositioning: true })
      .setLngLat(coords[coords.length - 1] as [number, number]).addTo(map);

    // Рельеф (DEM) догружается уже после 'load': до этого маркер проецируется на
    // высоту 0 и «уезжает» вниз относительно драпированной по рельефу линии.
    // Повторная установка координат заставляет MapLibre пересчитать позицию
    // по актуальным высотам.
    const syncTrackMarkers = () => {
      startMarker.setLngLat(coords[0] as [number, number]);
      finishMarker.setLngLat(coords[coords.length - 1] as [number, number]);
    };
    map.once('idle', syncTrackMarkers);
    map.on('terrain', syncTrackMarkers);

    if (!flyMarker) {
      flyMarker = new maplibre.Marker({ color: OKABE_ITO.orange, subpixelPositioning: true })
        .setLngLat(coords[currentIdx] as [number, number])
        .addTo(map);
    }
    {
      const el = flyMarker.getElement();
      if (el) el.style.display = 'none';
    }

    // Стиль мог загрузиться позже, чем посчитан профиль: дорисовываем окраску по уклону.
    if (elevations.length && dists.length) {
      renderTrackSlope(coords, elevations, dists);
      redrawProfile();
    }
  });
}

function renderTrackSlope(coords: number[][], elevations: number[], dists: number[]) {
  const map = currentMap;
  if (!map || !map.isStyleLoaded()) return;

  type SlopeType = 'ascent' | 'descent' | 'flat';

  if (coords.length < 2 || dists.length !== coords.length) return;

  // Накопительные дистанции между точками GPX (в метрах)
  const distsM = dists.map((km) => km * 1000);
  const totalM = distsM[distsM.length - 1];
  // NaN/Infinity зациклили бы сэмплирование ниже.
  if (!Number.isFinite(totalM) || totalM <= 0) return;

  // Сэмплируем трассу каждые SAMPLE_STEP_M метров с линейной интерполяцией высоты.
  // Последний сэмпл ставим ровно на финиш, иначе окраска обрывается за 0–5 м до конца.
  const sampleCoords: number[][] = [];
  const sampleElevs: number[] = [];
  let segIdx = 0;
  for (let d = 0; ; d += SAMPLE_STEP_M) {
    const at = Math.min(d, totalM);
    while (segIdx < distsM.length - 1 && distsM[segIdx + 1] < at) segIdx++;
    const span = distsM[segIdx + 1] - distsM[segIdx];
    const t = span > 0 ? Math.min(1, Math.max(0, (at - distsM[segIdx]) / span)) : 0;
    const c0 = coords[segIdx], c1 = coords[segIdx + 1] || coords[segIdx];
    sampleCoords.push([c0[0] + (c1[0] - c0[0]) * t, c0[1] + (c1[1] - c0[1]) * t]);
    const nextElev = elevations[segIdx + 1] ?? elevations[segIdx];
    sampleElevs.push(elevations[segIdx] + (nextElev - elevations[segIdx]) * t);
    if (at >= totalM) break;
  }

  // Сглаживаем высоты скользящим средним (окно ±5 сэмплов = 11 точек), чтобы шум GPS не дробил цвета
  const smoothElevs = [...sampleElevs];
  const win = 5;
  for (let i = 0; i < sampleElevs.length; i++) {
    let sum = 0, cnt = 0;
    for (let j = Math.max(0, i - win); j <= Math.min(sampleElevs.length - 1, i + win); j++) {
      sum += sampleElevs[j]; cnt++;
    }
    smoothElevs[i] = sum / cnt;
  }

  // Классифицируем интервалы между сэмплами (SAMPLE_STEP_M метров) по углу наклона и склеиваем соседние одинаковые типы
  const segments: { type: SlopeType; coords: number[][] }[] = [];
  const angleRad = (SLOPE_ANGLE_DEG * Math.PI) / 180;
  for (let i = 0; i < sampleCoords.length - 1; i++) {
    const diff = smoothElevs[i + 1] - smoothElevs[i];
    const distM = haversineKm(sampleCoords[i], sampleCoords[i + 1]) * 1000;
    const angle = Math.atan2(diff, distM || 1);
    let type: SlopeType;
    if (angle > angleRad) type = 'ascent';
    else if (angle < -angleRad) type = 'descent';
    else type = 'flat';

    const last = segments[segments.length - 1];
    if (last && last.type === type) {
      last.coords.push(sampleCoords[i + 1]);
    } else {
      segments.push({ type, coords: [sampleCoords[i], sampleCoords[i + 1]] });
    }
  }

  const typeColors: Record<SlopeType, string> = {
    ascent: OKABE_ITO.vermillion, // подъём — вермильон
    descent: OKABE_ITO.skyBlue,   // спуск — небесно-голубой
    flat: OKABE_ITO.yellow,       // ровный — жёлтый
  };

  for (const [type, color] of Object.entries(typeColors)) {
    const feats = segments
      .filter(s => s.type === type)
      .map(s => ({ type: 'Feature' as const, geometry: { type: 'LineString' as const, coordinates: s.coords } }));

    if (feats.length === 0) continue;

    const sourceId = `track-${type}`;
    const layerId = `track-${type}-line`;
    const geojson = { type: 'FeatureCollection', features: feats } as any;

    if (!map.getSource(sourceId)) {
      map.addSource(sourceId, { type: 'geojson', data: geojson });
    } else {
      (map.getSource(sourceId) as any).setData(geojson);
    }

    if (!map.getLayer(layerId)) {
      map.addLayer({
        id: layerId,
        type: 'line',
        source: sourceId,
        paint: { 'line-color': color, 'line-width': 4 },
      });
    }
  }
}


/** Задаёт высоты профиля и сразу перерисовывает график (не зависит от загрузки карты). */
function showProfile(coords: number[][], trackElevations: number[]) {
  elevations = trackElevations;
  dists = cumulativeDistancesKm(coords);
  profileBase = null;
  updateMarkerStats(true);

  const canvas = document.getElementById('profile') as HTMLCanvasElement | null;
  const note = document.getElementById('profile-note');
  const hasElevations = elevations.length > 0;
  if (canvas) canvas.hidden = !hasElevations;
  if (note) note.hidden = hasElevations;

  redrawProfile();
  // Окраска требует загруженного стиля, поэтому renderTrackSlope сам проверит готовность.
  if (hasElevations) {
    renderTrackSlope(coords, elevations, dists);
  }
}

function renderProfileBase(w: number, h: number): HTMLCanvasElement | null {
  const scale = devicePixelRatio;
  const base = document.createElement('canvas');
  base.width = Math.max(1, Math.round(w * scale));
  base.height = Math.max(1, Math.round(h * scale));
  const ctx = base.getContext('2d');
  if (!ctx) return null;
  ctx.scale(scale, scale);

  const elevationRange = minMax(elevations);
  if (!elevationRange) return null;
  const [miny, maxy] = elevationRange;
  const range = maxy - miny || 1;
  const total = dists[dists.length - 1] ?? 0;

  ctx.fillStyle = '#10251f';
  ctx.fillRect(0, 0, w, h);
  // grid
  ctx.strokeStyle = 'rgba(225, 232, 216, .16)';
  ctx.lineWidth = 1;
  const gridIntervals = Math.max(1, Math.min(4, Math.floor((h - 30) / 28)));
  // На низком профиле (горизонталь телефона) подписи высот не помещаются
  // между линиями сетки и наезжают на плашку текущей точки.
  const drawHeightLabels = h >= 64;
  for (let g = 0; g <= gridIntervals; g++) {
    const fraction = g / gridIntervals;
    const gy = fraction * (h - 30) + 10;
    ctx.beginPath();
    ctx.moveTo(0, gy);
    ctx.lineTo(w, gy);
    ctx.stroke();
    const val = miny + (1 - fraction) * range;
    ctx.fillStyle = '#bdc7b8';
    ctx.font = '10px sans-serif';
    if (drawHeightLabels) ctx.fillText(val.toFixed(0) + ' м', 4, gy - 2);
  }
  // axis X distance
  ctx.fillStyle = '#bdc7b8';
  ctx.font = '10px sans-serif';
  const step = total > 5 ? 1 : total > 2 ? 0.5 : 0.1;
  for (let km = 0; km <= total + 1e-9; km += step) {
    const x = (km / (total || 1)) * w;
    ctx.beginPath();
    ctx.moveTo(x, h);
    ctx.lineTo(x, h - 5);
    ctx.strokeStyle = '#718274';
    ctx.stroke();
    ctx.fillText(km.toFixed(1), x + 2, h - 6);
  }

  // profile line (по расстоянию, как и маркер)
  if (elevations.length > 1) {
    ctx.strokeStyle = OKABE_ITO.yellow;
    ctx.lineWidth = 2;
    ctx.beginPath();
    elevations.forEach((y, i) => {
      const x = (dists[i] / (total || 1)) * w;
      const yy = h - ((y - miny) / range) * (h - 30 ) - 14;
      if (i === 0) ctx.moveTo(x, yy); else ctx.lineTo(x, yy);
    });
    ctx.stroke();
  }

  return base;
}

const kmFormatter = new Intl.NumberFormat('ru-RU', {
  minimumFractionDigits: 3,
  maximumFractionDigits: 3,
});
let lastMarkerStatsAt = 0;

function formatKm(km: number): string {
  return kmFormatter.format(km);
}

/** Обновляет показатели текущей точки в тулбаре (не чаще 10 раз в секунду). */
function updateMarkerStats(force = false) {
  const angleEl = document.getElementById('stat-angle');
  const elevationEl = document.getElementById('stat-elevation');
  const distanceEl = document.getElementById('stat-distance');
  if (!angleEl || !elevationEl || !distanceEl) return;

  const now = performance.now();
  if (!force && now - lastMarkerStatsAt < 100) return;
  lastMarkerStatsAt = now;

  if (!dists.length) {
    angleEl.textContent = '—';
    elevationEl.textContent = '—';
    distanceEl.textContent = '—';
    return;
  }

  const total = dists[dists.length - 1] ?? 0;
  const km = Math.min(Math.max(profileDistanceKm, 0), total);
  distanceEl.textContent = `${formatKm(km)} км`;

  if (!elevations.length) {
    angleEl.textContent = '—';
    elevationEl.textContent = '—';
    return;
  }

  const height = valueAtDistance(dists, elevations, km);
  elevationEl.textContent = height === null ? '—' : `${Math.round(height)} м`;

  const angle = slopeAngleAtDistance(dists, elevations, km);
  if (angle === null) {
    angleEl.textContent = '—';
    return;
  }
  const pct = Math.round(Math.tan(angle * Math.PI / 180) * 100);
  let sign: string;
  if (pct > 0) {
    sign = '+';
  } else if (pct < 0) {
    sign = '-';
  } else {
    sign = '';
  }
  if (pct === 0) {
    angleEl.innerHTML = '<span class="stat-angle-val">0%</span>';
  } else {
    angleEl.innerHTML = `<span class="slope-sign">${sign}</span><span class="stat-angle-val">${Math.abs(pct)}%</span>`;
  }
}

function redrawProfile() {
  if (!elevations.length || !dists.length) return;
  const canvas = document.getElementById('profile') as HTMLCanvasElement | null;
  if (!canvas) return;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;

  const scale = devicePixelRatio;
  const pixelWidth = Math.max(1, Math.round(w * scale));
  const pixelHeight = Math.max(1, Math.round(h * scale));
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    profileBase = null;
  }

  if (!profileBase) profileBase = renderProfileBase(w, h);

  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  if (profileBase) ctx.drawImage(profileBase, 0, 0, w, h);

  const elevationRange = minMax(elevations);
  if (!elevationRange) return;
  const [miny, maxy] = elevationRange;
  const range = maxy - miny || 1;
  const total = dists[dists.length - 1] ?? 0;
  const km = Math.min(Math.max(profileDistanceKm, 0), total);
  const height = valueAtDistance(dists, elevations, km) ?? elevations[0] ?? 0;
  const hx = (km / (total || 1)) * w;
  const hyy = h - ((height - miny) / range) * (h - 30 ) - 14;

  // current position marker
  ctx.fillStyle = '#f3f1e8';
  ctx.beginPath();
  ctx.arc(hx, hyy, 4, 0, Math.PI * 2);
  ctx.fill();
  ctx.font = '600 12px sans-serif';
  const label = Math.round(height) + ' м · ' + formatKm(km) + ' км';
  const labelPadding = 6;
  const labelWidth = ctx.measureText(label).width + labelPadding * 2;
  const labelX = Math.min(Math.max(hx + 6, 4), Math.max(4, w - labelWidth - 4));
  const labelY = Math.max(2, Math.min((hyy - 6 < 12) ? hyy + 2 : hyy - 18, h - 22));
  ctx.fillStyle = 'rgba(7, 20, 16, .92)';
  ctx.fillRect(labelX, labelY, labelWidth, 20);
  ctx.strokeStyle = 'rgba(199, 246, 87, .75)';
  ctx.lineWidth = 1;
  ctx.strokeRect(labelX + .5, labelY + .5, labelWidth - 1, 19);
  ctx.fillStyle = '#ffffff';
  ctx.fillText(label, labelX + labelPadding, labelY + 14);
}


function downloadTrack(file: string) {
  const a = document.createElement('a');
  a.href = new URL(trackFileUrl(file), document.baseURI).href;
  a.download = file;
  a.hidden = true;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/**
 * Признак запуска внутри Android-приложения: MainActivity отдаёт нативный мост
 * KgsTheme и добавляет к User-Agent тег KgsApp/<версия>.
 */
const IS_APK_SHELL =
  typeof (window as Window & { KgsTheme?: unknown }).KgsTheme !== 'undefined' ||
  /KgsApp\//.test(navigator.userAgent) ||
  /KgsTV\//.test(navigator.userAgent);

/**
 * Телевизор, а не смартфон. Один и тот же APK ставится и на ТВ, и на телефон,
 * поэтому мост KgsTheme есть на обоих устройствах. Надёжный признак ТВ —
 * отсутствие тачскрина. Если WebView не отдаёт maxTouchPoints, смотрим тег
 * KgsTV/2.0: MainActivity ставит его только на телевизоре.
 */
const IS_TV_APK =
  IS_APK_SHELL &&
  (typeof navigator.maxTouchPoints === 'number'
    ? navigator.maxTouchPoints === 0
    : /KgsTV\/2\.0/.test(navigator.userAgent));

if (IS_TV_APK) {
  document.documentElement.classList.add('tv');
  installTvMouse();
}

/**
 * Обновления сайта и PWA. Новый service worker ставится в режиме 'prompt' и
 * ждёт, а страницу перезагружаем только в безопасный момент: не на карте,
 * не в «круизе» и не при открытом попапе. В APK проверки отключены — его код
 * обновляется только новым релизом приложения.
 */
const SW_UPDATE_CHECK_MS = 5 * 60 * 1000;
const SW_UPDATE_RETRY_MS = 5 * 1000;
const SW_UPDATE_MIN_GAP_MS = 30 * 1000;

let swRegistration: ServiceWorkerRegistration | null = null;
let applyServiceWorkerUpdate: (() => Promise<void>) | null = null;
let swUpdatePending = false;
let swUpdateApplying = false;
let swUpdateRetryTimer: number | null = null;
let swUpdateCheckTimer: number | null = null;
let swLastCheckAt = 0;

function canReloadForUpdate(): boolean {
  if (document.visibilityState !== 'visible') return false;
  if (document.body.classList.contains('map-open')) return false;
  if (closeActiveDownloadPopup !== null) return false;
  if (document.getElementById('download-popup')) return false;
  return true;
}

function maybeApplyServiceWorkerUpdate() {
  if (!swUpdatePending || swUpdateApplying || !applyServiceWorkerUpdate) return;
  if (!canReloadForUpdate()) return;
  swUpdatePending = false;
  swUpdateApplying = true;
  void applyServiceWorkerUpdate().catch(() => {
    swUpdateApplying = false;
  });
}

function ensureUpdateRetryTimer() {
  if (swUpdateRetryTimer !== null) return;
  swUpdateRetryTimer = window.setInterval(() => {
    if (!swUpdatePending) {
      if (swUpdateRetryTimer !== null) {
        window.clearInterval(swUpdateRetryTimer);
        swUpdateRetryTimer = null;
      }
      return;
    }
    maybeApplyServiceWorkerUpdate();
  }, SW_UPDATE_RETRY_MS);
}

function checkForServiceWorkerUpdate(force = false) {
  if (!swRegistration || IS_TV_APK) return;
  if (document.visibilityState !== 'visible') return;
  if (navigator.onLine === false) return;
  const now = Date.now();
  if (!force && now - swLastCheckAt < SW_UPDATE_MIN_GAP_MS) return;
  swLastCheckAt = now;
  void swRegistration.update().catch(() => {
    // Нет сети — продолжаем работать на версии из кэша.
  });
}

function setupServiceWorkerUpdates() {
  if (IS_TV_APK) {
    // В APK service worker нужен для офлайн-тайлов. После установки нового APK
    // старый кэш надо заменить, иначе WebView продолжит отдавать старые файлы.
    const updateSW = registerSW({
      immediate: true,
      onNeedRefresh() {
        swUpdatePending = true;
        ensureUpdateRetryTimer();
        maybeApplyServiceWorkerUpdate();
      },
    });
    applyServiceWorkerUpdate = () => updateSW(true);
    return;
  }
  const updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      swUpdatePending = true;
      ensureUpdateRetryTimer();
      maybeApplyServiceWorkerUpdate();
    },
    onRegisteredSW(_swUrl, registration) {
      if (!registration || IS_TV_APK) return;
      swRegistration = registration;
      if (swUpdateCheckTimer !== null) window.clearInterval(swUpdateCheckTimer);
      swUpdateCheckTimer = window.setInterval(() => checkForServiceWorkerUpdate(true), SW_UPDATE_CHECK_MS);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        maybeApplyServiceWorkerUpdate();
        checkForServiceWorkerUpdate();
      });
      window.addEventListener('online', () => checkForServiceWorkerUpdate());
    },
    onRegisterError(error) {
      console.error('Service worker registration error:', error);
    },
  });
  applyServiceWorkerUpdate = () => updateSW(true);
}

setupServiceWorkerUpdates();

// Браузерная кнопка «назад»: карта → список трасс → главная. В APK историю
// разбирает MainActivity через window.KgsBack, поэтому там слушатель не нужен.
if (!IS_TV_APK) {
  window.addEventListener('popstate', (event) => {
    const view = (event.state as { kgsView?: string } | null)?.kgsView;
    suppressHistoryPush = true;
    if (document.body.classList.contains('map-open')) {
      void returnToGallery().finally(() => { suppressHistoryPush = false; });
      return;
    }
    if (view === 'routes') showScreen('routes');
    else showScreen('home');
    suppressHistoryPush = false;
  });
}

/**
 * Версия последнего APK-релиза: подтягиваем из GitHub и показываем в попапе.
 * Кэш нужен только для мгновенной отрисовки и чтобы не упираться в лимит
 * анонимного GitHub API (60 запросов в час на IP), поэтому версию всё равно
 * перепроверяем — иначе после публикации нового APK в попапе висел старый номер.
 */
const APK_RELEASE_CACHE_KEY = 'kgsport:apk-release';
const APK_RELEASE_REVALIDATE_MS = 5 * 60 * 1000;
/** Принудительная проверка (открытие попапа) — не чаще раза в полминуты. */
const APK_RELEASE_FORCE_MIN_GAP_MS = 30 * 1000;

interface ApkReleaseCache {
  tag: string;
  /** Коммит kgsport, из которого собран релизный APK (из тела релиза). */
  commit: string;
  /** Когда последний раз спрашивали GitHub (успешно или нет). */
  checkedAt: number;
}

function readApkReleaseCache(): ApkReleaseCache | null {
  try {
    const raw = localStorage.getItem(APK_RELEASE_CACHE_KEY);
    if (!raw) return null;
    const cached = JSON.parse(raw) as Partial<ApkReleaseCache> & { at?: unknown };
    // Пустой tag — запись хранит только время неудачной проверки, чтобы не
    // дёргать GitHub API при каждом открытии попапа.
    const tag = typeof cached.tag === 'string' ? cached.tag : '';
    const commit = typeof cached.commit === 'string' ? cached.commit : '';
    // Раньше в кэше лежало только поле at — время получения версии.
    const checkedAt = typeof cached.checkedAt === 'number'
      ? cached.checkedAt
      : typeof cached.at === 'number' ? cached.at : 0;
    if (!tag && !checkedAt) return null;
    return { tag, commit, checkedAt };
  } catch {
    return null;
  }
}

function writeApkReleaseCache(tag: string, commit: string, checkedAt: number) {
  try {
    localStorage.setItem(APK_RELEASE_CACHE_KEY, JSON.stringify({ tag, commit, checkedAt }));
  } catch {
    // localStorage может быть недоступен — обойдёмся без кэша.
  }
}

/** Отмечает попытку запроса, чтобы ошибка сети или лимит не дёргали API при каждой загрузке. */
function touchApkReleaseCheck(checkedAt: number) {
  const cached = readApkReleaseCache();
  try {
    localStorage.setItem(APK_RELEASE_CACHE_KEY, JSON.stringify({ tag: cached?.tag ?? '', commit: cached?.commit ?? '', checkedAt }));
  } catch {
    // localStorage недоступен — тогда да, спросим GitHub при следующем открытии
  }
}

const initialApkRelease = readApkReleaseCache();
let apkReleaseVersion: string | null = initialApkRelease?.tag || null;
let apkReleaseCommit: string = initialApkRelease?.commit || '';
/** Открытый попап с версией APK: обновляем подпись, когда пришёл свежий тег. */
let apkSubtitleEl: HTMLElement | null = null;
let apkSubtitleText: (() => string) | null = null;
/**
 * Версию подтвердил GitHub в этом запуске. Номер из кэша без ответа не
 * показываем: он мог устареть, а в попапе висел бы старый релиз.
 */
let apkReleaseVerified = false;
/** Запрос версии уже летит: второй не нужен, подпись обновится из первого. */
let apkReleaseFetching = false;
let apkReleaseLastAttemptAt = 0;

function applyApkRelease(tag: string, commit: string) {
  if (!tag) return;
  const changed = tag !== apkReleaseVersion || commit !== apkReleaseCommit;
  const firstVerification = !apkReleaseVerified;
  apkReleaseVersion = tag;
  apkReleaseCommit = commit;
  // Номер версии подтвердил GitHub: только теперь его можно показывать.
  apkReleaseVerified = true;
  // Ссылка могла остаться от уже закрытого попапа — такие не трогаем.
  if (apkSubtitleEl?.isConnected && apkSubtitleText) apkSubtitleEl.textContent = apkSubtitleText();
  // В APK после ответа GitHub перерисовываем плашку обновления. Первое
  // подтверждение важно даже без смены тега: плашка ждёт именно его.
  if (changed || firstVerification) renderInstallHint();
}

function refreshApkRelease(force = false) {
  if (apkReleaseFetching) return;
  const now = Date.now();
  // Пока версия не подтверждена сетью, каждое открытие попапа проверяет её
  // заново: частые повторы ограничивает только защита от параллельных запросов.
  if (force && apkReleaseVerified && now - apkReleaseLastAttemptAt < APK_RELEASE_FORCE_MIN_GAP_MS) return;
  // Свежий кэш экономит запрос, но только когда номер уже подтверждён в этом
  // запуске: иначе подпись и плашка ждали бы ответа до следующего открытия.
  const cached = readApkReleaseCache();
  if (!force && apkReleaseVerified && cached && now - cached.checkedAt < APK_RELEASE_REVALIDATE_MS) return;
  apkReleaseFetching = true;
  apkReleaseLastAttemptAt = now;
  touchApkReleaseCheck(now);
  // no-store: иначе WebView отдаёт ответ из кэша и версия не обновляется.
  void fetch(ANDROID_RELEASES_API, { headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store' })
    .then((res) => (res.ok ? res.json() : null))
    .then((data: { tag_name?: unknown; body?: unknown } | null) => {
      const tag = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
      if (!tag) return;
      const commit = releaseCommitFromBody(typeof data?.body === 'string' ? data.body : '');
      writeApkReleaseCache(tag, commit, now);
      applyApkRelease(tag, commit);
    })
    .catch(() => { /* нет сети — останется версия из кэша */ })
    .finally(() => { apkReleaseFetching = false; });
}

/**
 * Коммит kgsport, из которого собран APK релиза: workflow kgapk пишет его в
 * тело релиза («Rebuilt from web source alekcangp/kgsport@abc1234»). Сравнение
 * с коммитом, вшитым в текущую сборку, точнее номера версии и не требует
 * нативных изменений в оболочке.
 */
function releaseCommitFromBody(body: string): string {
  const match = body.match(/kgsport@([0-9a-f]{7,40})/i);
  return match ? match[1].toLowerCase() : '';
}

/** Версия установленного APK из UA-тега KgsApp/<x.y.z>; KgsTV/2.0 — только маркер APK. */
function installedApkVersion(): string | null {
  const match = navigator.userAgent.match(/KgsApp\/(\d+\.\d+\.\d+)/);
  return match ? normalizeAppVersion(match[1]) : null;
}

function normalizeAppVersion(version: string): string {
  return version.trim().replace(/^v/i, '');
}

/** Равенство коммитов по префиксу: локально git отдаёт короткий SHA, CI — полный. */
function commitsMatch(left: string, right: string): boolean {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  if (!a || !b) return true;
  return a.startsWith(b) || b.startsWith(a);
}

/** Сравнение версий по числовым частям: 2.2.4 новее 2.2, 2.2 равно 2.2.0. */
function isNewerAppVersion(latest: string, current: string): boolean {
  const a = normalizeAppVersion(latest).split('.').map((part) => Number.parseInt(part, 10) || 0);
  const b = normalizeAppVersion(current).split('.').map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

function dismissedApkUpdate(): string {
  try {
    return localStorage.getItem(APK_UPDATE_DISMISSED_KEY) || '';
  } catch {
    return '';
  }
}

function dismissApkUpdate(tag: string) {
  try {
    localStorage.setItem(APK_UPDATE_DISMISSED_KEY, tag);
  } catch {
    // Приватный режим: плашка скроется хотя бы до перезагрузки.
  }
}

/**
 * Новый релиз APK: другой коммит kgsport или более новая версия приложения.
 * Версия нужна для релизов, где изменилась только оболочка APK, а веб-код тот же.
 */
function isApkUpdateAvailable(): boolean {
  if (!apkReleaseVersion || dismissedApkUpdate() === apkReleaseVersion) return false;
  const current = installedApkVersion();
  const versionNewer = current ? isNewerAppVersion(apkReleaseVersion, current) : false;
  if (apkReleaseCommit) {
    return !commitsMatch(__KG_COMMIT__, apkReleaseCommit) || versionNewer;
  }
  return versionNewer;
}

refreshApkRelease();

// В APK приложение может работать днями: перепроверяем релиз по таймеру,
// при возврате в приложение и при появлении сети. refreshApkRelease сам
// пропускает частые запросы и тихо переживает отсутствие интернета.
if (IS_TV_APK) {
  window.setInterval(() => refreshApkRelease(), APK_RELEASE_REVALIDATE_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshApkRelease();
  });
  window.addEventListener('online', () => refreshApkRelease());
}

/** Подпись под заголовком: версия релиза, которую скачивает QR-код. */
function apkReleaseLabel(): string {
  // Номер только после ответа GitHub: без него подпись остаётся без номера.
  return apkReleaseVerified && apkReleaseVersion ? `Android · APK ${apkReleaseVersion}` : 'Android · APK';
}

type QrPopupOptions = {
  eyebrow: string;
  title: string;
  subtitle: string;
  url: string;
  hint: string;
  /** Кнопка скачивания нужна только на сайте, в APK на ТВ — нет. */
  download?: boolean;
  /** Подпись, которую надо обновить, когда подгрузится версия релиза. */
  liveSubtitle?: () => string;
  /** Значок «Поделиться» рядом с адресом сайта; на ТВ его нет. */
  share?: boolean;
};

/** Телефон, с которого открыт сайт: у iPhone и у Android свои шаги установки. */
function detectPhonePlatform(): 'ios' | 'android' | 'other' {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return 'android';
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return 'ios';
  return 'other';
}

type InstallGuide = {
  /** Платформа, для которой собрана инструкция. */
  platform: string;
  intro: string;
  steps: string[];
  note: string;
};

/** Приложение уже установлено (PWA открыта с домашнего экрана). */
function isStandaloneApp(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    window.matchMedia('(display-mode: fullscreen)').matches ||
    window.matchMedia('(display-mode: minimal-ui)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function isInstallHintDismissed(): boolean {
  try {
    return localStorage.getItem(INSTALL_HINT_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function dismissInstallHint() {
  try {
    localStorage.setItem(INSTALL_HINT_DISMISSED_KEY, '1');
  } catch {
    // Приватный режим: подсказка скроется хотя бы до перезагрузки.
  }
}

/**
 * Инструкция для платформы, на которой открыт сайт. На iPhone установка
 * доступна только в Safari, поэтому для остальных браузеров сначала просим
 * открыть сайт в Safari.
 */
function installGuide(): InstallGuide {
  const platform = detectPhonePlatform();
  const ua = navigator.userAgent;
  const note = 'Приложение открывается без адресной строки и всегда остаётся актуальным.';

  if (platform === 'ios') {
    const isSafari = /Safari/i.test(ua) && !/(CriOS|FxiOS|EdgiOS|OPiOS|YaBrowser)/i.test(ua);
    if (!isSafari) {
      return {
        platform: 'IPHONE · БРАУЗЕР',
        intro: 'На iPhone установка доступна только в Safari.',
        steps: [
          'Скопируйте адрес сайта и откройте его в **Safari**.',
          'Нажмите кнопку **«Поделиться»** в нижней панели.',
          'Выберите **«На экран «Домой»»** и нажмите **«Добавить»**.',
        ],
        note,
      };
    }
    return {
      platform: 'IPHONE · SAFARI',
      intro: 'Добавьте сайт на главный экран — он откроется как обычное приложение.',
      steps: [
        'Нажмите кнопку **«Поделиться»** в нижней панели Safari.',
        'Пролистайте меню и выберите **«На экран «Домой»»**.',
        'Нажмите **«Добавить»** — иконка появится на главном экране.',
      ],
      note,
    };
  }

  if (platform === 'android') {
    const isChrome = /Chrome\//i.test(ua) && !/(EdgA|OPR|SamsungBrowser|YaBrowser)/i.test(ua);
    return {
      platform: isChrome ? 'ANDROID · CHROME' : 'ANDROID · БРАУЗЕР',
      intro: 'Добавьте сайт на главный экран — он откроется как обычное приложение.',
      steps: isChrome
        ? [
            'Нажмите меню **⋮** в правом верхнем углу Chrome.',
            'Выберите **«Установить приложение»** или **«Добавить на главный экран»**.',
            'Подтвердите установку.',
          ]
        : [
            'Откройте меню браузера.',
            'Найдите **«Установить приложение»** или **«Добавить на главный экран»**.',
            'Подтвердите установку.',
          ],
      note,
    };
  }

  return {
    platform: 'КОМПЬЮТЕР',
    intro: 'Установка доступна на телефоне или планшете.',
    steps: [
      'Откройте сайт на телефоне.',
      'В меню браузера выберите **«Установить приложение»**.',
      'Подтвердите установку.',
    ],
    note: 'На компьютере сайт работает в обычном браузере.',
  };
}

/** Экранирует текст подсказки и превращает **выделение** в жирный текст. */
function formatStepHtml(text: string): string {
  return escapeHtml(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
}

/**
 * Строка под шапкой главного экрана: в браузере — «Установите веб-приложение»,
 * в APK — «Обновите приложение», когда на GitHub вышел новый релиз.
 * Закрытие запоминается в localStorage (обновление — до следующего релиза).
 */
function renderInstallHint() {
  const host = document.getElementById('install-hint');
  if (!host) return;
  host.innerHTML = '';

  // В APK подсказка об установке не нужна: там бывает только плашка обновления.
  if (IS_APK_SHELL) {
    renderAppUpdateHint(host);
    return;
  }
  if (isStandaloneApp() || isInstallHintDismissed()) return;
  if (detectPhonePlatform() === 'other') return;

  host.innerHTML = `
    <div class="install-hint" role="group" aria-label="Установка веб-приложения">
      <button class="install-hint-main" type="button">
        <span class="install-hint-icon">${uiIcon('install')}</span>
        <span class="install-hint-text">
          <strong>Установите веб-приложение</strong>
          <small>Быстрый доступ с главного экрана</small>
        </span>
        <span class="install-hint-arrow">${uiIcon('northeast')}</span>
      </button>
      <button class="install-hint-close" type="button" aria-label="Скрыть подсказку">
        ${uiIcon('close')}
      </button>
    </div>
  `;

  host.querySelector<HTMLButtonElement>('.install-hint-main')?.addEventListener('click', openInstallPopup);
  host.querySelector<HTMLButtonElement>('.install-hint-close')?.addEventListener('click', () => {
    dismissInstallHint();
    host.innerHTML = '';
  });
}

/**
 * Плашка «Обновите приложение» — только для APK, в том же месте и стиле, что
 * подсказка об установке. Клик скачивает свежий APK (в оболочке ссылку ловит
 * DownloadListener MainActivity), крестик скрывает плашку до следующего релиза.
 */
function renderAppUpdateHint(host: HTMLElement) {
  // Без ответа GitHub номер версии не подтверждён: плашку не показываем,
  // иначе она висит с устаревшим номером из кэша.
  if (!apkReleaseVerified) return;
  if (!apkReleaseVersion || !isApkUpdateAvailable()) return;
  const latest = apkReleaseVersion;

  host.innerHTML = `
    <div class="install-hint" role="group" aria-label="Доступно обновление приложения">
      <button class="install-hint-main" type="button">
        <span class="install-hint-icon">${uiIcon('install')}</span>
        <span class="install-hint-text">
          <strong>Обновите приложение</strong>
          <small>Доступна версия ${escapeHtml(latest)}</small>
        </span>
        <span class="install-hint-arrow">${uiIcon('down')}</span>
      </button>
      <button class="install-hint-close" type="button" aria-label="Скрыть уведомление">
        ${uiIcon('close')}
      </button>
    </div>
  `;

  host.querySelector<HTMLButtonElement>('.install-hint-main')?.addEventListener('click', () => {
    window.location.href = ANDROID_URL;
  });
  host.querySelector<HTMLButtonElement>('.install-hint-close')?.addEventListener('click', () => {
    dismissApkUpdate(latest);
    host.innerHTML = '';
  });
}

/** Попап с инструкцией: шаги для телефона, с которого открыт сайт. */
function openInstallPopup() {
  if (IS_TV_APK) return;
  closeActiveDownloadPopup?.();
  const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const guide = installGuide();

  const steps = guide.steps.map((step, index) => `
    <li class="install-step">
      <span class="install-step-num" aria-hidden="true">${index + 1}</span>
      <p class="install-step-text">${formatStepHtml(step)}</p>
    </li>
  `).join('');

  const overlay = document.createElement('div');
  overlay.id = 'download-popup-overlay';
  overlay.className = 'download-popup-overlay';
  overlay.innerHTML = `
    <section id="download-popup" class="download-popup install-popup" role="dialog" aria-modal="true" aria-labelledby="download-popup-title" aria-describedby="install-popup-lead">
      <button id="download-popup-close" class="download-popup-close" type="button" aria-label="Закрыть окно">
        ${uiIcon('close')}
      </button>
      <span class="install-popup-icon" aria-hidden="true">${uiIcon('install')}</span>
      <span class="download-popup-eyebrow">${escapeHtml(guide.platform)}</span>
      <h2 id="download-popup-title" class="download-popup-title">Установите веб-приложение</h2>
      <p id="install-popup-lead" class="install-popup-lead">${escapeHtml(guide.intro)}</p>
      <ol class="install-steps">${steps}</ol>
      <p class="install-popup-note">${uiIcon('check')}<span>${escapeHtml(guide.note)}</span></p>
      <button id="download-popup-btn" class="download-popup-button" type="button">Понятно</button>
    </section>
  `;

  document.body.appendChild(overlay);
  // Клик, которым открыли попап, не должен сразу его закрыть (TV-мышь
  // иногда присылает двойное событие на одно нажатие).
  const openedAt = Date.now();

  const closeButton = document.getElementById('download-popup-close') as HTMLButtonElement;
  const okButton = document.getElementById('download-popup-btn') as HTMLButtonElement;
  const focusable = [closeButton, okButton];

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closePopup();
      return;
    }
    if (event.key !== 'Tab') return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const closePopup = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKeyDown);
    if (closeActiveDownloadPopup === closePopup) closeActiveDownloadPopup = null;
    if (previouslyFocused?.isConnected) previouslyFocused.focus();
    maybeApplyServiceWorkerUpdate();
  };
  closeActiveDownloadPopup = closePopup;

  closeButton.addEventListener('click', closePopup);
  okButton.addEventListener('click', closePopup);
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay && Date.now() - openedAt > 350) closePopup();
  });
  document.addEventListener('keydown', onKeyDown);
  okButton.focus();
}

/**
 * Навешивает активацию на элемент: клик мыши, касание, Enter/Space.
 * На Android TV мышь иногда не присылает click для div и кнопок с вложенным
 * canvas/video, поэтому ловим и отпускание кнопки (pointerup/mouseup/touchend).
 * Повторные события одного нажатия отсекаются по времени.
 */
function attachActivation(el: HTMLElement, handler: () => void) {
  let pressed = false;
  let startX = 0;
  let startY = 0;
  let lastFired = 0;

  const readPoint = (event: Event): [number, number] | null => {
    const mouse = event as MouseEvent;
    if (typeof mouse.clientX === 'number' && typeof mouse.clientY === 'number') {
      return [mouse.clientX, mouse.clientY];
    }
    const touch = event as TouchEvent;
    const list = touch.changedTouches?.length ? touch.changedTouches : touch.touches;
    if (list && list.length) return [list[0].clientX, list[0].clientY];
    return null;
  };

  const fire = (event: Event) => {
    const now = Date.now();
    if (now - lastFired < 400) return;
    lastFired = now;
    event.preventDefault();
    handler();
  };

  const onDown = (event: Event) => {
    pressed = true;
    const point = readPoint(event);
    startX = point ? point[0] : 0;
    startY = point ? point[1] : 0;
  };

  const onUp = (event: Event) => {
    if (!pressed) return;
    pressed = false;
    const point = readPoint(event);
    // Свайп или прокрутка, начатые на элементе, его не нажимают.
    if (point && (Math.abs(point[0] - startX) > 12 || Math.abs(point[1] - startY) > 12)) return;
    fire(event);
  };

  const onCancel = () => { pressed = false; };

  el.addEventListener('pointerdown', onDown);
  el.addEventListener('mousedown', onDown);
  el.addEventListener('touchstart', onDown, { passive: true });
  el.addEventListener('pointerup', onUp);
  el.addEventListener('mouseup', onUp);
  el.addEventListener('touchend', onUp);
  el.addEventListener('pointercancel', onCancel);
  el.addEventListener('touchcancel', onCancel);
  el.addEventListener('click', fire);
  el.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') fire(event);
  });
}

/** Делает плитку с маленьким QR-кодом кнопкой: по клику открывается крупный код. */
function attachQrTrigger(id: string, onActivate: () => void) {
  const item = document.getElementById(id)?.closest<HTMLElement>('.qr-item');
  if (!item) return;
  const caption = item.querySelector('.qr-caption')?.textContent ?? 'QR-код';
  item.setAttribute('aria-label', `${caption}: открыть QR-код крупнее`);
  attachActivation(item, onActivate);
}

/** Копирует текст в буфер обмена без navigator.clipboard (старые WebView). */
function copyPlainText(text: string): boolean {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
  document.body.appendChild(area);
  area.select();
  let copied = false;
  try { copied = document.execCommand('copy'); } catch { /* буфер недоступен */ }
  area.remove();
  return copied;
}

/** Показывает короткую подсказку вместо подсказки внизу попапа и возвращает прежний текст. */
function flashPopupHint(button: HTMLButtonElement, text: string) {
  const hint = button.closest('.download-popup')?.querySelector<HTMLElement>('.download-popup-hint');
  if (!hint) return;
  hint.dataset.restoreText ??= hint.textContent ?? '';
  hint.textContent = text;
  window.setTimeout(() => {
    if (!hint.isConnected) return;
    hint.textContent = hint.dataset.restoreText ?? '';
    delete hint.dataset.restoreText;
  }, 2500);
}

/**
 * Делится ссылкой: системное окно «Поделиться» из APK или браузера,
 * иначе копирует адрес в буфер обмена.
 */
async function shareSiteLink(url: string, button: HTMLButtonElement) {
  const title = button.getAttribute('title') ?? 'Поделиться';
  // В APK окно «Поделиться» открывает нативная сторона: в WebView своей кнопки нет.
  const bridge = (window as Window & { KgsShare?: { shareLink?: (url: string, title: string) => void } }).KgsShare;
  if (typeof bridge?.shareLink === 'function') {
    bridge.shareLink(url, document.title);
    return;
  }
  if (typeof navigator.share === 'function') {
    try {
      await navigator.share({ url, title: document.title });
      return;
    } catch (error) {
      // Закрытое пользователем окно — не ошибка, копировать не нужно.
      if (error instanceof DOMException && error.name === 'AbortError') return;
    }
  }
  // Копируем после окна «Поделиться»: буфер может быть уже недоступен.
  const copied = copyPlainText(url);
  flashPopupHint(button, copied ? 'Ссылка скопирована' : 'Не удалось скопировать ссылку');
  button.setAttribute('title', copied ? 'Ссылка скопирована' : 'Не удалось поделиться');
  window.setTimeout(() => button.setAttribute('title', title), 2000);
}

/** Попап с крупным QR-кодом: каркас тот же, что у окна скачивания трека. */
function openQrPopup(options: QrPopupOptions) {
  closeActiveDownloadPopup?.();
  const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const overlay = document.createElement('div');
  overlay.id = 'download-popup-overlay';
  overlay.className = 'download-popup-overlay';
  overlay.innerHTML = `
    <section id="download-popup" class="download-popup qr-popup" role="dialog" aria-modal="true" aria-labelledby="download-popup-title">
      <button id="download-popup-close" class="download-popup-close" type="button" aria-label="Закрыть окно">
        ${uiIcon('close')}
      </button>
      <span class="download-popup-eyebrow">${escapeHtml(options.eyebrow)}</span>
      <h2 id="download-popup-title" class="download-popup-title">${escapeHtml(options.title)}</h2>
      <div class="download-popup-meta">
        <p class="download-popup-track">${escapeHtml(options.subtitle)}</p>
        ${options.share && !IS_TV_APK ? `<button id="download-popup-share" class="download-popup-share" type="button" aria-label="Поделиться адресом сайта" title="Поделиться">${uiIcon('share')}</button>` : ''}
      </div>
      <div class="download-popup-qr-frame qr-popup-frame">
        <canvas id="qr-popup-canvas" width="360" height="360" class="download-popup-qr qr-popup-canvas" role="img" aria-label="QR-код: ${escapeHtml(options.subtitle)}"></canvas>
      </div>
      ${options.download ? `<button id="download-popup-btn" class="download-popup-button" type="button">${uiIcon('down')} Загрузить на устройство</button>` : ''}
      <p class="download-popup-hint">${escapeHtml(options.hint)}</p>
    </section>
  `;

  document.body.appendChild(overlay);
  const openedAt = Date.now();

  // Версия релиза приходит из сети уже после отрисовки: запоминаем подпись,
  // чтобы обновить её в открытом попапе, а не ждать повторного открытия.
  if (options.liveSubtitle) {
    apkSubtitleEl = overlay.querySelector<HTMLElement>('.download-popup-track');
    apkSubtitleText = options.liveSubtitle;
  }

  const popupQrCanvas = document.getElementById('qr-popup-canvas') as HTMLCanvasElement | null;
  if (popupQrCanvas) {
    drawQr(popupQrCanvas, options.url, {
      width: 360,
      margin: 3,
      version: 6,
      color: { dark: '#10251f', light: '#ffffff' },
    });
  }

  const closeButton = document.getElementById('download-popup-close') as HTMLButtonElement;
  const downloadButton = document.getElementById('download-popup-btn') as HTMLButtonElement | null;
  const shareButton = document.getElementById('download-popup-share') as HTMLButtonElement | null;
  const focusable = [
    closeButton,
    ...(shareButton ? [shareButton] : []),
    ...(downloadButton ? [downloadButton] : []),
  ];
  const onEsc = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closePopup();
      return;
    }
    if (event.key !== 'Tab') return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  const closePopup = () => {
    overlay.remove();
    document.removeEventListener('keydown', onEsc);
    if (closeActiveDownloadPopup === closePopup) closeActiveDownloadPopup = null;
    if (previouslyFocused?.isConnected) previouslyFocused.focus();
    maybeApplyServiceWorkerUpdate();
  };
  closeActiveDownloadPopup = closePopup;

  closeButton.addEventListener('click', closePopup);
  shareButton?.addEventListener('click', () => { void shareSiteLink(options.url, shareButton); });
  downloadButton?.addEventListener('click', () => {
    window.location.href = options.url;
    closePopup();
  });
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay && Date.now() - openedAt > 350) closePopup();
  });
  document.addEventListener('keydown', onEsc);
  closeButton.focus();
}

function openDownloadPopup(t: Track) {
  // QR скачивания всегда ведёт на публичный сайт, а не на текущий origin (в APK это было бы localhost).
  const downloadUrl = new URL(trackFileUrl(t.file), SITE_URL).href;
  const fileFormat = t.file.toLowerCase().endsWith('.kml') ? 'KML' : 'GPX';
  closeActiveDownloadPopup?.();
  const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const overlay = document.createElement('div');
  overlay.id = 'download-popup-overlay';
  overlay.className = 'download-popup-overlay';
  overlay.innerHTML = `
    <section id="download-popup" class="download-popup" role="dialog" aria-modal="true" aria-labelledby="download-popup-title">
      <button id="download-popup-close" class="download-popup-close" type="button" aria-label="Закрыть окно">
        ${uiIcon('close')}
      </button>
      <span class="download-popup-eyebrow">ФАЙЛ ТРАССЫ</span>
      <h2 id="download-popup-title" class="download-popup-title">Скачать трассу</h2>
      <p class="download-popup-track">${escapeHtml(t.name)}</p>
      <div class="download-popup-qr-frame">
        <canvas id="download-qr" width="200" height="200" class="download-popup-qr" role="img" aria-label="QR-код для скачивания файла трассы (${fileFormat})"></canvas>
      </div>
      ${IS_TV_APK ? '' : `<button id="download-popup-btn" class="download-popup-button" type="button">
        ${uiIcon('down')}
        Скачать на устройство
      </button>`}
      <p class="download-popup-hint">Отсканируйте QR-код камерой телефона</p>
    </section>
  `;

  document.body.appendChild(overlay);
  const openedAt = Date.now();

  // Генерируем QR‑код с абсолютной ссылкой на трек
  QRCode.toCanvas(document.getElementById('download-qr') as HTMLCanvasElement, downloadUrl, {
    width: 200,
    margin: 2,
    color: { dark: '#000000', light: '#ffffff' },
  }, (err) => {
    if (err) console.error('QR code error:', err);
  });

  const closeButton = document.getElementById('download-popup-close') as HTMLButtonElement;
  // На ТВ кнопки нет: скачивание файла увело бы пользователя из приложения.
  const downloadButton = document.getElementById('download-popup-btn') as HTMLButtonElement | null;
  const onEsc = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closePopup();
      return;
    }
    if (event.key !== 'Tab') return;

    const focusable = downloadButton ? [closeButton, downloadButton] : [closeButton];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  const closePopup = () => {
    overlay.remove();
    document.removeEventListener('keydown', onEsc);
    if (closeActiveDownloadPopup === closePopup) closeActiveDownloadPopup = null;
    if (previouslyFocused?.isConnected) previouslyFocused.focus();
    maybeApplyServiceWorkerUpdate();
  };
  closeActiveDownloadPopup = closePopup;

  closeButton.addEventListener('click', closePopup);
  downloadButton?.addEventListener('click', () => {
    downloadTrack(t.file);
    closePopup();
  });
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay && Date.now() - openedAt > 350) closePopup();
  });
  document.addEventListener('keydown', onEsc);
  closeButton.focus();
}


async function parseCoords(file: string, text: string): Promise<number[][]> {
  const { kml, gpx } = await import('@tmcw/togeojson');
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  const gj = /\.gpx$/i.test(file) ? gpx(doc) : kml(doc);
  for (const f of (gj as any).features || []) {
    const coords = lineCoordinates(f.geometry);
    if (coords.length >= 2) return coords.map((c) => [c[0], c[1], c[2] ?? 0]);
  }
  return [];
}

/**
 * Управление с пульта. По умолчанию стрелки в WebView просто прокручивают
 * страницу (из-за этого края уезжали за экран), а на карте не работали вовсе.
 * Здесь стрелки водят фокус по кнопкам, а на сфокусированной карте — панорамируют.
 */
const REMOTE_FOCUSABLE = 'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])';

function remoteFocusables(): HTMLElement[] {
  // Пока открыт попап, стрелки пульта не должны уводить фокус на элементы
  // под оверлеем: ищем только внутри диалога.
  const dialog = document.getElementById('download-popup');
  const root: ParentNode = dialog ?? document;
  return Array.from(root.querySelectorAll<HTMLElement>(REMOTE_FOCUSABLE))
    .filter((element) => element.offsetWidth > 0 || element.offsetHeight > 0);
}

/** Открытый попап перекрывает экран: фон не должен ни скроллиться, ни получать фокус. */
function dialogOpen(): boolean {
  return document.getElementById('download-popup') !== null;
}

function moveRemoteFocus(direction: 'up' | 'down' | 'left' | 'right'): boolean {
  const items = remoteFocusables();
  if (!items.length) return false;

  const active = document.activeElement as HTMLElement | null;
  if (!active || !items.includes(active)) {
    const centerX = window.innerWidth / 2;
    const centerY = window.innerHeight / 2;
    let closest = items[0];
    let closestDistance = Infinity;
    for (const item of items) {
      const rect = item.getBoundingClientRect();
      const distance = Math.abs(rect.left + rect.width / 2 - centerX) + Math.abs(rect.top + rect.height / 2 - centerY);
      if (distance < closestDistance) {
        closestDistance = distance;
        closest = item;
      }
    }
    closest.focus({ preventScroll: true });
    return true;
  }

  const from = active.getBoundingClientRect();
  const fromX = from.left + from.width / 2;
  const fromY = from.top + from.height / 2;
  let best: HTMLElement | null = null;
  let bestScore = Infinity;
  for (const item of items) {
    if (item === active) continue;
    const rect = item.getBoundingClientRect();
    const dx = rect.left + rect.width / 2 - fromX;
    const dy = rect.top + rect.height / 2 - fromY;
    const forward = direction === 'left' ? -dx : direction === 'right' ? dx : direction === 'up' ? -dy : dy;
    const sideways = direction === 'left' || direction === 'right' ? Math.abs(dy) : Math.abs(dx);
    if (forward <= 4) continue;
    const score = forward + sideways * 2;
    if (score < bestScore) {
      bestScore = score;
      best = item;
    }
  }
  if (!best) return false;
  best.focus({ preventScroll: true });
  best.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  return true;
}

function installRemoteNavigation() {
  document.addEventListener('keydown', (event) => {
    if (event.key.indexOf('Arrow') !== 0 || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target as HTMLElement | null;
    // На графике высот у стрелок своя роль — двигать метку.
    if (target && target.closest('#profile')) return;
    const direction = event.key.slice(5).toLowerCase() as 'up' | 'down' | 'left' | 'right';
    const map = currentMap;
    if (!dialogOpen() && map && target && target.id === 'map') {
      event.preventDefault();
      const step = Math.max(48, Math.round(Math.min(window.innerWidth, window.innerHeight) * 0.1));
      const offset: [number, number] =
        direction === 'left' ? [step, 0]
          : direction === 'right' ? [-step, 0]
            : direction === 'up' ? [0, step]
              : [0, -step];
      map.panBy(offset, { duration: 0 });
      return;
    }
    // Иначе гасим прокрутку страницы стрелками и водим фокус по элементам.
    event.preventDefault();
    if (moveRemoteFocus(direction)) return;
    // Фокусу идти некуда — прокручиваем страницу, чтобы пульт не «застревал».
    if (document.body.classList.contains('map-open') || dialogOpen()) return;
    if (direction === 'up' || direction === 'down') {
      const step = Math.round(window.innerHeight * 0.15);
      window.scrollBy({ top: direction === 'down' ? step : -step, behavior: 'smooth' });
    }
  }, true);

  // PageUp/PageDown/Home/End — крупный шаг по странице (если фокус не на графике).
  document.addEventListener('keydown', (event) => {
    const key = event.key;
    if (key !== 'PageDown' && key !== 'PageUp' && key !== 'Home' && key !== 'End') return;
    const target = event.target as HTMLElement | null;
    if (target && target.closest('#profile')) return;
    if (document.body.classList.contains('map-open') || dialogOpen()) return;
    event.preventDefault();
    if (key === 'Home') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    if (key === 'End') {
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
      return;
    }
    const step = Math.round(window.innerHeight * 0.85);
    window.scrollBy({ top: key === 'PageDown' ? step : -step, behavior: 'smooth' });
  });

  // Enter/OK на карте уводит фокус в шапку: дальше стрелки водят по кнопкам.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    // Enter, которым открыли трассу в списке, уже обработан карточкой:
    // без этой проверки он всплывал сюда и сразу переводил фокус на «К трассам».
    if (event.defaultPrevented) return;
    if ((document.activeElement as HTMLElement | null)?.id !== 'map') return;
    const back = document.getElementById('back');
    if (back) {
      event.preventDefault();
      back.focus();
    }
  });
}

async function init() {
  closeActiveDownloadPopup?.();
  document.body.classList.remove('map-open');
  destroyMap();
  elevations = [];
  dists = [];
  profileDistanceKm = 0;
  profileBase = null;
  currentIdx = 0;
  openTrackId = null;
  try {
    const tracks = await loadTracks();
    renderGallery(tracks);
    startSunClock();
    startWeatherClock();
    showScreen('home');
    scheduleTileWarmup(tracks);
  } catch (error) {
    showLoadError(error);
  }
}

installRemoteNavigation();
void init();

