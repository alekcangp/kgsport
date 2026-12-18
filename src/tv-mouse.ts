/**
 * Временная диагностика мыши на ТВ-APK.
 *
 * Выяснилось, что WebView присылает в страницу правильные CSS-координаты
 * (0…ширина страницы), поэтому координаты здесь больше не пересчитываются.
 * Оверлей показывает последние события из WebView и из нативного слоя
 * (MainActivity, мост KgsMouse), чтобы увидеть, где теряется клик в правой
 * половине экрана. Оверлей убрать после диагностики.
 */

type KgsMouseBridge = {
  getLastDownX(): number;
  getLastDownY(): number;
  getLastDownAgeMs(): number;
  getLastUpX(): number;
  getLastUpY(): number;
  getLastUpAgeMs(): number;
  getLastHoverX(): number;
  getLastHoverY(): number;
  getLastHoverAgeMs(): number;
  getViewWidth(): number;
  getViewHeight(): number;
};

const PRESS_TYPES = ['pointerdown', 'mousedown', 'touchstart'];
const RELEASE_TYPES = ['pointerup', 'mouseup', 'touchend', 'pointercancel', 'touchcancel'];
const CLICK_TYPES = ['click', 'dblclick', 'contextmenu', 'auxclick'];
const MOVE_TYPES = ['pointermove', 'mousemove', 'touchmove'];
const WATCHED_TYPES = [...PRESS_TYPES, ...RELEASE_TYPES, ...CLICK_TYPES, ...MOVE_TYPES];

export function installTvMouseDiagnostics(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const candidate = (window as Window & { KgsMouse?: Partial<KgsMouseBridge> }).KgsMouse;
  const bridge: KgsMouseBridge | null =
    candidate &&
    typeof candidate.getLastDownX === 'function' &&
    typeof candidate.getLastUpX === 'function' &&
    typeof candidate.getLastHoverX === 'function' &&
    typeof candidate.getLastDownAgeMs === 'function'
      ? (candidate as KgsMouseBridge)
      : null;

  const debugEl = document.createElement('div');
  debugEl.id = 'tv-mouse-debug';
  debugEl.style.cssText =
    'position:fixed;left:4px;top:4px;z-index:2147483647;pointer-events:none;' +
    'background:rgba(0,0,0,.78);color:#fff;font:11px/1.25 monospace;' +
    'padding:4px 6px;border-radius:4px;white-space:pre;max-width:94vw;';
  const mountDebug = () => {
    if (document.body && !debugEl.isConnected) document.body.appendChild(debugEl);
  };
  mountDebug();
  if (!debugEl.isConnected) document.addEventListener('DOMContentLoaded', mountDebug, { once: true });

  const viewportSize = () => ({
    width: document.documentElement?.clientWidth || window.innerWidth || 0,
    height: document.documentElement?.clientHeight || window.innerHeight || 0,
  });

  const describeEl = (el: EventTarget | null) => {
    if (!(el instanceof Element)) return String(el);
    const id = el.id ? `#${el.id}` : '';
    const cls = typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
      : '';
    return el.tagName.toLowerCase() + id + cls;
  };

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

  let lastMove = 'нет';
  let lastDown = 'нет';
  let lastUp = 'нет';
  let lastClick = 'нет';
  let rightDown = 0;
  let rightUp = 0;
  let rightClick = 0;

  const formatAge = (ms: number) => {
    if (!Number.isFinite(ms) || ms < 0) return '—';
    return (ms / 1000).toFixed(1) + 'с';
  };

  const nativeAge = (getter: () => number) => {
    try { return formatAge(Number(getter())); } catch { return '?'; }
  };

  const refreshDebug = () => {
    const { width, height } = viewportSize();
    const sw = typeof screen !== 'undefined' ? screen.width : 0;
    const sh = typeof screen !== 'undefined' ? screen.height : 0;
    const lines = [
      `viewport ${width}x${height} dpr ${window.devicePixelRatio} screen ${sw}x${sh}`,
    ];
    if (bridge) {
      try {
        lines.push(`native view ${Math.round(bridge.getViewWidth())}x${Math.round(bridge.getViewHeight())}`);
        lines.push(
          `native down ${Math.round(bridge.getLastDownX())},${Math.round(bridge.getLastDownY())} (${nativeAge(() => bridge.getLastDownAgeMs())})` +
          ` up ${Math.round(bridge.getLastUpX())},${Math.round(bridge.getLastUpY())} (${nativeAge(() => bridge.getLastUpAgeMs())})` +
          ` hover ${Math.round(bridge.getLastHoverX())},${Math.round(bridge.getLastHoverY())} (${nativeAge(() => bridge.getLastHoverAgeMs())})`,
        );
      } catch {
        lines.push('native: ошибка моста');
      }
    } else {
      lines.push('native: нет моста');
    }
    lines.push(`right: down ${rightDown} up ${rightUp} click ${rightClick}`);
    lines.push(`move: ${lastMove}`);
    lines.push(`down: ${lastDown}`);
    lines.push(`up: ${lastUp}`);
    lines.push(`click: ${lastClick}`);
    debugEl.textContent = lines.join('\n');
  };

  let refreshTimer: number | null = null;
  const scheduleRefresh = () => {
    if (refreshTimer !== null) return;
    refreshTimer = window.setTimeout(() => {
      refreshTimer = null;
      refreshDebug();
    }, 120);
  };
  refreshDebug();

  const onEvent = (event: Event) => {
    const type = event.type;
    const point = readPoint(event);
    if (!point) return;
    const x = point[0];
    const y = point[1];
    const { width } = viewportSize();
    const rightHalf = x >= width / 2;
    const line = `${type} ${Math.round(x)},${Math.round(y)} -> ${describeEl(event.target)}${event.isTrusted ? '' : ' (синт)'}`;
    if (MOVE_TYPES.indexOf(type) >= 0) {
      lastMove = line;
    } else if (PRESS_TYPES.indexOf(type) >= 0) {
      lastDown = line;
      if (rightHalf && event.isTrusted) rightDown += 1;
    } else if (RELEASE_TYPES.indexOf(type) >= 0) {
      lastUp = line;
      if (rightHalf && event.isTrusted) rightUp += 1;
    } else if (CLICK_TYPES.indexOf(type) >= 0) {
      lastClick = line;
      if (rightHalf && event.isTrusted) rightClick += 1;
    } else {
      return;
    }
    scheduleRefresh();
  };

  for (const type of WATCHED_TYPES) {
    window.addEventListener(type, onEvent, true);
  }
}
