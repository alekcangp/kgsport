/**
 * Шимы для старого Android WebView (AOSP Android 9 = Chromium 66).
 *
 * Синтаксис бандла понижают esbuild и Babel (современный таргет chrome66
 * задан через modernTargets плагина legacy), но API они не полифилят.
 * Здесь только то, что реально встречается в наших чанках
 * и в maplibre-gl: Object.hasOwn, Array/String.prototype.at, flat/flatMap,
 * replaceAll, Promise.allSettled, Element.replaceChildren.
 *
 * Этот же файл импортируется из scripts/maplibre-worker-entry.mjs, поэтому
 * весь код должен оставаться безопасным внутри Worker: никаких обращений
 * к DOM и window без проверки и без работы с ними на верхнем уровне.
 */
(function () {
  const root: any =
    typeof globalThis !== 'undefined'
      ? globalThis
      : typeof self !== 'undefined'
        ? self
        : typeof window !== 'undefined'
          ? window
          : {};

  if (typeof root.globalThis === 'undefined') {
    try {
      root.globalThis = root;
    } catch {
      // В некоторых движках globalThis только для чтения — не критично.
    }
  }

  if (typeof (Object as any).hasOwn !== 'function') {
    (Object as any).hasOwn = function (target: object, key: PropertyKey) {
      return Object.prototype.hasOwnProperty.call(target, key);
    };
  }

  const arrayProto: any = Array.prototype;
  const stringProto: any = String.prototype;

  if (typeof arrayProto.flat !== 'function') {
    arrayProto.flat = function (this: any[], depth?: number) {
      const levels = typeof depth === 'undefined' ? 1 : Number(depth);
      const out: any[] = [];
      const flatten = (items: any, level: number) => {
        for (let i = 0; i < items.length; i++) {
          if (!(i in items)) continue;
          const value = items[i];
          if (level > 0 && Array.isArray(value)) flatten(value, level - 1);
          else out.push(value);
        }
      };
      flatten(this, levels > 0 ? Math.floor(levels) : 0);
      return out;
    };
  }

  if (typeof arrayProto.flatMap !== 'function') {
    arrayProto.flatMap = function (this: any[], callback: any, thisArg?: any) {
      const out: any[] = [];
      for (let i = 0; i < this.length; i++) {
        if (!(i in this)) continue;
        const value = callback.call(thisArg, this[i], i, this);
        if (Array.isArray(value)) {
          for (let j = 0; j < value.length; j++) out.push(value[j]);
        } else {
          out.push(value);
        }
      }
      return out;
    };
  }

  if (typeof arrayProto.at !== 'function') {
    arrayProto.at = function (this: any[], index: number) {
      const length = this.length >>> 0;
      let i = Math.trunc(Number(index)) || 0;
      if (i < 0) i += length;
      return i < 0 || i >= length ? undefined : this[i];
    };
  }

  if (typeof stringProto.at !== 'function') {
    stringProto.at = function (this: string, index: number) {
      const text = String(this);
      let i = Math.trunc(Number(index)) || 0;
      if (i < 0) i += text.length;
      return i < 0 || i >= text.length ? undefined : text.charAt(i);
    };
  }

  if (typeof stringProto.replaceAll !== 'function') {
    stringProto.replaceAll = function (this: string, search: any, replacement: any) {
      const text = String(this);
      if (search instanceof RegExp) {
        if (!search.global) throw new TypeError('replaceAll must be called with a global RegExp');
        return text.replace(search, replacement);
      }
      const find = String(search);
      if (find === '') return text;
      if (typeof replacement === 'function') {
        let out = '';
        let from = 0;
        let index = text.indexOf(find);
        while (index !== -1) {
          out += text.slice(from, index) + String(replacement(find, index, text));
          from = index + find.length;
          index = text.indexOf(find, from);
        }
        return out + text.slice(from);
      }
      return text.split(find).join(String(replacement));
    };
  }

  if (typeof (Promise as any).allSettled !== 'function') {
    (Promise as any).allSettled = function (items: any) {
      return Promise.all(
        Array.prototype.map.call(items, function (item: any) {
          return Promise.resolve(item).then(
            function (value: any) {
              return { status: 'fulfilled', value };
            },
            function (reason: any) {
              return { status: 'rejected', reason };
            }
          );
        })
      );
    };
  }

  // Chromium < 76 не понимает postMessage(message, {transfer}); maplibre 6
  // передаёт так буферы тайлов, из-за чего воркер падал с «Iterator getter is
  // not callable». Переводим опции в старый формат — массив передачи.
  const patchPostMessage = (proto: any) => {
    const nativePostMessage = proto && proto.postMessage;
    if (typeof nativePostMessage !== 'function') return;
    proto.postMessage = function (this: any, message: any, options: any) {
      if (options && typeof options === 'object' && !Array.isArray(options) && typeof options.transfer !== 'undefined') {
        const transfer = options.transfer;
        if (Array.isArray(transfer) && transfer.length) return nativePostMessage.call(this, message, transfer);
        return nativePostMessage.call(this, message);
      }
      return nativePostMessage.call(this, message, options);
    };
  };
  if (typeof Worker !== 'undefined') patchPostMessage((Worker as any).prototype);
  if (typeof MessagePort !== 'undefined') patchPostMessage((MessagePort as any).prototype);
  // Внутри воркера свой postMessage — на DedicatedWorkerGlobalScope.
  if (typeof window === 'undefined' && typeof (self as any).postMessage === 'function') {
    patchPostMessage(self as any);
  }

  // Element.replaceChildren (Chromium 86+) использует maplibre при сборке контролов.
  if (typeof Element !== 'undefined' && !(Element.prototype as any).replaceChildren) {
    (Element.prototype as any).replaceChildren = function (this: Element, ...nodes: any[]) {
      while (this.firstChild) this.removeChild(this.firstChild);
      const doc = this.ownerDocument;
      const fragment = doc.createDocumentFragment();
      for (const node of nodes) {
        fragment.appendChild(typeof node === 'string' ? doc.createTextNode(node) : node);
      }
      this.appendChild(fragment);
    };
  }

  // Chromium < 84 не умеет flex gap: стили для таких движков лежат в блоке
  // html.legacy в styles.css.
  if (typeof document !== 'undefined' && document.documentElement) {
    const match = /Chrome\/(\d+)/.exec(typeof navigator !== 'undefined' ? navigator.userAgent || '' : '');
    const major = match ? parseInt(match[1], 10) : 0;
    if (major > 0 && major < 84) document.documentElement.className += ' legacy';
  }
})();

export {};
