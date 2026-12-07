import { parseHTML } from 'linkedom';

export type DomTestEnv = {
  window: Window & typeof globalThis;
  document: Document;
  container: HTMLDivElement;
  flushRaf: () => void;
  cleanup: () => void;
};

const dom = parseHTML(
  '<!doctype html><html><body><div id="app"></div></body></html>',
);
const win = dom.window as unknown as Window & typeof globalThis;
const doc = dom.document as unknown as Document;

function resolveSubclassGetter<T>(
  baseProto: object,
  prop: string,
): (this: Node) => T | null {
  return function (this: Node): T | null {
    let curr: object | null = Object.getPrototypeOf(this);
    while (curr && curr !== baseProto) {
      const desc = Object.getOwnPropertyDescriptor(curr, prop);
      if (desc?.get) {
        return desc.get.call(this) as T | null;
      }
      curr = Object.getPrototypeOf(curr);
    }
    return null;
  };
}

for (const prop of ['firstChild', 'nextSibling'] as const) {
  Object.defineProperty(dom.Node.prototype, prop, {
    configurable: true,
    get: resolveSubclassGetter<ChildNode>(dom.Node.prototype, prop),
  });
}

const eventTargetProto = Object.getPrototypeOf(dom.Node.prototype) as {
  addEventListener: EventTarget['addEventListener'];
  removeEventListener: EventTarget['removeEventListener'];
};
const rawAddEventListener = eventTargetProto.addEventListener;
const rawRemoveEventListener = eventTargetProto.removeEventListener;
const boundListenerMap = new WeakMap<
  EventTarget,
  WeakMap<
    EventListenerOrEventListenerObject,
    EventListenerOrEventListenerObject
  >
>();

eventTargetProto.addEventListener = function addEventListener(
  this: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject | null,
  options?: boolean | AddEventListenerOptions,
) {
  if (!listener) return;
  let perTarget = boundListenerMap.get(this);
  if (!perTarget) {
    perTarget = new WeakMap();
    boundListenerMap.set(this, perTarget);
  }
  let wrapped = perTarget.get(listener);
  if (!wrapped) {
    wrapped =
      typeof listener === 'function'
        ? (event: Event) => listener.call(this, event)
        : listener;
    perTarget.set(listener, wrapped);
  }
  rawAddEventListener.call(this, type, wrapped, options);
};

eventTargetProto.removeEventListener = function removeEventListener(
  this: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject | null,
  options?: boolean | EventListenerOptions,
) {
  if (!listener) return;
  const wrapped = boundListenerMap.get(this)?.get(listener) ?? listener;
  rawRemoveEventListener.call(this, type, wrapped, options);
};

const focusState: { current: Element | null } = { current: doc.body };
Object.defineProperty(doc, 'activeElement', {
  configurable: true,
  get: () => focusState.current,
});
Object.defineProperty(doc, 'visibilityState', {
  configurable: true,
  get: () => 'hidden',
});

const proto = dom.HTMLElement.prototype as unknown as HTMLElement;
proto.focus = function focus(this: HTMLElement) {
  if ((this as unknown as { disabled?: boolean }).disabled) return;
  if (!this.isConnected) return;
  focusState.current = this;
};
proto.blur = function blur(this: HTMLElement) {
  if (focusState.current === this) focusState.current = doc.body;
};
proto.click = function click(this: HTMLElement) {
  if ((this as unknown as { disabled?: boolean }).disabled) return;
  const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
  const notCancelled = this.dispatchEvent(ev);
  if (
    notCancelled &&
    this.localName === 'button' &&
    (this.getAttribute('type') ?? 'submit') === 'submit'
  ) {
    const form = this.closest('form');
    form?.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
  }
};
if (!dom.Element.prototype.getClientRects) {
  dom.Element.prototype.getClientRects = function getClientRects(
    this: Element,
  ) {
    if (!this.isConnected) return [] as unknown as DOMRectList;
    return [{ width: 100, height: 24 }] as unknown as DOMRectList;
  };
}
dom.Element.prototype.animate = () => {
  let cancelled = false;
  let onfinishHandler: ((ev: AnimationPlaybackEvent) => unknown) | null = null;
  return {
    cancel: () => {
      cancelled = true;
    },
    finish: () => {
      if (!cancelled) {
        onfinishHandler?.(new Event('finish') as AnimationPlaybackEvent);
      }
    },
    get onfinish() {
      return onfinishHandler;
    },
    set onfinish(cb: ((ev: AnimationPlaybackEvent) => unknown) | null) {
      onfinishHandler = cb;
      if (cb && !cancelled) {
        cb(new Event('finish') as AnimationPlaybackEvent);
      }
    },
    finished: Promise.resolve(),
  } as unknown as Animation;
};

