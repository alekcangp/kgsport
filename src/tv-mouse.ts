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
 * Колесо мыши передаётся так же: KgsMouseWheel.
 */

/** Мост нативной оболочки (kgapk): размер WebView в пикселях. */
type KgsMouseBridge = {
  getViewWidth(): number;
  getViewHeight(): number;
};

type KgsMouseTapWindow = Window & {
  KgsMouseTap?: (viewX: number, viewY: number, button?: number) => void;
  KgsMousePress?: (viewX: number, viewY: number, button?: number) => void;
  KgsMouseEnd?: (viewX: number, viewY: number, button?: number) => void;
  KgsMouseWheel?: (viewX: number, viewY: number, delta?: number) => void;
};

const PRESS_TYPES = ['pointerdown', 'mousedown', 'touchstart'];
const WHEEL_TYPES = ['wheel'];
const WATCHED_TYPES = [...PRESS_TYPES, ...WHEEL_TYPES];

/** Нажатие считается «тем же», если оно было в этой точке недавно. */
const PRESS_MATCH_PX = 8;
const PRESS_MATCH_MS = 2500;

/** Колесо: страница уже получила прокрутку — синтетическую не отправляем. */
const WHEEL_MATCH_MS = 150;

export function installTvMouse(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const candidate = (window as Window & { KgsMouse?: Partial<KgsMouseBridge> }).KgsMouse;
  const bridge: KgsMouseBridge | null =
    candidate &&
    typeof candidate.getViewWidth === 'function' &&
    typeof candidate.getViewHeight === 'function'
      ? (candidate as KgsMouseBridge)
      : null;

  const viewportSize = () => ({
    width: document.documentElement?.clientWidth || window.innerWidth || 0,
    height: document.documentElement?.clientHeight || window.innerHeight || 0,
  });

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

  let lastPressAt = 0;
  let lastPressX = 0;
  let lastPressY = 0;
  let lastPressButton = 0;
  let lastWheelAt = 0;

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
   */
  const tapAt = (rawX: number, rawY: number, rawButton?: number): void => {
    const point = toPagePoint(rawX, rawY);
    if (!point) return;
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
    if (pagePressedAt(cx, cy, button)) return;
    if (!hitTest(cx, cy)) return;
    sendPointer('pointerup', cx, cy, button);
    sendMouse('mouseup', cx, cy, button);
    // Клик — только от левой кнопки.
    if (button === 0) sendMouse('click', cx, cy, button);
  };

  /**
   * Нажатие кнопки мыши из нативного слоя. Если страница не получила
   * нажатие сама, через 80 мс отправляем mousedown в точку под курсором:
   * так карта начинает перетаскивание.
   */
  const pressAt = (rawX: number, rawY: number, rawButton?: number): void => {
    const point = toPagePoint(rawX, rawY);
    if (!point) return;
    const button = normalizeButton(rawButton);
    if (pagePressedAt(point.x, point.y, button)) return;
    if (pendingPressTimer !== null) window.clearTimeout(pendingPressTimer);
    pendingPressX = point.x;
    pendingPressY = point.y;
    pendingPressButton = button;
    pendingPressTimer = window.setTimeout(() => {
      pendingPressTimer = null;
      if (pagePressedAt(pendingPressX, pendingPressY, pendingPressButton)) return;
      sendPointer('pointerdown', pendingPressX, pendingPressY, pendingPressButton);
      sendMouse('mousedown', pendingPressX, pendingPressY, pendingPressButton);
    }, 80);
  };

  /** Отпускание мыши после перетаскивания: без клика. */
  const endAt = (rawX: number, rawY: number, rawButton?: number): void => {
    const point = toPagePoint(rawX, rawY);
    if (!point) return;
    const button = normalizeButton(rawButton);
    if (pendingPressTimer !== null) {
      window.clearTimeout(pendingPressTimer);
      pendingPressTimer = null;
      sendPointer('pointerdown', point.x, point.y, button);
      sendMouse('mousedown', point.x, point.y, button);
    }
    if (pagePressedAt(point.x, point.y, button)) return;
    sendPointer('pointerup', point.x, point.y, button);
    sendMouse('mouseup', point.x, point.y, button);
  };

  /**
   * Колесо мыши из нативного слоя. Страница в правой половине прокрутку
   * не получает, поэтому отправляем wheel сами — карта так делает зум.
   */
  const wheelAt = (rawX: number, rawY: number, rawDelta?: number): void => {
    const point = toPagePoint(rawX, rawY);
    if (!point) return;
    // Native присылает шаг как в Android: вверх — плюс. В DOM наоборот:
    // вверх (зум внутрь) — отрицательная deltaY, поэтому знак меняем.
    const delta = Number(rawDelta);
    const deltaY = Number.isFinite(delta) && delta !== 0 ? -delta : -100;
    // Страница уже прокрутила сама — второй зум не нужен.
    if (Date.now() - lastWheelAt <= WHEEL_MATCH_MS) return;
    const target = hitTest(point.x, point.y);
    if (!target) return;
    const init = {
      ...eventInit(point.x, point.y, 0, 0),
      deltaX: 0,
      deltaY,
      deltaZ: 0,
      deltaMode: 0,
    };
    target.dispatchEvent(new WheelEvent('wheel', init));
  };

  (window as KgsMouseTapWindow).KgsMouseTap = tapAt;
  (window as KgsMouseTapWindow).KgsMousePress = pressAt;
  (window as KgsMouseTapWindow).KgsMouseEnd = endAt;
  (window as KgsMouseTapWindow).KgsMouseWheel = wheelAt;

  const onEvent = (event: Event) => {
    // Синтетические события свои же — запоминать их не нужно.
    if (!event.isTrusted) return;
    if (WHEEL_TYPES.indexOf(event.type) >= 0) {
      lastWheelAt = Date.now();
      return;
    }
    if (PRESS_TYPES.indexOf(event.type) < 0) return;
    const point = readPoint(event);
    if (!point) return;
    const [x, y] = point;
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
  };

  for (const type of WATCHED_TYPES) {
    window.addEventListener(type, onEvent, true);
  }
}
