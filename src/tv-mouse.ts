/**
 * Лечение «мышь работает только в левой половине экрана» на Android TV.
 *
 * На части TV-приставок системный WebView передаёт в Blink координаты мыши
 * в физических пикселях вместо CSS/DIP. На 1920x1080 с плотностью 2.0 это
 * значит, что клик в правой половине приходит с clientX > innerWidth (960),
 * не попадает ни в один элемент и просто игнорируется. Клики слева при этом
 * тоже смещены, но часто ещё попадают в крупные кнопки/карточки.
 *
 * Проблема определяется по первому же событию мыши за пределами CSS-вьюпорта.
 * Дальше:
 *  1) геттеры clientX/clientY у MouseEvent (и наследника PointerEvent)
 *     начинают отдавать координаты, делённые на масштаб экрана. Это чинит
 *     всех, кто читает event.clientX/clientY: MapLibre, график профиля,
 *     attachActivation и обычные обработчики;
 *  2) если WebView ещё и неправильно определяет элемент под курсором,
 *     исходное событие гасится и пересылается заново (с исправленными
 *     координатами) в элемент, который реально находится под курсором.
 *
 * На исправных WebView (и на телефонах, где IS_TV_APK = false) ничего
 * не меняется.
 */

type CoordinateGetter = (this: MouseEvent) => number;

/** Мост нативной оболочки APK (kgapk): перехват мыши на стороне Android. */
type KgsMouseBridge = {
  getLastRawX(): number;
  getLastRawY(): number;
  getViewWidth(): number;
  getViewHeight(): number;
  enableFix(scale: number): void;
  isFixEnabled(): boolean;
};

const HANDLED_TYPES = [
  'pointerdown',
  'pointermove',
  'pointerup',
  'mousedown',
  'mousemove',
  'mouseup',
  'click',
  'dblclick',
] as const;

