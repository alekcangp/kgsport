/**
 * Лечение «мышь работает только в левой половине экрана» на Android TV.
 *
 * На части TV-приставок системный WebView передаёт в Blink координаты мыши
 * в физических пикселях вместо CSS/DIP. На 1920x1080 с плотностью 2.0 это
 * значит, что клик в правой половине приходит с clientX > innerWidth (960),
 * не попадает ни в один элемент и просто игнорируется. Клики слева при этом
 * тоже смещены, но часто ещё попадают в крупные кнопки/карточки.
 *
 * Определяем проблему по первому же mouse-событию за пределами CSS-вьюпорта
 * и дальше пересчитываем координаты в CSS-пиксели (делим на масштаб экрана):
 * подавляем «сырой» клик и отправляем синтетический клик в элемент, который
 * реально находится под курсором. На исправных WebView (и на телефонах, где
 * IS_TV_APK = false) ничего не меняется.
 */
export function installTvMouseCoordinateFix(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const MOVE_TOLERANCE_PX = 12;
  const FALLBACK_CLICK_DELAY_MS = 90;

  let enabled = false;
  let scale = 1;
  let syntheticDispatch = false;
  let down: { x: number; y: number } | null = null;
  let dragged = false;
  let lastUpWasDrag = false;
  let fallbackTimer: number | null = null;
  let lastSyntheticAt = 0;
  let lastSyntheticX = Number.NaN;
  let lastSyntheticY = Number.NaN;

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
    // Здоровый WebView никогда не присылает клик за пределами вьюпорта.
    if (rawX < width - 0.5 && rawY < height - 0.5) return;
    const nextScale = candidateScale();
    if (!(nextScale > 1.01)) return;
    scale = nextScale;
    enabled = true;
  };

  const correctedPoint = (rawX: number, rawY: number) => {
    if (!enabled) return null;
    const { width, height } = viewportSize();
    const x = rawX / scale;
    const y = rawY / scale;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    if (x < 0 || y < 0 || x > width + 1 || y > height + 1) return null;
    return { x, y };
  };

  const elementAt = (rawX: number, rawY: number) => {
    const point = correctedPoint(rawX, rawY);
    if (!point || typeof document.elementFromPoint !== 'function') return null;
    return { point, target: document.elementFromPoint(point.x, point.y) };
  };

  const clearFallback = () => {
    if (fallbackTimer === null) return;
    window.clearTimeout(fallbackTimer);
    fallbackTimer = null;
  };

  const synthClick = (rawX: number, rawY: number, original: MouseEvent, targetOverride?: Element | null) => {
    if (syntheticDispatch) return;
    const resolved = targetOverride ? { point: correctedPoint(rawX, rawY), target: targetOverride } : elementAt(rawX, rawY);
    if (!resolved || !resolved.point || !resolved.target) return;
    const { point, target } = resolved;
    lastSyntheticAt = Date.now();
    lastSyntheticX = rawX;
    lastSyntheticY = rawY;
    syntheticDispatch = true;
    try {
      const click = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        view: window,
        detail: 1,
        button: 0,
        buttons: 0,
        clientX: point.x,
        clientY: point.y,
        screenX: point.x,
        screenY: point.y,
        ctrlKey: original.ctrlKey,
        shiftKey: original.shiftKey,
        altKey: original.altKey,
        metaKey: original.metaKey,
      });
      target.dispatchEvent(click);
    } catch {
      if (target instanceof HTMLElement) target.click();
    } finally {
      syntheticDispatch = false;
    }
  };

  const wasJustSynthesized = (rawX: number, rawY: number) =>
    Date.now() - lastSyntheticAt < 600 &&
    Math.abs(rawX - lastSyntheticX) <= 2 &&
    Math.abs(rawY - lastSyntheticY) <= 2;

  window.addEventListener('mousemove', (event) => {
    if (syntheticDispatch || !isMouseEvent(event)) return;
    enableIfNeeded(event.clientX, event.clientY);
    if (down && (Math.abs(event.clientX - down.x) > MOVE_TOLERANCE_PX || Math.abs(event.clientY - down.y) > MOVE_TOLERANCE_PX)) {
      dragged = true;
    }
  }, true);

  window.addEventListener('mousedown', (event) => {
    if (syntheticDispatch || !isMouseEvent(event)) return;
    enableIfNeeded(event.clientX, event.clientY);
    down = { x: event.clientX, y: event.clientY };
    dragged = false;
    lastUpWasDrag = false;
  }, true);

  const isClickGesture = (event: MouseEvent) => {
    if (!down || dragged) return false;
    return Math.abs(event.clientX - down.x) <= MOVE_TOLERANCE_PX &&
      Math.abs(event.clientY - down.y) <= MOVE_TOLERANCE_PX;
  };

  window.addEventListener('pointerup', (event) => {
    if (syntheticDispatch || !enabled || !isMouseEvent(event)) return;
    // На TV у элементов (attachActivation) есть свои pointerup/mouseup
    // обработчики. Для клика гасим их, чтобы старый смещённый элемент не
    // сработал раньше перенаправленного клика; drag (сдвиг > допуска) не трогаем.
    if (isClickGesture(event)) event.stopPropagation();
  }, true);

  window.addEventListener('mouseup', (event) => {
    if (syntheticDispatch || !isMouseEvent(event)) return;
    const start = down;
    down = null;
    if (!enabled) return;
    const wasDrag = dragged || !start ||
      Math.abs(event.clientX - start.x) > MOVE_TOLERANCE_PX ||
      Math.abs(event.clientY - start.y) > MOVE_TOLERANCE_PX;
    dragged = false;
    lastUpWasDrag = wasDrag;
    if (wasDrag) return;
    const resolved = elementAt(event.clientX, event.clientY);
    if (!resolved || !resolved.target) return;
    // Гасим сырой mouseup: иначе attachActivation на неправильном элементе
    // успеет открыть/закрыть что-то до того, как придёт исправленный click.
    event.stopPropagation();
    clearFallback();
    const rawX = event.clientX;
    const rawY = event.clientY;
    // Обычно сразу после mouseup браузер шлёт click — его перехватит
    // обработчик ниже. Если старый WebView click не пришлёт, кликнем сами.
    fallbackTimer = window.setTimeout(() => {
      fallbackTimer = null;
      if (!enabled || wasJustSynthesized(rawX, rawY)) return;
      synthClick(rawX, rawY, event);
    }, FALLBACK_CLICK_DELAY_MS);
  }, true);

  window.addEventListener('click', (event) => {
    if (syntheticDispatch || !enabled || !isMouseEvent(event)) return;
    // Программные .click() и активация с пульта/клавиатуры (detail = 0)
    // не являются координатным кликом мыши.
    if (!event.isTrusted || event.detail === 0) return;
    clearFallback();
    const wasDrag = lastUpWasDrag;
    lastUpWasDrag = false;
    const rawX = event.clientX;
    const rawY = event.clientY;
    const resolved = elementAt(rawX, rawY);
    if (!resolved || !resolved.target) return;
    // Всегда заменяем нативный клик синтетическим с исправленными координатами:
    // так не будет двойного срабатывания и MapLibre получит верные clientX/Y.
    event.preventDefault();
    event.stopPropagation();
    if (wasDrag || wasJustSynthesized(rawX, rawY)) return;
    synthClick(rawX, rawY, event, resolved.target);
  }, true);
}