let rafNextId = 1;
const rafQueue = new Map<number, FrameRequestCallback>();
const requestAnimationFrame = (cb: FrameRequestCallback): number => {
  const id = rafNextId++;
  rafQueue.set(id, cb);
  return id;
};
const cancelAnimationFrame = (id: number): void => {
  rafQueue.delete(id);
};
const flushRaf = () => {
  const pending = [...rafQueue.entries()];
  rafQueue.clear();
  for (const [, cb] of pending) {
    cb(Date.now());
  }
};

const matchMedia = (query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => undefined,
  removeListener: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  dispatchEvent: () => false,
});

const getComputedStyle = () =>
  ({
    opacity: '1',
    transform: 'none',
    getPropertyValue: () => '',
  }) as unknown as CSSStyleDeclaration;

const defaultLocation = new URL('http://localhost/') as unknown as Location;
const defaultHistory = {
  length: 1,
  state: null,
  scrollRestoration: 'auto' as ScrollRestoration,
  pushState: () => undefined,
  replaceState: () => undefined,
  back: () => undefined,
  forward: () => undefined,
  go: () => undefined,
} as unknown as History;

Object.assign(win, {
  location: defaultLocation,
  history: defaultHistory,
  requestAnimationFrame,
  cancelAnimationFrame,
  matchMedia,
  getComputedStyle,
});

const overrides: Record<string, unknown> = {
  window: win,
  document: doc,
  location: defaultLocation,
  history: defaultHistory,
  navigator: {
    userAgent: 'Linkedom',
    onLine: true,
  },
  Node: dom.Node,
  Element: dom.Element,
  customElements: win.customElements,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement ?? dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement ?? dom.HTMLElement,
  HTMLFieldSetElement: dom.HTMLFieldSetElement ?? dom.HTMLElement,
  HTMLFormElement: dom.HTMLFormElement ?? dom.HTMLElement,
  HTMLDialogElement: dom.HTMLDialogElement ?? dom.HTMLElement,
  HTMLMediaElement:
    (dom as unknown as { HTMLMediaElement?: unknown }).HTMLMediaElement ??
    dom.HTMLElement,
  HTMLSelectElement: dom.HTMLSelectElement ?? dom.HTMLElement,
  HTMLOptionElement: dom.HTMLOptionElement ?? dom.HTMLElement,
  HTMLTextAreaElement: dom.HTMLTextAreaElement ?? dom.HTMLElement,
  HTMLDetailsElement:
    (dom as unknown as { HTMLDetailsElement?: unknown }).HTMLDetailsElement ??
    dom.HTMLElement,
  SVGElement: dom.SVGElement ?? dom.Element,
  Text: dom.Text,
  Comment: dom.Comment,
  DocumentFragment: dom.DocumentFragment,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  KeyboardEvent:
    dom.KeyboardEvent ??
    class KeyboardEvent extends dom.Event {
      key: string;
      code: string;
      ctrlKey: boolean;
      metaKey: boolean;
      shiftKey: boolean;
      altKey: boolean;
      repeat: boolean;
      constructor(type: string, init?: KeyboardEventInit) {
        super(type, init);
        this.key = init?.key ?? '';
        this.code = init?.code ?? '';
        this.ctrlKey = Boolean(init?.ctrlKey);
        this.metaKey = Boolean(init?.metaKey);
        this.shiftKey = Boolean(init?.shiftKey);
        this.altKey = Boolean(init?.altKey);
        this.repeat = Boolean(init?.repeat);
      }
    },
  MouseEvent: dom.MouseEvent ?? dom.Event,
  MutationObserver: dom.MutationObserver,
  requestAnimationFrame,
  cancelAnimationFrame,
  getComputedStyle,
  matchMedia,
};

for (const [key, value] of Object.entries(overrides)) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value,
  });
}

export function setupDomTestEnv(): DomTestEnv {
  rafQueue.clear();
  doc.body.innerHTML = '<div id="app"></div>';
  focusState.current = doc.body;
  const container = doc.getElementById('app') as HTMLDivElement;

  return {
    window: win,
    document: doc,
    container,
    flushRaf,
    cleanup: () => {
      rafQueue.clear();
      doc.body.innerHTML = '<div id="app"></div>';
      focusState.current = doc.body;
    },
  };
}

export function setInputValue(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}
