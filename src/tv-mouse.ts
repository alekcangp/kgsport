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
  const syntheticEvents = new WeakSet<Event>();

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
        if (!enabled || syntheticEvents.has(this) || !this.isTrusted) return value;
        return value / scale;
      },
    });
    const descriptorY = Object.getOwnPropertyDescriptor(MouseEvent.prototype, 'clientY');
    Object.defineProperty(MouseEvent.prototype, 'clientY', {
      configurable: true,
      enumerable: descriptorY?.enumerable ?? true,
      get(this: MouseEvent) {
        const value = nativeClientY.call(this);
        if (!enabled || syntheticEvents.has(this) || !this.isTrusted) return value;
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

  const handleEvent = (event: Event) => {
    if (syntheticEvents.has(event) || !isMouseEvent(event)) return;

    const rawX = nativeClientX.call(event);
    const rawY = nativeClientY.call(event);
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
