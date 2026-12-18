/**
 * Мышь на ТВ-APK.
 *
 * На этом ТВ WebView присылает в страницу правильные координаты наведения
 * (курсор доходит до правого края, mousemove попадает в нужный элемент), но
 * нажатие в правой половине приходит с неверными координатами — страница
 * получает клик не туда. Поэтому:
 *  1) нативный слой (MainActivity) по отпусканию кнопки мыши передаёт сюда
 *     точку клика в пикселях WebView через window.KgsMouseTap;
 *  2) если страница уже получила нажатие в этой же точке, ничего не делаем;
 *  3) если нажатие пришло в другую точку (или не пришло), отправляем click
 *     в элемент, который реально лежит под курсором.
 *
 * Оверлей оставлен временно для проверки на устройстве.
 */

/** Мост нативной оболочки (kgapk): координаты последних событий мыши. */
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

type KgsMouseTapWindow = Window & {
  KgsMouseTap?: (viewX: number, viewY: number, button?: number) => string;
  KgsMousePress?: (viewX: number, viewY: number, button?: number) => string;
  KgsMouseEnd?: (viewX: number, viewY: number, button?: number) => string;
  KgsMouseWheel?: (viewX: number, viewY: number, delta?: number) => string;
};

const PRESS_TYPES = ['pointerdown', 'mousedown', 'touchstart'];
const RELEASE_TYPES = ['pointerup', 'mouseup', 'touchend', 'pointercancel', 'touchcancel'];
const CLICK_TYPES = ['click', 'dblclick', 'contextmenu', 'auxclick'];
const MOVE_TYPES = ['pointermove', 'mousemove', 'touchmove'];
const WHEEL_TYPES = ['wheel'];
const WATCHED_TYPES = [
  ...PRESS_TYPES,
  ...RELEASE_TYPES,
  ...CLICK_TYPES,
  ...MOVE_TYPES,
  ...WHEEL_TYPES,
];

/** Нажатие считается «тем же», если оно было в этой точке недавно. */
const PRESS_MATCH_PX = 8;
const PRESS_MATCH_MS = 2500;