export function installTvMouseCoordinateFix(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof MouseEvent === 'undefined') return;

  let enabled = false;
  let scale = 1;
  let nativeFixActive = false;
  const syntheticEvents = new WeakSet<Event>();
  const nativeBridgeCandidate = (window as Window & { KgsMouse?: Partial<KgsMouseBridge> }).KgsMouse;
  const nativeBridge: KgsMouseBridge | null =
    nativeBridgeCandidate &&
    typeof nativeBridgeCandidate.getLastRawX === 'function' &&
    typeof nativeBridgeCandidate.getViewWidth === 'function' &&
    typeof nativeBridgeCandidate.enableFix === 'function' &&
    typeof nativeBridgeCandidate.isFixEnabled === 'function'
      ? (nativeBridgeCandidate as KgsMouseBridge)
      : null;
  if (nativeBridge) {
    try { nativeFixActive = !!nativeBridge.isFixEnabled(); } catch { nativeFixActive = false; }
  }

  const findGetter = (prop: 'clientX' | 'clientY'): CoordinateGetter | undefined => {
    let proto: object | null = MouseEvent.prototype;
    while (proto) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, prop);
      if (descriptor?.get) return descriptor.get as CoordinateGetter;
      proto = Object.getPrototypeOf(proto) as object | null;
    }
    return undefined;
  };

  const nativeClientX = findGetter('clientX');
  const nativeClientY = findGetter('clientY');
  if (!nativeClientX || !nativeClientY) return;

  // Перехватываем геттеры координат. Значения считаются исправленными только
  // для доверенных (нативных) событий мыши; синтетические события, включая
  // наши пересланные, уже несут правильные координаты.
  try {
    const descriptor = Object.getOwnPropertyDescriptor(MouseEvent.prototype, 'clientX');
    Object.defineProperty(MouseEvent.prototype, 'clientX', {
      configurable: true,
      enumerable: descriptor?.enumerable ?? true,
      get(this: MouseEvent) {
        const value = nativeClientX.call(this);
        if (!enabled || nativeFixActive || syntheticEvents.has(this) || !this.isTrusted) return value;
        return value / scale;
      },
    });
    const descriptorY = Object.getOwnPropertyDescriptor(MouseEvent.prototype, 'clientY');
    Object.defineProperty(MouseEvent.prototype, 'clientY', {
      configurable: true,
      enumerable: descriptorY?.enumerable ?? true,
      get(this: MouseEvent) {
        const value = nativeClientY.call(this);
        if (!enabled || nativeFixActive || syntheticEvents.has(this) || !this.isTrusted) return value;
        return value / scale;
      },
    });
  } catch {
    // Не получилось переопределить геттеры — ниже всё равно пересылаем
    // события с исправленными координатами, когда элемент под курсором другой.
  }

  const viewportSize = () => ({
    width: document.documentElement?.clientWidth || window.innerWidth || 0,
    height: document.documentElement?.clientHeight || window.innerHeight || 0,
  });

  // В норме devicePixelRatio уже равен масштабу physical/CSS. Если WebView
  // отдаёт в screen.width физические пиксели, учитываем и это отношение.
  const candidateScale = () => {
    const innerWidth = Math.max(1, window.innerWidth || 0);
    const innerHeight = Math.max(1, window.innerHeight || 0);
    const screenWidth = typeof screen !== 'undefined' ? screen.width || 0 : 0;
    const screenHeight = typeof screen !== 'undefined' ? screen.height || 0 : 0;
    return Math.max(window.devicePixelRatio || 1, screenWidth / innerWidth, screenHeight / innerHeight);
  };

  const isMouseEvent = (event: Event): event is MouseEvent => {
    const mouse = event as MouseEvent;
    if (typeof mouse.clientX !== 'number' || typeof mouse.clientY !== 'number') return false;
    const pointerType = (event as PointerEvent).pointerType;
    if (pointerType === 'touch' || pointerType === 'pen') return false;
    const capabilities = (event as MouseEvent & { sourceCapabilities?: { firesTouchEvents?: boolean } }).sourceCapabilities;
    return capabilities?.firesTouchEvents !== true;
  };

  const enableIfNeeded = (rawX: number, rawY: number) => {
    if (enabled) return;
    const { width, height } = viewportSize();
    // Здоровый WebView никогда не присылает событие за пределами вьюпорта.
    if (rawX < width - 0.5 && rawY < height - 0.5) return;
    const nextScale = candidateScale();
    if (!(nextScale > 1.01)) return;
    scale = nextScale;
    enabled = true;
  };

  const resolveTarget = (rawX: number, rawY: number) => {
    const x = rawX / scale;
    const y = rawY / scale;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const { width, height } = viewportSize();
    if (x < 0 || y < 0 || x > width + 1 || y > height + 1) return null;
    if (typeof document.elementFromPoint !== 'function') return null;
    const target = document.elementFromPoint(x, y);
    return target ? { x, y, target } : null;
  };

  const createRetargetedEvent = (event: Event, x: number, y: number): Event | null => {
    const mouse = event as MouseEvent;
    const init: MouseEventInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      detail: mouse.detail || 0,
      screenX: x,
      screenY: y,
      clientX: x,
      clientY: y,
      ctrlKey: mouse.ctrlKey,
      shiftKey: mouse.shiftKey,
      altKey: mouse.altKey,
      metaKey: mouse.metaKey,
      button: mouse.button,
      buttons: mouse.buttons,
    };

    if (event.type.indexOf('pointer') === 0) {
      if (typeof PointerEvent !== 'function') return null;
      const pointer = event as PointerEvent;
      const pointerInit: PointerEventInit = {
        ...init,
        pointerId: pointer.pointerId,
        width: pointer.width,
        height: pointer.height,
        pressure: pointer.pressure,
        tangentialPressure: pointer.tangentialPressure,
        tiltX: pointer.tiltX,
        tiltY: pointer.tiltY,
        twist: pointer.twist,
        pointerType: pointer.pointerType,
        isPrimary: pointer.isPrimary,
      };
      return new PointerEvent(event.type, pointerInit);
    }

    return new MouseEvent(event.type, init);
  };

  // Временная диагностика на ТВ: показывает, какие события и координаты
  // реально приходят из WebView. Убрать после проверки на устройстве.
  /**
   * Определяет баг координат по нативному перехвату: если JS-координата
   * совпадает с физическим пикселем MotionEvent, хотя геометрия WebView
   * требует деления на масштаб, просим нативный слой делить координаты сам.
   */
  const detectNativeFix = (jsX: number): boolean => {
    if (!nativeBridge || nativeFixActive) return false;
    try {
      const rawNativeX = Number(nativeBridge.getLastRawX());
      const viewWidth = Number(nativeBridge.getViewWidth());
      const innerWidth = Math.max(1, window.innerWidth || 0);
      if (!Number.isFinite(rawNativeX) || !(viewWidth > 0) || rawNativeX < 20) return false;
      const geometryScale = viewWidth / innerWidth;
      if (!(geometryScale > 1.01)) return false;
      // На корректном WebView JS-координата примерно в geometryScale раз
      // меньше физической, а на сломанном — совпадает с ней.
      if (Math.abs(jsX - rawNativeX) > 2) return false;
      nativeBridge.enableFix(geometryScale);
      return true;
    } catch {
      return false;
    }
  };

  const debugEl = document.createElement('div');
  debugEl.id = 'tv-mouse-debug';
  debugEl.style.cssText =
    'position:fixed;left:4px;top:4px;z-index:2147483647;pointer-events:none;' +
    'background:rgba(0,0,0,.78);color:#fff;font:11px/1.25 monospace;' +
    'padding:4px 6px;border-radius:4px;white-space:pre;max-width:92vw;';
  const mountDebug = () => {
    if (document.body && !debugEl.isConnected) document.body.appendChild(debugEl);
  };
  mountDebug();
  if (!debugEl.isConnected) document.addEventListener('DOMContentLoaded', mountDebug, { once: true });

  const describeEl = (el: EventTarget | null) => {
    if (!(el instanceof Element)) return String(el);
    const id = el.id ? `#${el.id}` : '';
    const cls = typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
      : '';
    return el.tagName.toLowerCase() + id + cls;
  };

  let lastDebug = 'нет событий';
  let lastRight = 'нет событий в правой половине';
  let maxRawX = 0;
  let maxRawY = 0;
  let mouseCount = 0;

  const refreshDebug = () => {
    const { width, height } = viewportSize();
    const sw = typeof screen !== 'undefined' ? screen.width : 0;
    const sh = typeof screen !== 'undefined' ? screen.height : 0;
    let nativeDebug = 'no bridge';
    if (nativeBridge) {
      try {
        nativeDebug = `${nativeFixActive ? 'fix on' : 'present'} view ${Math.round(nativeBridge.getViewWidth())}x${Math.round(nativeBridge.getViewHeight())}`;
      } catch { nativeDebug = 'bridge error'; }
    }
    debugEl.textContent = [
      `viewport ${width}x${height} dpr ${window.devicePixelRatio} screen ${sw}x${sh}`,
      `enabled ${enabled} scale ${scale} native ${nativeDebug}`,
      `events ${mouseCount} maxRaw ${Math.round(maxRawX)}x${Math.round(maxRawY)}`,
      `last: ${lastDebug}`,
      `right: ${lastRight}`,
    ].join('\n');
  };
  refreshDebug();

  const handleEvent = (event: Event) => {
    if (syntheticEvents.has(event)) return;
    // Нативный слой уже масштабирует события: собственный фикс выключаем.
    if (nativeBridge && !nativeFixActive) {
      try {
        if (nativeBridge.isFixEnabled()) {
          nativeFixActive = true;
          enabled = false;
          scale = 1;
        }
      } catch { /* мост недоступен */ }
    }
    const probe = event as MouseEvent;
    if (typeof probe.clientX !== 'number' || typeof probe.clientY !== 'number') return;

    const rawX = nativeClientX.call(probe);
    const rawY = nativeClientY.call(probe);
    const { width, height } = viewportSize();
    if (
      probe.isTrusted &&
      !nativeFixActive &&
      (event.type === 'pointerdown' || event.type === 'mousedown') &&
      detectNativeFix(rawX)
    ) {
      // Нативный слой начнёт делить координаты со следующего события, а это
      // чиним своим фиксом целиком (пересчёт координат + пересылка цели).
      let viewWidth: number;
      try { viewWidth = Number(nativeBridge?.getViewWidth() ?? 0); } catch { viewWidth = 0; }
      const nextScale = viewWidth > 0 ? viewWidth / Math.max(1, window.innerWidth || 0) : 1;
      nativeFixActive = true;
      scale = nextScale;
      enabled = nextScale > 1.01;
    }
    if (probe.isTrusted) {
      mouseCount += 1;
      maxRawX = Math.max(maxRawX, rawX);
      maxRawY = Math.max(maxRawY, rawY);
      lastDebug = `${event.type} raw ${Math.round(rawX)},${Math.round(rawY)} target ${describeEl(event.target)}`;
      if (rawX >= width - 0.5 || rawY >= height - 0.5) {
        const fixed = resolveTarget(rawX, rawY);
        lastRight = `${event.type} raw ${Math.round(rawX)},${Math.round(rawY)} -> ${
          fixed ? `${Math.round(fixed.x)},${Math.round(fixed.y)} target ${describeEl(fixed.target)}` : 'нет цели'
        }`;
      }
      refreshDebug();
    }

    if (!isMouseEvent(event)) return;
    if (nativeFixActive && !enabled) return;

    if (!enabled) {
      enableIfNeeded(rawX, rawY);
      if (!enabled) return;
    }

    const resolved = resolveTarget(rawX, rawY);
    if (!resolved || resolved.target === event.target) return;

    const clone = createRetargetedEvent(event, resolved.x, resolved.y);
    if (!clone) return;

    // Элемент под курсором определён неверно: гасим исходное событие, чтобы
    // оно не сработало на чужом элементе, и отправляем копию в правильный.
    event.stopImmediatePropagation();
    if (event.cancelable) event.preventDefault();
    syntheticEvents.add(clone);
    resolved.target.dispatchEvent(clone);
  };

  for (const type of HANDLED_TYPES) {
    window.addEventListener(type, handleEvent, true);
  }
}
