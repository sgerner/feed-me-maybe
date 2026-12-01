(() => {
  /** @typedef {import('../src/lib/offline/types.ts').CachedArticle} CachedArticle */
  /** @typedef {import('../src/lib/offline/types.ts').CachedDigest} CachedDigest */
  /** @typedef {import('../src/lib/offline/types.ts').OfflineMutation} OfflineMutation */
  /** @typedef {import('../src/lib/offline/types.ts').OfflineMutationType} OfflineMutationType */
  /** @typedef {[string, string | string[], IDBIndexParameters | undefined]} StoreIndexDefinition */
  /** @typedef {{ key: string, value?: string | number }} OfflineMetaEntry */
  /**
   * @typedef {{
   *   database: IDBDatabase;
   *   scope: string | null;
   *   articles: CachedArticle[];
   *   digests: CachedDigest[];
   * }} OfflineLibraryData
   */

  const databaseName = 'feed-me-maybe-offline';
  const cacheVersion = 'v1';
  const SPEECH_RATE_STORAGE_KEY = 'feed-me-maybe:speech-rate';
  const MAX_SPEECH_CHUNK_LENGTH = 1800;
  const status = document.getElementById('status');
  const reconnect = document.getElementById('reconnect');

  /**
   * @typedef {{
   *   index: number;
   *   text: string;
   *   element: HTMLElement | null;
   *   isTitle: boolean;
   * }} OfflineSpeechBlock
   */

  /** @type {'idle' | 'speaking' | 'paused'} */
  let offlineSpeechState = 'idle';
  /** @type {OfflineSpeechBlock[]} */
  let offlineSpeechBlocks = [];
  let offlineSpeechBlockIndex = 0;
  let offlineSpeechToken = 0;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let offlineSpeechResumeTimer = null;
  let offlineSpeechNeedsRestart = false;
  /** @type {SpeechSynthesisUtterance | null} */
  let retainedOfflineUtterance = null;
  /** @type {HTMLElement | null} */
  let activeOfflineSpeechEl = null;
  /** @type {(() => void) | null} */
  let syncOfflineSpeechButtons = null;

  /**
   * @returns {SpeechSynthesis | null}
   */
  function getOfflineSynth() {
    if (
      typeof window !== 'undefined' &&
      'speechSynthesis' in window &&
      window.speechSynthesis
    ) {
      return window.speechSynthesis;
    }
    return null;
  }

  /**
   * @returns {boolean}
   */
  function isOfflineSpeechSupported() {
    return Boolean(
      getOfflineSynth() && typeof SpeechSynthesisUtterance !== 'undefined',
    );
  }

  /**
   * @returns {number}
   */
  function readOfflineSpeechRate() {
    try {
      const raw =
        typeof localStorage !== 'undefined'
          ? localStorage.getItem(SPEECH_RATE_STORAGE_KEY)
          : null;
      if (!raw || !raw.trim()) return 1;
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed <= 0) return 1;
      return Number(Math.max(0.75, Math.min(2, parsed)).toFixed(2));
    } catch {
      return 1;
    }
  }

  function clearOfflineSpeechResumeTimer() {
    if (offlineSpeechResumeTimer !== null) {
      clearTimeout(offlineSpeechResumeTimer);
      offlineSpeechResumeTimer = null;
    }
  }

  function clearOfflineSpeechHighlight() {
    if (activeOfflineSpeechEl) {
      activeOfflineSpeechEl.removeAttribute('data-tts-active');
      activeOfflineSpeechEl = null;
    }
    for (const el of document.querySelectorAll('[data-tts-active]')) {
      el.removeAttribute('data-tts-active');
    }
  }

  /**
   * @param {boolean} [cancelQueue]
   */
  function stopOfflineSpeech(cancelQueue = true) {
    const wasActive =
      offlineSpeechState !== 'idle' ||
      retainedOfflineUtterance !== null ||
      offlineSpeechBlocks.length > 0;
    offlineSpeechToken += 1;
    clearOfflineSpeechResumeTimer();
    offlineSpeechNeedsRestart = false;
    if (cancelQueue && wasActive) {
      const synth = getOfflineSynth();
      if (synth) {
        try {
          synth.cancel();
        } catch {
          // Ignore synthesis teardown errors.
        }
      }
    }
    retainedOfflineUtterance = null;
    offlineSpeechState = 'idle';
    offlineSpeechBlocks = [];
    offlineSpeechBlockIndex = 0;
    clearOfflineSpeechHighlight();
    if (syncOfflineSpeechButtons) {
      syncOfflineSpeechButtons();
    }
  }

  function reconcileOfflineSpeech() {
    if (offlineSpeechState !== 'speaking') return;
    const synth = getOfflineSynth();
    if (!synth || !isOfflineSpeechSupported()) {
      stopOfflineSpeech(false);
      return;
    }
    if (synth.paused) {
      clearOfflineSpeechResumeTimer();
      offlineSpeechState = 'paused';
      if (syncOfflineSpeechButtons) syncOfflineSpeechButtons();
      return;
    }
    if (!synth.speaking && !synth.pending) {
      offlineSpeechToken += 1;
      clearOfflineSpeechResumeTimer();
      offlineSpeechNeedsRestart = true;
      offlineSpeechState = 'paused';
      if (syncOfflineSpeechButtons) syncOfflineSpeechButtons();
    }
  }

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', reconcileOfflineSpeech);
  }
  window.addEventListener('pagehide', () => stopOfflineSpeech(true));
  window.addEventListener('beforeunload', () => stopOfflineSpeech(true));
  const initialSynth = getOfflineSynth();
  if (initialSynth && typeof initialSynth.addEventListener === 'function') {
    initialSynth.addEventListener('voiceschanged', reconcileOfflineSpeech);
  }

  const updateConnection = () => {
    if (reconnect) {
      reconnect.hidden = !navigator.onLine;
    }
  };
  if (reconnect) {
    reconnect.addEventListener('click', () => {
      stopOfflineSpeech(true);
      location.reload();
    });
  }
  window.addEventListener('online', updateConnection);
  window.addEventListener('offline', updateConnection);
  updateConnection();

  /**
   * @param {IDBDatabase} database
   * @param {string} name
   * @param {IDBObjectStoreParameters} options
   * @param {StoreIndexDefinition[]} [indexes]
   */
  function addStore(database, name, options, indexes = []) {
    if (database.objectStoreNames.contains(name)) return;
    const store = database.createObjectStore(name, options);
    for (const [indexName, path, indexOptions] of indexes) {
      store.createIndex(indexName, path, indexOptions);
    }
  }

  /**
   * @returns {Promise<IDBDatabase>}
   */
  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        addStore(database, 'meta', { keyPath: 'key' });
        addStore(database, 'articles', { keyPath: 'key' }, [
          ['by-scope', 'scope', { unique: false }],
          ['by-scope-updated', ['scope', 'updatedAt'], { unique: false }],
          ['by-scope-saved', ['scope', 'saved'], { unique: false }],
        ]);
        addStore(database, 'digests', { keyPath: 'key' }, [
          ['by-scope', 'scope', { unique: false }],
          ['by-scope-updated', ['scope', 'updatedAt'], { unique: false }],
        ]);
        addStore(database, 'outbox', { keyPath: 'id' }, [
          ['by-scope', 'scope', { unique: false }],
          ['by-scope-sequence', ['scope', 'sequence'], { unique: false }],
          ['by-scope-dedupe', ['scope', 'dedupeKey'], { unique: false }],
        ]);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * @param {IDBDatabase} database
   * @returns {Promise<OfflineLibraryData>}
   */
  function readLibrary(database) {
    return new Promise((resolve, reject) => {
      if (
        !database.objectStoreNames.contains('meta') ||
        !database.objectStoreNames.contains('articles')
      ) {
        resolve({ database, scope: null, articles: [], digests: [] });
        return;
      }
      const transaction = database.transaction(
        ['meta', 'articles', 'digests'],
        'readonly',
      );
      const scopeRequest =
        /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
          transaction.objectStore('meta').get('active-scope')
        );
      const articleRequest = /** @type {IDBRequest<CachedArticle[]>} */ (
        transaction.objectStore('articles').getAll()
      );
      const digestRequest = /** @type {IDBRequest<CachedDigest[]>} */ (
        transaction.objectStore('digests').getAll()
      );
      transaction.oncomplete = () => {
        const rawScope = scopeRequest.result && scopeRequest.result.value;
        resolve({
          database,
          scope: typeof rawScope === 'string' ? rawScope : null,
          articles: articleRequest.result || [],
          digests: digestRequest.result || [],
        });
      };
      transaction.onerror = () => reject(transaction.error);
    });
  }

  /**
   * @param {string | null | undefined} value
   * @returns {string}
   */
  function readableText(value) {
    return String(value || '')
      .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
      .replace(/<\/(?:p|li|h[1-6]|blockquote|div)>|<br\b[^>]*>/gi, '\n')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/[^\S\n]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  const SAFE_TAGS = new Set([
    'P',
    'BR',
    'STRONG',
    'EM',
    'B',
    'I',
    'CODE',
    'PRE',
    'BLOCKQUOTE',
    'UL',
    'OL',
    'LI',
    'H1',
    'H2',
    'H3',
    'H4',
    'A',
    'IMG',
    'FIGURE',
    'FIGCAPTION',
    'TABLE',
    'THEAD',
    'TBODY',
    'TR',
    'TH',
    'TD',
  ]);

  /**
   * @param {string | null | undefined} raw
   * @param {string | null | undefined} [baseUrl]
   * @returns {string | null}
   */
  function resolveSafeUrl(raw, baseUrl) {
    if (!raw) return null;
    try {
      const parsed = new URL(raw, baseUrl || window.location.origin);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
        ? parsed.toString()
        : null;
    } catch {
      return null;
    }
  }

  /**
   * @param {Node} node
   * @param {string | null | undefined} [baseUrl]
   * @returns {Node | null}
   */
  function sanitizeDomNode(node, baseUrl) {
    if (node.nodeType === Node.TEXT_NODE) {
      return document.createTextNode(node.textContent || '');
    }
    if (!(node instanceof Element)) return null;
    const tag = node.tagName.toUpperCase();
    if (
      tag === 'SCRIPT' ||
      tag === 'STYLE' ||
      tag === 'IFRAME' ||
      tag === 'OBJECT' ||
      tag === 'EMBED'
    ) {
      return null;
    }
    const container = SAFE_TAGS.has(tag)
      ? document.createElement(tag.toLowerCase())
      : document.createDocumentFragment();
    if (tag === 'A' && container instanceof HTMLElement) {
      const safeHref = resolveSafeUrl(node.getAttribute('href'), baseUrl);
      if (safeHref) {
        container.setAttribute('href', safeHref);
        container.setAttribute('rel', 'noopener noreferrer');
      }
    } else if (tag === 'IMG' && container instanceof HTMLElement) {
      const safeSrc = resolveSafeUrl(
        node.getAttribute('src') || node.getAttribute('data-src'),
        baseUrl,
      );
      if (!safeSrc) return null;
      container.setAttribute('src', safeSrc);
      container.setAttribute('alt', node.getAttribute('alt') || '');
      container.setAttribute('loading', 'lazy');
    } else if (tag === 'PRE' && container instanceof HTMLElement) {
      container.setAttribute('tabindex', '0');
    }
    for (const child of node.childNodes) {
      const cleanChild = sanitizeDomNode(child, baseUrl);
      if (cleanChild) container.append(cleanChild);
    }
    return container;
  }

  /**
   * @param {HTMLElement} container
   * @param {string | null | undefined} rawHtml
   * @param {string | null | undefined} [baseUrl]
   */
  function renderRichBody(container, rawHtml, baseUrl) {
    container.replaceChildren();
    const source = String(rawHtml || '').trim();
    if (!source) {
      const empty = document.createElement('p');
      empty.setAttribute('data-tts-ignore', '');
      empty.textContent = 'This article has no cached text.';
      container.append(empty);
      return;
    }
    if (!/<[a-z][\s\S]*>/i.test(source)) {
      const p = document.createElement('p');
      p.textContent = source;
      container.append(p);
      return;
    }
    const parsed = new DOMParser().parseFromString(source, 'text/html');
    for (const child of parsed.body.childNodes) {
      const clean = sanitizeDomNode(child, baseUrl);
      if (clean) container.append(clean);
    }
    if (!container.textContent?.trim() && !container.querySelector('img')) {
      const fallbackText = readableText(source);
      const p = document.createElement('p');
      if (!fallbackText) {
        p.setAttribute('data-tts-ignore', '');
      }
      p.textContent = fallbackText || 'This article has no cached text.';
      container.append(p);
    }
  }

  const OFFLINE_SKIPPED_SPEECH_TAGS = new Set([
    'audio',
    'button',
    'canvas',
    'embed',
    'hr',
    'iframe',
    'img',
    'input',
    'math',
    'noscript',
    'object',
    'picture',
    'pre',
    'script',
    'select',
    'source',
    'style',
    'svg',
    'table',
    'template',
    'textarea',
    'video',
  ]);

  const OFFLINE_BLOCK_SPEECH_TAGS = new Set([
    'article',
    'aside',
    'blockquote',
    'dd',
    'details',
    'div',
    'dl',
    'dt',
    'figcaption',
    'figure',
    'footer',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'header',
    'li',
    'main',
    'nav',
    'ol',
    'p',
    'section',
    'summary',
    'ul',
  ]);

  /**
   * @param {string} value
   * @returns {string}
   */
  function normalizeOfflineSpeechText(value) {
    return value
      .replace(/\u21a9[\ufe0e\ufe0f]?/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * @param {string} segment
   * @param {number} hardLimit
   * @returns {string[]}
   */
  function splitOfflineLongSegment(segment, hardLimit) {
    /** @type {string[]} */
    const chunks = [];
    const clauses = segment
      .split(/(?<=[,;:])\s+|(?:\s+[—–-]\s+)/u)
      .map((part) => part.trim())
      .filter(Boolean);
    const units = clauses.length > 1 ? clauses : [segment];
    let current = '';

    /** @param {string} piece */
    const pushWords = (piece) => {
      const words = piece.split(/\s+/u).filter(Boolean);
      for (const word of words) {
        if (word.length > hardLimit) {
          if (current) {
            chunks.push(current);
            current = '';
          }
          for (let offset = 0; offset < word.length; offset += hardLimit) {
            chunks.push(word.slice(offset, offset + hardLimit));
          }
          continue;
        }
        const candidate = current ? `${current} ${word}` : word;
        if (candidate.length <= hardLimit) {
          current = candidate;
        } else {
          if (current) chunks.push(current);
          current = word;
        }
      }
    };

    for (const unit of units) {
      if (unit.length > hardLimit) {
        pushWords(unit);
        continue;
      }
      const candidate = current ? `${current} ${unit}` : unit;
      if (candidate.length <= hardLimit) {
        current = candidate;
      } else {
        if (current) chunks.push(current);
        current = unit;
      }
    }

    if (current) chunks.push(current);
    return chunks;
  }

  /**
   * @param {string} rawText
   * @param {number} [maxLength]
   * @returns {string[]}
   */
  function splitOfflineSpeechChunks(
    rawText,
    maxLength = MAX_SPEECH_CHUNK_LENGTH,
  ) {
    const normalized = normalizeOfflineSpeechText(rawText);
    if (!normalized) return [];
    const hardLimit = maxLength > 1 ? maxLength - 1 : 1;
    if (normalized.length <= hardLimit) return [normalized];

    /** @type {string[]} */
    let sentences = [];
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      const segmenter = new Intl.Segmenter(undefined, {
        granularity: 'sentence',
      });
      for (const part of segmenter.segment(normalized)) {
        const trimmed = part.segment.trim();
        if (trimmed) sentences.push(trimmed);
      }
    }
    if (!sentences.length) {
      const matches = normalized.match(
        /[^.!?。！？]+(?:[.!?。！？]+['"”’)\]]*)?\s*/gu,
      );
      sentences = matches
        ? matches.map((entry) => entry.trim()).filter(Boolean)
        : [normalized];
    }

    /** @type {string[]} */
    const chunks = [];
    let current = '';
    for (const sentence of sentences) {
      if (sentence.length > hardLimit) {
        if (current) {
          chunks.push(current);
          current = '';
        }
        chunks.push(...splitOfflineLongSegment(sentence, hardLimit));
        continue;
      }
      const candidate = current ? `${current} ${sentence}` : sentence;
      if (candidate.length <= hardLimit) {
        current = candidate;
      } else {
        if (current) chunks.push(current);
        current = sentence;
      }
    }
    if (current) chunks.push(current);
    return chunks;
  }

  /**
   * @param {Element} el
   * @returns {boolean}
   */
  function isSkippedOfflineSpeechEl(el) {
    const tag = el.tagName.toLowerCase();
    if (OFFLINE_SKIPPED_SPEECH_TAGS.has(tag)) return true;
    if (el.hasAttribute('hidden') || el.hasAttribute('data-tts-ignore')) {
      return true;
    }
    if (el.getAttribute('aria-hidden') === 'true') return true;
    if (tag === 'a') {
      const rawText = (el.textContent || '').replace(/\s+/g, '').trim();
      const href = (el.getAttribute('href') || '').trim();
      if (rawText && /^(?:\u21a9[\ufe0e\ufe0f]?)+$/u.test(rawText)) return true;
      if (href && /^#(?:user-content-)?fnref/i.test(href) && !rawText) {
        return true;
      }
    }
    return false;
  }

  /**
   * @param {Node} node
   * @returns {string}
   */
  function extractOfflineNodeText(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent || '';
    }
    if (!(node instanceof Element) || isSkippedOfflineSpeechEl(node)) {
      return '';
    }
    const tag = node.tagName.toLowerCase();
    if (tag === 'br') return ' ';
    let out = '';
    for (const child of node.childNodes) {
      const part = extractOfflineNodeText(child);
      if (!part) continue;
      if (
        out &&
        !/\s$/u.test(out) &&
        !/^\s/u.test(part) &&
        child instanceof Element &&
        !/^[.,!?;:)\]}»”’—–-]/u.test(part)
      ) {
        out += ' ';
      }
      out += part;
    }
    return out;
  }

  /**
   * @param {HTMLElement | null} contentRoot
   * @param {string | null | undefined} titleText
   * @param {HTMLElement | null} titleElement
   * @returns {OfflineSpeechBlock[]}
   */
  function extractOfflineSpeechBlocks(contentRoot, titleText, titleElement) {
    /** @type {OfflineSpeechBlock[]} */
    const blocks = [];
    /**
     * @param {string} rawText
     * @param {HTMLElement | null} element
     * @param {boolean} isTitle
     */
    const pushChunks = (rawText, element, isTitle) => {
      for (const chunk of splitOfflineSpeechChunks(rawText)) {
        blocks.push({
          index: blocks.length,
          text: chunk,
          element,
          isTitle,
        });
      }
    };

    const normalizedTitle = titleText
      ? normalizeOfflineSpeechText(titleText)
      : '';
    if (normalizedTitle) {
      pushChunks(normalizedTitle, titleElement, true);
    }
    if (!contentRoot) return blocks;

    /**
     * @param {Element} parent
     * @param {HTMLElement | null} fallbackEl
     */
    const walk = (parent, fallbackEl) => {
      /** @type {ChildNode[]} */
      let inlineRun = [];
      const flush = () => {
        if (!inlineRun.length) return;
        const nodes = inlineRun;
        inlineRun = [];
        let combined = '';
        for (const n of nodes) {
          const piece = extractOfflineNodeText(n);
          if (!piece) continue;
          if (
            combined &&
            !/\s$/u.test(combined) &&
            !/^\s/u.test(piece) &&
            n instanceof Element &&
            !/^[.,!?;:)\]}»”’—–-]/u.test(piece)
          ) {
            combined += ' ';
          }
          combined += piece;
        }
        const cleaned = normalizeOfflineSpeechText(combined);
        if (!cleaned) return;
        let target = fallbackEl;
        if (!target || target === contentRoot) {
          const firstEl = nodes.find((item) => item instanceof HTMLElement);
          if (firstEl instanceof HTMLElement) target = firstEl;
        }
        pushChunks(cleaned, target, false);
      };

      for (const child of parent.childNodes) {
        if (child instanceof Element) {
          if (isSkippedOfflineSpeechEl(child)) {
            const skippedTag = child.tagName.toLowerCase();
            if (
              skippedTag === 'pre' ||
              skippedTag === 'table' ||
              skippedTag === 'hr' ||
              OFFLINE_BLOCK_SPEECH_TAGS.has(skippedTag)
            ) {
              flush();
            }
            continue;
          }
          const tag = child.tagName.toLowerCase();
          if (OFFLINE_BLOCK_SPEECH_TAGS.has(tag)) {
            flush();
            walk(child, child instanceof HTMLElement ? child : fallbackEl);
            continue;
          }
        }
        inlineRun.push(child);
      }
      flush();
    };

    walk(contentRoot, contentRoot);
    return blocks;
  }

  /**
   * @param {number} index
   * @param {boolean} [cancelQueue]
   */
  function speakOfflineBlockAt(index, cancelQueue = false) {
    const synth = getOfflineSynth();
    if (!synth || typeof SpeechSynthesisUtterance === 'undefined') {
      stopOfflineSpeech(false);
      return;
    }
    if (index < 0 || index >= offlineSpeechBlocks.length) {
      stopOfflineSpeech(false);
      return;
    }

    clearOfflineSpeechResumeTimer();
    const token = ++offlineSpeechToken;
    offlineSpeechNeedsRestart = false;

    if (cancelQueue) {
      try {
        synth.cancel();
      } catch {
        // Ignore synthesis teardown errors.
      }
    }

    const block = offlineSpeechBlocks[index];
    offlineSpeechBlockIndex = index;
    offlineSpeechState = 'speaking';

    if (activeOfflineSpeechEl && activeOfflineSpeechEl !== block.element) {
      activeOfflineSpeechEl.removeAttribute('data-tts-active');
    }
    activeOfflineSpeechEl = block.element;
    if (block.element) {
      block.element.setAttribute('data-tts-active', 'true');
      if (typeof block.element.scrollIntoView === 'function') {
        block.element.scrollIntoView({ block: 'nearest' });
      }
    }

    const utterance = new SpeechSynthesisUtterance(block.text);
    utterance.rate = readOfflineSpeechRate();
    retainedOfflineUtterance = utterance;

    utterance.onstart = () => {
      if (token !== offlineSpeechToken) return;
      offlineSpeechNeedsRestart = false;
      offlineSpeechState = 'speaking';
      if (syncOfflineSpeechButtons) syncOfflineSpeechButtons();
    };

    utterance.onpause = () => {
      if (token !== offlineSpeechToken) return;
      if (offlineSpeechState === 'speaking') {
        offlineSpeechState = 'paused';
        if (syncOfflineSpeechButtons) syncOfflineSpeechButtons();
      }
    };

    utterance.onresume = () => {
      if (token !== offlineSpeechToken) return;
      if (offlineSpeechState === 'paused') {
        offlineSpeechNeedsRestart = false;
        offlineSpeechState = 'speaking';
        if (syncOfflineSpeechButtons) syncOfflineSpeechButtons();
      }
    };

    utterance.onend = () => {
      if (token !== offlineSpeechToken) return;
      const nextIndex = index + 1;
      if (nextIndex < offlineSpeechBlocks.length) {
        speakOfflineBlockAt(nextIndex, false);
      } else {
        stopOfflineSpeech(false);
      }
    };

    utterance.onerror = (event) => {
      if (token !== offlineSpeechToken) return;
      const errorCode = event && 'error' in event ? event.error : undefined;
      if (errorCode === 'canceled' || errorCode === 'interrupted') {
        offlineSpeechToken += 1;
        clearOfflineSpeechResumeTimer();
        offlineSpeechNeedsRestart = true;
        offlineSpeechState = 'paused';
        if (syncOfflineSpeechButtons) syncOfflineSpeechButtons();
        return;
      }
      stopOfflineSpeech(true);
      if (status) {
        status.textContent = 'Text-to-speech playback stopped unexpectedly.';
      }
    };

    if (syncOfflineSpeechButtons) syncOfflineSpeechButtons();
    synth.speak(utterance);
  }

  function pauseOfflineSpeech() {
    if (offlineSpeechState !== 'speaking') return;
    clearOfflineSpeechResumeTimer();
    offlineSpeechState = 'paused';
    if (syncOfflineSpeechButtons) syncOfflineSpeechButtons();
    const synth = getOfflineSynth();
    if (synth) {
      try {
        synth.pause();
      } catch {
        offlineSpeechNeedsRestart = true;
      }
    }
  }

  function resumeOfflineSpeech() {
    if (offlineSpeechState !== 'paused') return;
    const synth = getOfflineSynth();
    if (!synth || !isOfflineSpeechSupported() || !offlineSpeechBlocks.length) {
      stopOfflineSpeech(false);
      return;
    }
    if (
      offlineSpeechNeedsRestart ||
      (!synth.paused && !synth.speaking && !synth.pending)
    ) {
      speakOfflineBlockAt(
        offlineSpeechBlockIndex,
        Boolean(synth.speaking || synth.pending || synth.paused),
      );
      return;
    }
    try {
      synth.resume();
      offlineSpeechState = 'speaking';
      if (syncOfflineSpeechButtons) syncOfflineSpeechButtons();
    } catch {
      speakOfflineBlockAt(offlineSpeechBlockIndex, true);
      return;
    }
    clearOfflineSpeechResumeTimer();
    const expectedToken = offlineSpeechToken;
    offlineSpeechResumeTimer = setTimeout(() => {
      offlineSpeechResumeTimer = null;
      if (
        expectedToken !== offlineSpeechToken ||
        offlineSpeechState !== 'speaking'
      ) {
        return;
      }
      if (synth.paused || (!synth.speaking && !synth.pending)) {
        speakOfflineBlockAt(
          offlineSpeechBlockIndex,
          Boolean(synth.paused || synth.speaking || synth.pending),
        );
      }
    }, 150);
  }

  /**
   * @param {OfflineMutationType} type
   * @returns {'read' | 'save' | 'hide'}
   */
  function dedupeGroupForType(type) {
    if (type === 'read' || type === 'unread') return 'read';
    if (type === 'save' || type === 'unsave') return 'save';
    return 'hide';
  }

  /**
   * @param {CachedArticle} article
   * @param {OfflineMutationType} type
   */
  function applyActionToRecord(article, type) {
    if (type === 'read') article.read = true;
    else if (type === 'unread') article.read = false;
    else if (type === 'save') article.saved = true;
    else if (type === 'unsave') article.saved = false;
    else if (type === 'hide') article.hidden = true;
    else if (type === 'restore') {
      article.hidden = false;
      article.thumbs_down = false;
    }
    article.updatedAt = Date.now();
  }

  /**
   * @param {IDBDatabase | null | undefined} database
   * @param {string | null | undefined} scope
   * @param {CachedArticle | null | undefined} article
   * @param {OfflineMutationType} type
   * @returns {Promise<boolean>}
   */
  function queueOfflineAction(database, scope, article, type) {
    return new Promise((resolve, reject) => {
      if (!database || !scope || !article?.id) {
        resolve(false);
        return;
      }
      const tx = database.transaction(
        ['meta', 'articles', 'outbox'],
        'readwrite',
      );
      const metaStore = tx.objectStore('meta');
      const articleStore = tx.objectStore('articles');
      const outboxStore = tx.objectStore('outbox');
      const seqKey = `outbox-sequence:${scope}`;
      const seqReq = /** @type {IDBRequest<OfflineMetaEntry | undefined>} */ (
        metaStore.get(seqKey)
      );
      const allOutboxReq = /** @type {IDBRequest<OfflineMutation[]>} */ (
        outboxStore.getAll()
      );

      seqReq.onsuccess = () => {
        allOutboxReq.onsuccess = () => {
          const existing = (allOutboxReq.result || []).filter(
            (item) => item.scope === scope,
          );
          const dedupeKey = `${article.id}:${dedupeGroupForType(type)}`;
          for (const item of existing) {
            if (item.dedupeKey === dedupeKey) {
              outboxStore.delete(item.id);
            }
          }
          const nextSeq =
            Math.max(
              Number((seqReq.result && seqReq.result.value) || 0),
              0,
              ...existing.map((item) => Number(item.sequence) || 0),
            ) + 1;
          const now = Date.now();
          const rand = Math.random().toString(36).slice(2);
          /** @type {OfflineMutation} */
          const mutation = {
            id: `offline-mutation-${now}-${rand}`,
            idempotencyKey: `offline-idempotency-${now}-${rand}`,
            scope,
            articleId: article.id,
            type,
            dedupeKey,
            sequence: nextSeq,
            queuedAt: now,
            attempts: 0,
            nextAttemptAt: now,
            state: 'pending',
          };
          outboxStore.put(mutation);
          metaStore.put({ key: seqKey, value: nextSeq });
          applyActionToRecord(article, type);
          articleStore.put(article);
        };
      };
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  /**
   * @param {IDBDatabase} database
   * @param {string | null} scope
   * @param {CachedArticle} article
   * @param {() => void} onUpdated
   * @returns {HTMLDivElement}
   */
  function createActionBar(database, scope, article, onUpdated) {
    const bar = document.createElement('div');
    bar.className = 'actions';
    bar.setAttribute('role', 'group');
    bar.setAttribute(
      'aria-label',
      `Offline actions for ${article.title || 'story'}`,
    );

    const readBtn = document.createElement('button');
    readBtn.type = 'button';
    readBtn.textContent = article.read ? 'Mark unread' : 'Mark read';
    readBtn.addEventListener('click', () => {
      const nextType = article.read ? 'unread' : 'read';
      queueOfflineAction(database, scope, article, nextType).then(() => {
        if (status) {
          status.textContent = 'Action queued for sync when online.';
        }
        onUpdated();
      });
    });

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.textContent = article.saved ? 'Unsave' : 'Save';
    saveBtn.addEventListener('click', () => {
      const nextType = article.saved ? 'unsave' : 'save';
      queueOfflineAction(database, scope, article, nextType).then(() => {
        if (status) {
          status.textContent = 'Action queued for sync when online.';
        }
        onUpdated();
      });
    });

    const hideBtn = document.createElement('button');
    hideBtn.type = 'button';
    const isHidden = Boolean(article.hidden || article.thumbs_down);
    hideBtn.textContent = isHidden ? 'Restore' : 'Hide';
    hideBtn.addEventListener('click', () => {
      const nextType = isHidden ? 'restore' : 'hide';
      queueOfflineAction(database, scope, article, nextType).then(() => {
        if (status) {
          status.textContent = 'Action queued for sync when online.';
        }
        onUpdated();
      });
    });

    bar.append(readBtn, saveBtn, hideBtn);
    return bar;
  }

  const path = window.location.pathname;
  const heading = document.getElementById('heading');
  const results = document.getElementById('results');
  const searchLabel = document.getElementById('search-label');
  const queryElement = document.getElementById('query');
  const query = queryElement instanceof HTMLInputElement ? queryElement : null;
  /** @type {Record<string, string | undefined>} */
  const titles = {
    '/inbox': 'Offline inbox',
    '/saved': 'Saved articles',
    '/digest': 'Offline digest',
    '/search': 'Search offline articles',
    '/recovery': 'Offline recovery',
  };
  if (heading) {
    heading.textContent = path.startsWith('/articles/')
      ? 'Offline article'
      : titles[path] || 'Offline library';
  }
  for (const link of document.querySelectorAll('nav a')) {
    link.addEventListener('click', () => stopOfflineSpeech(true));
    if (
      link instanceof HTMLAnchorElement &&
      new URL(link.href).pathname === path
    ) {
      link.setAttribute('aria-current', 'page');
    }
  }

  /**
   * @param {{ id: string, title?: string | null }} article
   * @returns {HTMLAnchorElement}
   */
  function makeArticleLink(article) {
    const link = document.createElement('a');
    link.href = '/articles/' + encodeURIComponent(article.id);
    link.textContent = article.title || 'Untitled story';
    return link;
  }

  /**
   * @param {CachedArticle} article
   * @returns {boolean}
   */
  function isVisibleInFeed(article) {
    if (article.cleared_at != null && !article.saved) return false;
    if (article.feed_enabled === false || article.feed_enabled === 0)
      return false;
    return !article.hidden && !article.thumbs_down;
  }

  /**
   * @param {CachedArticle[]} articles
   * @param {IDBDatabase} database
   * @param {string | null} scope
   * @param {() => void} rerender
   */
  function renderArticles(articles, database, scope, rerender) {
    if (!results) return;
    results.replaceChildren();
    if (!articles.length) {
      const empty = document.createElement('p');
      empty.textContent = 'No cached stories in this view.';
      results.append(empty);
      return;
    }
    for (const article of articles) {
      const card = document.createElement('article');
      const title = document.createElement('h2');
      title.append(makeArticleLink(article));
      card.append(title);
      if (article.feed_title) {
        const feed = document.createElement('p');
        feed.className = 'feed';
        feed.textContent = article.feed_title;
        card.append(feed);
      }
      const excerpt = document.createElement('p');
      excerpt.textContent = readableText(
        article.summary || article.content,
      ).slice(0, 280);
      card.append(excerpt);
      card.append(createActionBar(database, scope, article, rerender));
      results.append(card);
    }
  }

  /**
   * @param {CachedArticle[]} articles
   * @param {IDBDatabase} database
   * @param {string | null} scope
   * @param {() => void} [onCloseReader]
   */
  function renderReader(articles, database, scope, onCloseReader) {
    if (!results) return;
    stopOfflineSpeech(true);
    syncOfflineSpeechButtons = null;
    results.replaceChildren();
    const id = decodeURIComponent(path.slice('/articles/'.length));
    const article = articles.find((item) => item.id === id);
    if (!article) {
      if (status) {
        status.textContent = 'This article is unavailable offline.';
      }
      return;
    }
    if (heading) {
      heading.textContent = article.title || 'Untitled story';
    }
    if (!article.read) {
      queueOfflineAction(database, scope, article, 'read').catch(
        () => undefined,
      );
    }
    const body = document.createElement('div');
    body.className = 'article-body';
    renderRichBody(body, article.content || article.summary, article.url);

    const speechBar = document.createElement('div');
    speechBar.className = 'actions speech-controls';
    speechBar.setAttribute('role', 'group');
    speechBar.setAttribute('aria-label', 'Speech playback controls');

    const primarySpeechBtn = document.createElement('button');
    primarySpeechBtn.type = 'button';

    const stopSpeechBtn = document.createElement('button');
    stopSpeechBtn.type = 'button';
    stopSpeechBtn.textContent = 'Stop';
    stopSpeechBtn.setAttribute('aria-label', 'Stop reading aloud');

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = 'Close';
    closeBtn.setAttribute('aria-label', 'Close offline article');

    const hasCachedProse = Boolean(
      String(article.content || article.summary || '').trim(),
    );

    const updateSpeechUi = () => {
      if (offlineSpeechState === 'speaking') {
        primarySpeechBtn.textContent = 'Pause';
        primarySpeechBtn.setAttribute('aria-label', 'Pause reading aloud');
        primarySpeechBtn.disabled = false;
        stopSpeechBtn.disabled = false;
      } else if (offlineSpeechState === 'paused') {
        primarySpeechBtn.textContent = 'Resume';
        primarySpeechBtn.setAttribute('aria-label', 'Resume reading aloud');
        primarySpeechBtn.disabled = false;
        stopSpeechBtn.disabled = false;
      } else {
        primarySpeechBtn.textContent = 'Read article aloud';
        primarySpeechBtn.setAttribute('aria-label', 'Read article aloud');
        primarySpeechBtn.disabled = !hasCachedProse;
        stopSpeechBtn.disabled = true;
      }
    };

    syncOfflineSpeechButtons = updateSpeechUi;
    updateSpeechUi();

    primarySpeechBtn.addEventListener('click', () => {
      if (offlineSpeechState === 'speaking') {
        pauseOfflineSpeech();
        return;
      }
      if (offlineSpeechState === 'paused') {
        resumeOfflineSpeech();
        return;
      }
      if (!isOfflineSpeechSupported()) {
        if (status) {
          status.textContent =
            'Text-to-speech is not available in this browser.';
        }
        return;
      }
      const titleEl = heading instanceof HTMLElement ? heading : null;
      const blocks = extractOfflineSpeechBlocks(body, article.title, titleEl);
      if (!blocks.some((block) => !block.isTitle) || !blocks.length) {
        if (status) {
          status.textContent = 'There is no readable text for this article.';
        }
        return;
      }
      const synth = getOfflineSynth();
      const shouldCancel = Boolean(
        synth && (synth.speaking || synth.pending || synth.paused),
      );
      offlineSpeechBlocks = blocks;
      speakOfflineBlockAt(0, shouldCancel);
    });

    stopSpeechBtn.addEventListener('click', () => {
      stopOfflineSpeech(true);
    });

    closeBtn.addEventListener('click', () => {
      stopOfflineSpeech(true);
      if (onCloseReader) {
        onCloseReader();
      } else if (typeof location.assign === 'function') {
        location.assign('/');
      } else {
        location.href = '/';
      }
    });

    speechBar.append(primarySpeechBtn, stopSpeechBtn, closeBtn);

    /** @type {HTMLDivElement | null} */
    let currentActionBar = null;
    const replaceActionBar = () => {
      const nextBar = createActionBar(
        database,
        scope,
        article,
        replaceActionBar,
      );
      if (currentActionBar) {
        currentActionBar.replaceWith(nextBar);
      }
      currentActionBar = nextBar;
    };
    currentActionBar = createActionBar(
      database,
      scope,
      article,
      replaceActionBar,
    );

    results.append(body, speechBar, currentActionBar);
  }

  /**
   * @param {CachedDigest[]} digests
   */
  function renderDigest(digests) {
    const rawPayload = digests.sort(
      (left, right) => right.updatedAt - left.updatedAt,
    )[0]?.payload;
    const digest =
      rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
        ? rawPayload
        : null;
    if (!digest) {
      if (status) {
        status.textContent =
          'Open the digest while connected to keep a copy on this device.';
      }
      return;
    }
    if (!results) return;
    const briefing =
      digest.briefing &&
      typeof digest.briefing === 'object' &&
      !Array.isArray(digest.briefing)
        ? digest.briefing
        : null;
    const headlineText =
      (typeof briefing?.headline === 'string' && briefing.headline) ||
      (typeof digest.headline === 'string' && digest.headline) ||
      'Offline digest';
    if (heading) {
      heading.textContent = headlineText;
    }
    const summary = document.createElement('p');
    summary.textContent =
      (typeof briefing?.summary === 'string' && briefing.summary) ||
      (typeof digest.summary === 'string' && digest.summary) ||
      '';
    results.append(summary);
    const stories = document.createElement('ul');
    const topStories = Array.isArray(digest.topStories)
      ? digest.topStories
      : [];
    for (const item of topStories) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const storyArticle = item.article;
      if (
        !storyArticle ||
        typeof storyArticle !== 'object' ||
        Array.isArray(storyArticle) ||
        typeof storyArticle.id !== 'string' ||
        !storyArticle.id
      ) {
        continue;
      }
      const story = document.createElement('li');
      story.append(
        makeArticleLink({
          id: storyArticle.id,
          title:
            typeof storyArticle.title === 'string' ? storyArticle.title : null,
        }),
      );
      stories.append(story);
    }
    results.append(stories);
  }

  openDatabase()
    .then(readLibrary)
    .then(({ database, scope, articles, digests }) => {
      /**
       * @template {{ scope: string, cacheVersion: string }} T
       * @param {T} item
       * @returns {boolean}
       */
      const isOwned = (item) =>
        Boolean(scope) &&
        item.scope === scope &&
        item.cacheVersion === cacheVersion;
      const ownArticles = articles
        .filter(isOwned)
        .sort(
          (left, right) =>
            (right.offline_rank_score ?? -Infinity) -
              (left.offline_rank_score ?? -Infinity) ||
            (right.published_at || right.fetched_at || 0) -
              (left.published_at || left.fetched_at || 0),
        );
      if (status) {
        status.textContent =
          'Showing cached content. Reconnect to refresh your feeds.';
      }

      const renderCurrentRoute = () => {
        const visible = ownArticles.filter(isVisibleInFeed);
        if (path.startsWith('/articles/')) {
          renderReader(ownArticles, database, scope, () => {
            stopOfflineSpeech(true);
            syncOfflineSpeechButtons = null;
            if (heading) {
              heading.textContent = 'Offline library';
            }
            renderArticles(visible, database, scope, renderCurrentRoute);
          });
        } else if (path === '/digest') {
          stopOfflineSpeech(true);
          renderDigest(digests.filter(isOwned));
        } else if (path === '/search') {
          if (searchLabel) {
            searchLabel.hidden = false;
          }
          const needle = query ? query.value.trim().toLowerCase() : '';
          const filtered = visible.filter((article) =>
            [
              article.title,
              article.feed_title,
              readableText(article.content || article.summary),
            ].some((value) =>
              String(value || '')
                .toLowerCase()
                .includes(needle),
            ),
          );
          if (status) {
            status.textContent = `${filtered.length} cached ${filtered.length === 1 ? 'match' : 'matches'}`;
          }
          renderArticles(filtered, database, scope, renderCurrentRoute);
        } else if (path === '/saved') {
          renderArticles(
            ownArticles.filter((article) => article.saved),
            database,
            scope,
            renderCurrentRoute,
          );
        } else if (path === '/recovery') {
          renderArticles(
            ownArticles.filter(
              (article) =>
                article.cleared_at == null &&
                (article.hidden || article.thumbs_down),
            ),
            database,
            scope,
            renderCurrentRoute,
          );
        } else if (path.startsWith('/feeds/')) {
          renderArticles(
            visible.filter(
              (article) =>
                typeof article.feed_id === 'string' &&
                article.feed_id.length > 0 &&
                '/feeds/' + encodeURIComponent(article.feed_id) === path,
            ),
            database,
            scope,
            renderCurrentRoute,
          );
        } else {
          stopOfflineSpeech(true);
          renderArticles(
            path === '/inbox'
              ? visible.filter((article) => !article.read)
              : visible,
            database,
            scope,
            renderCurrentRoute,
          );
        }
      };

      if (path === '/search' && query) {
        query.value = new URLSearchParams(location.search).get('q') || '';
        query.addEventListener('input', renderCurrentRoute);
      }
      renderCurrentRoute();
    })
    .catch(() => {
      if (status) {
        status.textContent =
          'The offline library could not be opened on this device.';
      }
    });
})();