/** Колесо: страница уже получила прокрутку — синтетическую не отправляем. */
const WHEEL_MATCH_MS = 150;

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
  let lastTap = 'нет';
  let rightDown = 0;
  let rightUp = 0;
  let rightClick = 0;
  let syntheticTaps = 0;
  let lastPressAt = 0;
  let lastPressX = 0;
  let lastPressY = 0;
  let lastPressButton = 0;
  let lastWheel = 'нет';
  let lastWheelAt = 0;
  let syntheticWheels = 0;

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
    lines.push(`tap: ${lastTap} (${syntheticTaps})`);
    lines.push(`wheel: ${lastWheel} (${syntheticWheels})`);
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

  /** Пиксели WebView -> CSS-пиксели страницы. */
  const toPagePoint = (rawX: number, rawY: number): { x: number; y: number } | null => {
    const rawViewX = Number(rawX);
    const rawViewY = Number(rawY);
    if (!Number.isFinite(rawViewX) || !Number.isFinite(rawViewY)) return null;
    const { width, height } = viewportSize();
    if (!(width > 0) || !(height > 0)) return null;
    let nativeWidth = 0;
    let nativeHeight = 0;
    if (bridge) {
      try {
        nativeWidth = Number(bridge.getViewWidth());
        nativeHeight = Number(bridge.getViewHeight());
      } catch {
        nativeWidth = 0;
        nativeHeight = 0;
      }
    }
    const ratioX = nativeWidth > 0 ? width / nativeWidth : 1 / (window.devicePixelRatio || 1);
    const ratioY = nativeHeight > 0 ? height / nativeHeight : 1 / (window.devicePixelRatio || 1);
    return {
      x: Math.min(width - 1, Math.max(0, rawViewX * ratioX)),
      y: Math.min(height - 1, Math.max(0, rawViewY * ratioY)),
    };
  };

  /** Страница уже получила нажатие этой кнопкой в этой точке сама. */
  const pagePressedAt = (x: number, y: number, button: number): boolean =>
    lastPressButton === button &&
    Date.now() - lastPressAt <= PRESS_MATCH_MS &&
    Math.abs(x - lastPressX) <= PRESS_MATCH_PX &&
    Math.abs(y - lastPressY) <= PRESS_MATCH_PX;

  /** Кнопка мыши в терминах DOM: 0 — левая, 1 — средняя, 2 — правая. */
  const normalizeButton = (value: number | undefined): number => {
    const button = Number(value);
    if (!Number.isFinite(button)) return 0;
    return button === 1 || button === 2 ? Math.trunc(button) : 0;
  };

  /** Маска нажатых кнопок в терминах DOM: левая 1, правая 2, средняя 4. */
  const buttonsMask = (button: number): number => (button === 2 ? 2 : button === 1 ? 4 : 1);

  const hitTest = (x: number, y: number): Element | null => {
    if (typeof document.elementFromPoint !== 'function') return null;
    return document.elementFromPoint(x, y);
  };

  const eventInit = (x: number, y: number, button: number, buttons: number) => ({
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    button,
    buttons,
  });

  /** mousedown/mouseup/click — для кнопок, карты и ссылок. */
  const sendMouse = (
    type: 'mousedown' | 'mouseup' | 'click',
    x: number,
    y: number,
    button: number,
  ): Element | null => {
    const target = hitTest(x, y);
    if (!target) return null;
    const buttons = type === 'mousedown' ? buttonsMask(button) : 0;
    target.dispatchEvent(new MouseEvent(type, eventInit(x, y, button, buttons)));
    return target;
  };

  /** pointerdown/pointerup — график высот слушает только pointer-события. */
  const sendPointer = (
    type: 'pointerdown' | 'pointerup',
    x: number,
    y: number,
    button: number,
  ) => {
    const target = hitTest(x, y);
    if (!target) return;
    const buttons = type === 'pointerdown' ? buttonsMask(button) : 0;
    target.dispatchEvent(new PointerEvent(type, {
      ...eventInit(x, y, button, buttons),
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    }));
  };

  /** Отложенное нажатие: карте оно нужно, чтобы начать перетаскивание. */
  let pendingPressTimer: number | null = null;
  let pendingPressX = 0;
  let pendingPressY = 0;
  let pendingPressButton = 0;

  /**
   * Клик из нативного слоя: нативный слой знает реальную точку нажатия.
   * Возвращает короткий статус для отладки.
   */
  const tapAt = (rawX: number, rawY: number, rawButton?: number): string => {
    const point = toPagePoint(rawX, rawY);
    if (!point) return 'bad';
    const button = normalizeButton(rawButton);
    const cx = point.x;
    const cy = point.y;
    if (pendingPressTimer !== null) {
      window.clearTimeout(pendingPressTimer);
      pendingPressTimer = null;
      sendPointer('pointerdown', cx, cy, button);
      sendMouse('mousedown', cx, cy, button);
    }
    // Страница уже получила нажатие этой кнопкой в этой точке — не дублируем.
    if (pagePressedAt(cx, cy, button)) {
      lastTap = `свой ${Math.round(cx)},${Math.round(cy)}`;
      scheduleRefresh();
      return 'own';
    }
    if (!hitTest(cx, cy)) {
      lastTap = `пусто ${Math.round(cx)},${Math.round(cy)}`;
      scheduleRefresh();
      return 'empty';
    }
    sendPointer('pointerup', cx, cy, button);
    const target = sendMouse('mouseup', cx, cy, button);
    // Клик — только от левой кнопки.
    if (button === 0) sendMouse('click', cx, cy, button);
    syntheticTaps += 1;
    const suffix = button === 0 ? '' : ` кн.${button}`;
    lastTap = `синт ${Math.round(cx)},${Math.round(cy)}${suffix} -> ${describeEl(target)}`;
    scheduleRefresh();
    return 'click';
  };

  /**
   * Нажатие кнопки мыши из нативного слоя. Если страница не получила
   * нажатие сама, через 80 мс отправляем mousedown в точку под курсором:
   * так карта начинает перетаскивание.
   */
  const pressAt = (rawX: number, rawY: number, rawButton?: number): string => {
    const point = toPagePoint(rawX, rawY);
    if (!point) return 'bad';
    const button = normalizeButton(rawButton);
    if (pagePressedAt(point.x, point.y, button)) {
      lastTap = `свой ${Math.round(point.x)},${Math.round(point.y)}`;
      scheduleRefresh();
      return 'own';
    }
    if (pendingPressTimer !== null) window.clearTimeout(pendingPressTimer);
    pendingPressX = point.x;
    pendingPressY = point.y;
    pendingPressButton = button;
    pendingPressTimer = window.setTimeout(() => {
      pendingPressTimer = null;
      if (pagePressedAt(pendingPressX, pendingPressY, pendingPressButton)) return;
      sendPointer('pointerdown', pendingPressX, pendingPressY, pendingPressButton);
      const target = sendMouse('mousedown', pendingPressX, pendingPressY, pendingPressButton);
      if (!target) return;
      lastTap = `нажатие ${Math.round(pendingPressX)},${Math.round(pendingPressY)} -> ${describeEl(target)}`;
      scheduleRefresh();
    }, 80);
    lastTap = `нажатие ждёт ${Math.round(point.x)},${Math.round(point.y)}`;
    scheduleRefresh();
    return 'wait';
  };

  /** Отпускание мыши после перетаскивания: без клика. */
  const endAt = (rawX: number, rawY: number, rawButton?: number): string => {
    const point = toPagePoint(rawX, rawY);
    if (!point) return 'bad';
    const button = normalizeButton(rawButton);
    if (pendingPressTimer !== null) {
      window.clearTimeout(pendingPressTimer);
      pendingPressTimer = null;
      sendPointer('pointerdown', point.x, point.y, button);
      sendMouse('mousedown', point.x, point.y, button);
    }
    if (pagePressedAt(point.x, point.y, button)) return 'own';
    sendPointer('pointerup', point.x, point.y, button);
    const target = sendMouse('mouseup', point.x, point.y, button);
    if (!target) return 'empty';
    lastTap = `конец ${Math.round(point.x)},${Math.round(point.y)}`;
    scheduleRefresh();
    return 'up';
  };

  /**
   * Колесо мыши из нативного слоя. Страница в правой половине прокрутку
   * не получает, поэтому отправляем wheel сами — карта так делает зум.
   */
  const wheelAt = (rawX: number, rawY: number, rawDelta?: number): string => {
    const point = toPagePoint(rawX, rawY);
    if (!point) return 'bad';
    const delta = Number(rawDelta);
    const deltaY = Number.isFinite(delta) && delta !== 0 ? delta : -100;
    // Страница уже прокрутила сама — второй зум не нужен.
    if (Date.now() - lastWheelAt <= WHEEL_MATCH_MS) return 'own';
    const target = hitTest(point.x, point.y);
    if (!target) return 'empty';
    const init = {
      ...eventInit(point.x, point.y, 0, 0),
      deltaX: 0,
      deltaY,
      deltaZ: 0,
      deltaMode: 0,
    };
    target.dispatchEvent(new WheelEvent('wheel', init));
    syntheticWheels += 1;
    lastWheel = `синт ${Math.round(point.x)},${Math.round(point.y)} ${Math.round(deltaY)} -> ${describeEl(target)}`;
    scheduleRefresh();
    return 'wheel';
  };

  (window as KgsMouseTapWindow).KgsMouseTap = tapAt;
  (window as KgsMouseTapWindow).KgsMousePress = pressAt;
  (window as KgsMouseTapWindow).KgsMouseEnd = endAt;
  (window as KgsMouseTapWindow).KgsMouseWheel = wheelAt;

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
      if (event.isTrusted) {
        lastPressAt = Date.now();
        lastPressX = x;
        lastPressY = y;
        lastPressButton = normalizeButton((event as MouseEvent).button);
        // Страница сама получила нажатие в этой точке — синтетическое не нужно.
        if (
          pendingPressTimer !== null &&
          Math.abs(x - pendingPressX) <= PRESS_MATCH_PX &&
          Math.abs(y - pendingPressY) <= PRESS_MATCH_PX
        ) {
          window.clearTimeout(pendingPressTimer);
          pendingPressTimer = null;
        }
        if (rightHalf) rightDown += 1;
      }
    } else if (RELEASE_TYPES.indexOf(type) >= 0) {
      lastUp = line;
      if (rightHalf && event.isTrusted) rightUp += 1;
    } else if (WHEEL_TYPES.indexOf(type) >= 0) {
      lastWheel = line;
      if (event.isTrusted) lastWheelAt = Date.now();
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
