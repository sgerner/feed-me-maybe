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
  const heading = document.getElementById('heading');
  const status = document.getElementById('status');
  const reconnect = document.getElementById('reconnect');

  /**
   * @param {Element | null | undefined} activeElement
   * @returns {boolean}
   */
  function isBodyOrMissingFocus(activeElement) {
    if (!activeElement || typeof activeElement !== 'object') return true;
    if (
      activeElement === document.body ||
      activeElement === document.documentElement
    ) {
      return true;
    }
    if (activeElement.isConnected === false) return true;
    if (
      typeof document.contains === 'function' &&
      !document.contains(activeElement)
    ) {
      return true;
    }
    if (typeof activeElement.tagName === 'string') {
      const upper = activeElement.tagName.toUpperCase();
      if (upper === 'BODY' || upper === 'HTML') return true;
    }
    return false;
  }

  /**
   * @param {Element | null | undefined} container
   * @param {Element | null | undefined} [candidate]
   * @returns {boolean}
   */
  function isNodeWithin(container, candidate) {
    if (!container || !candidate) return false;
    if (candidate === container) return true;
    return (
      typeof container.contains === 'function' &&
      Boolean(container.contains(candidate))
    );
  }

  /**
   * @param {Element | null | undefined} origin
   * @returns {boolean}
   */
  function isFocusWithin(origin) {
    const active = document.activeElement;
    if (isBodyOrMissingFocus(active)) return false;
    return isNodeWithin(origin, active);
  }

  /**
   * @param {Element | null | undefined} target
   * @returns {boolean}
   */
  function focusElement(target) {
    if (!(target instanceof HTMLElement)) return false;
    if (target.isConnected === false || target.hidden) return false;
    if ('disabled' in target && Boolean(target.disabled)) return false;
    target.focus({ preventScroll: true });
    return true;
  }

  /**
   * @param {Element | null | undefined} origin
   */
  function createFocusGuard(origin) {
    const hadFocus = isFocusWithin(origin);
    return {
      hadFocus,
      shouldRestore() {
        if (!hadFocus) return false;
        const active = document.activeElement;
        if (isBodyOrMissingFocus(active)) return true;
        return isFocusWithin(origin);
      },
      /**
       * @param {ReadonlyArray<Element | null | undefined>} targets
       * @returns {boolean}
       */
      restore(targets) {
        if (!this.shouldRestore()) return false;
        for (const target of targets) {
          if (focusElement(target)) {
            return true;
          }
        }
        return false;
      },
    };
  }

  /**
   * @param {Element | null | undefined} active
   * @param {Element | null | undefined} boundary
   * @returns {string | null}
   */
  function findActionName(active, boundary) {
    /** @type {Element | null} */
    let current = active instanceof Element ? active : null;
    while (current && current !== boundary) {
      const action = current.getAttribute('data-action');
      if (action) return action;
      current = current.parentElement;
    }
    return null;
  }

  /**
   * @param {ParentNode} root
   * @param {string} selector
   * @param {string} attribute
   * @param {string | null} value
   * @returns {HTMLElement | null}
   */
  function findByAttribute(root, selector, attribute, value) {
    if (!value) return null;
    for (const element of root.querySelectorAll(selector)) {
      if (
        element instanceof HTMLElement &&
        element.getAttribute(attribute) === value
      ) {
        return element;
      }
    }
    return null;
  }

  const updateConnection = () => {
    if (!reconnect) return;
    const shouldHide = !navigator.onLine;
    const reconnectHadFocus = isFocusWithin(reconnect);
    reconnect.hidden = shouldHide;
    if (shouldHide && reconnectHadFocus) {
      focusElement(heading);
    }
  };
  if (reconnect) {
    reconnect.addEventListener('click', () => location.reload());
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
  function decodeOfflineEntities(value) {
    const text = String(value || '');
    if (!text.includes('&')) return text;
    /** @type {Record<string, string | undefined>} */
    const named = {
      '&amp;': '&',
      '&lt;': '<',
      '&gt;': '>',
      '&quot;': '"',
      '&apos;': "'",
      '&#39;': "'",
      '&#x27;': "'",
      '&#x2f;': '/',
      '&#47;': '/',
      '&nbsp;': ' ',
      '&colon;': ':',
      '&tab;': '\t',
      '&newline;': '\n',
      '&hellip;': '…',
      '&ldquo;': '“',
      '&lsquo;': '‘',
      '&mdash;': '—',
      '&ndash;': '–',
      '&rdquo;': '”',
      '&rsquo;': '’',
    };
    return text.replace(
      /&(?:amp|lt|gt|quot|apos|nbsp|colon|tab|newline|hellip|ldquo|lsquo|mdash|ndash|rdquo|rsquo|#39|#x27|#x2F|#47|#(\d+)|#x([0-9a-fA-F]+));/gi,
      (match, dec, hex) => {
        if (dec !== undefined) {
          const code = Number.parseInt(dec, 10);
          return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : match;
        }
        if (hex !== undefined) {
          const code = Number.parseInt(hex, 16);
          return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
            ? String.fromCodePoint(code)
            : match;
        }
        return named[match.toLowerCase()] ?? match;
      },
    );
  }

  /**
   * @param {string | null | undefined} value
   * @returns {string}
   */
  function readableText(value) {
    return decodeOfflineEntities(
      String(value || '')
        .replace(
          /<(script|style|noscript|template|svg|math|iframe|object|embed|form|button|select|option|textarea|label)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
          ' ',
        )
        .replace(/<\/(?:p|li|h[1-6]|blockquote|div)>|<br\b[^>]*>/gi, '\n')
        .replace(/<[^>]*>/g, ' '),
    )
      .replace(/\u00a0/g, ' ')
      .replace(/[^\S\n]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  const SAFE_TAGS = new Set([
    'A',
    'ABBR',
    'B',
    'BLOCKQUOTE',
    'BR',
    'CAPTION',
    'CITE',
    'CODE',
    'COL',
    'COLGROUP',
    'DD',
    'DEL',
    'DETAILS',
    'DIV',
    'DL',
    'DT',
    'EM',
    'FIGCAPTION',
    'FIGURE',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'HR',
    'I',
    'IMG',
    'INS',
    'KBD',
    'LI',
    'MARK',
    'OL',
    'P',
    'PICTURE',
    'PRE',
    'Q',
    'S',
    'SAMP',
    'SMALL',
    'SOURCE',
    'SPAN',
    'STRONG',
    'SUB',
    'SUMMARY',
    'SUP',
    'TABLE',
    'TBODY',
    'TD',
    'TFOOT',
    'TH',
    'THEAD',
    'TR',
    'U',
    'UL',
  ]);

  const NON_TEXT_TAGS = new Set([
    'BUTTON',
    'EMBED',
    'FORM',
    'IFRAME',
    'INPUT',
    'LABEL',
    'MATH',
    'NOSCRIPT',
    'OBJECT',
    'OPTION',
    'SCRIPT',
    'SELECT',
    'STYLE',
    'SVG',
    'TEMPLATE',
    'TEXTAREA',
  ]);

  const GLOBAL_SAFE_ATTRS = new Set(['dir', 'lang', 'title']);

  /** @type {Record<string, ReadonlyArray<string> | undefined>} */
  const TAG_SAFE_ATTRS = {
    A: ['aria-label'],
    COL: ['span', 'width'],
    COLGROUP: ['span', 'width'],
    DETAILS: ['open'],
    IMG: ['sizes', 'alt', 'width', 'height', 'loading', 'decoding'],
    LI: ['value'],
    OL: ['start', 'reversed', 'type'],
    PRE: ['tabindex', 'role', 'aria-label'],
    SOURCE: ['sizes', 'media', 'type'],
    TABLE: [
      'border',
      'cellpadding',
      'cellspacing',
      'summary',
      'aria-label',
      'aria-describedby',
    ],
    TD: ['colspan', 'rowspan'],
    TH: ['colspan', 'rowspan', 'scope', 'abbr'],
  };

  const HTML_TAG_DETECT_RE =
    /<\/?(?:p|div|span|a|ul|ol|li|blockquote|h[1-6]|img|figure|figcaption|table|thead|tbody|tfoot|tr|td|th|caption|colgroup|col|details|summary|pre|code|br|hr|picture|source|section|article|header|footer|main|aside)\b/i;

  const USER_CONTENT_ID_PREFIX = 'user-content-';
  const SAFE_ANCHOR_TOKEN_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u;
  const MAX_ANCHOR_TOKEN_LENGTH = 200;
  const MAX_RAW_ANCHOR_LENGTH = 2048;
  const MAX_RAW_FRAGMENT_HREF_LENGTH = 2048;

  /**
   * @param {string | null | undefined} raw
   * @returns {string | null}
   */
  function normalizeUserContentId(raw) {
    if (!raw || raw.length > MAX_RAW_ANCHOR_LENGTH) return null;
    const trimmed = String(raw).trim();
    const prefixLength = USER_CONTENT_ID_PREFIX.length;
    let offset = 0;
    while (
      offset + prefixLength <= trimmed.length &&
      trimmed.slice(offset, offset + prefixLength).toLowerCase() ===
        USER_CONTENT_ID_PREFIX
    ) {
      offset += prefixLength;
    }
    const token = offset > 0 ? trimmed.slice(offset) : trimmed;
    if (
      !token ||
      token.length > MAX_ANCHOR_TOKEN_LENGTH ||
      !SAFE_ANCHOR_TOKEN_RE.test(token)
    ) {
      return null;
    }
    return USER_CONTENT_ID_PREFIX + token;
  }

  const TRACKING_SEARCH_PARAM_RE =
    /^(?:utm_|fbclid$|gclid$|mc_cid$|mc_eid$|ref$|rss$|feed$|source$)/i;

  /**
   * @param {string} hostname
   * @returns {string}
   */
  function normalizeComparableHostname(hostname) {
    return hostname.toLowerCase().replace(/^www\./, '');
  }

  /**
   * @param {string} segment
   * @returns {string}
   */
  function decodeNonDelimiterPathSegment(segment) {
    return segment
      .split(/%2[fF]/)
      .map((part) =>
        part.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
          try {
            return decodeURIComponent(run).replace(/%/g, '%25');
          } catch {
            return run.toUpperCase();
          }
        }),
      )
      .join('%2F');
  }

  /**
   * @param {string} pathname
   * @returns {string}
   */
  function normalizeComparablePathname(pathname) {
    const trimmed = pathname.replace(/\/+$/, '') || '/';
    if (trimmed === '/') return '/';
    return trimmed.split('/').map(decodeNonDelimiterPathSegment).join('/');
  }

  /**
   * @param {string} search
   * @returns {string}
   */
  function stripTrackingSearchParams(search) {
    if (!search) return '';
    const params = new URLSearchParams(search);
    /** @type {Array<[string, string]>} */
    const kept = [];
    for (const [key, val] of params.entries()) {
      if (!TRACKING_SEARCH_PARAM_RE.test(key)) {
        kept.push([key, val]);
      }
    }
    if (kept.length === 0) return '';
    kept.sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv));
    return new URLSearchParams(kept).toString();
  }

  /**
   * @param {URL} candidate
   * @param {URL} reference
   * @returns {boolean}
   */
  function urlsReferToSameDocument(candidate, reference) {
    if (
      (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') ||
      (reference.protocol !== 'http:' && reference.protocol !== 'https:')
    ) {
      return false;
    }
    if (
      normalizeComparableHostname(candidate.hostname) !==
        normalizeComparableHostname(reference.hostname) ||
      candidate.port !== reference.port
    ) {
      return false;
    }
    if (
      normalizeComparablePathname(candidate.pathname) !==
      normalizeComparablePathname(reference.pathname)
    ) {
      return false;
    }
    return (
      stripTrackingSearchParams(candidate.search) ===
      stripTrackingSearchParams(reference.search)
    );
  }

  /**
   * @param {string | null | undefined} rawHref
   * @param {string | null | undefined} [baseUrl]
   * @returns {string | null}
   */
  function extractSameDocumentFragment(rawHref, baseUrl) {
    if (!rawHref) return null;
    const rawStr = String(rawHref);
    const hashPrefixMatch = /^\s*#/.exec(rawStr);
    if (hashPrefixMatch) {
      const fragmentStart = hashPrefixMatch[0].length;
      if (rawStr.length - fragmentStart > MAX_RAW_FRAGMENT_HREF_LENGTH) {
        return '';
      }
      return rawStr.slice(fragmentStart).trim();
    }
    if (!baseUrl) return null;
    if (/^\s*(?:mailto|tel|javascript|data|blob|about):/i.test(rawStr)) {
      return null;
    }
    const hashIndex = rawStr.indexOf('#');
    if (hashIndex === -1 || hashIndex > MAX_RAW_FRAGMENT_HREF_LENGTH) {
      return null;
    }
    try {
      const base = new URL(baseUrl);
      if (base.protocol !== 'http:' && base.protocol !== 'https:') {
        return null;
      }
      if (rawStr.length - hashIndex > MAX_RAW_FRAGMENT_HREF_LENGTH) {
        const resolvedPrefix = new URL(rawStr.slice(0, hashIndex).trim(), base);
        if (urlsReferToSameDocument(resolvedPrefix, base)) {
          return '';
        }
        return null;
      }
      const trimmed = rawStr.trim();
      const resolved = new URL(trimmed, base);
      if (urlsReferToSameDocument(resolved, base)) {
        const trimmedHashIndex = trimmed.indexOf('#');
        const fragment = resolved.hash
          ? resolved.hash.slice(1)
          : trimmed.slice(trimmedHashIndex + 1);
        return fragment.trim();
      }
    } catch {
      return null;
    }
    return null;
  }

  /**
   * @param {string | null | undefined} rawHref
   * @param {string | null | undefined} [baseUrl]
   * @returns {string | null}
   */
  function normalizeFragmentHref(rawHref, baseUrl) {
    const rawFragment = extractSameDocumentFragment(rawHref, baseUrl);
    if (!rawFragment || rawFragment.length > MAX_RAW_FRAGMENT_HREF_LENGTH) {
      return null;
    }
    let decoded = rawFragment;
    try {
      decoded = decodeURIComponent(rawFragment);
    } catch {
      // Keep raw fragment when percent-encoding is malformed.
    }
    const normalizedId = normalizeUserContentId(decoded);
    return normalizedId ? '#' + normalizedId : null;
  }

  /**
   * @param {string | null | undefined} text
   * @returns {string}
   */
  function slugifyHeadingText(text) {
    const slug = String(text || '')
      .toLowerCase()
      .trim()
      .replace(/['’]/g, '')
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80)
      .replace(/-+$/g, '');
    return slug || 'section';
  }

  /**
   * @param {HTMLElement} container
   */
  function assignOfflineHeadingIds(container) {
    const headings = Array.from(container.querySelectorAll('h1, h2, h3, h4'));
    if (!headings.length) return;
    /** @type {Set<Element>} */
    const headingSet = new Set(headings);
    /** @type {Set<string>} */
    const usedIds = new Set();
    for (const el of container.querySelectorAll('[id]')) {
      if (headingSet.has(el)) continue;
      const existing = normalizeUserContentId(el.getAttribute('id'));
      if (existing) usedIds.add(existing);
    }
    for (const el of headings) {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const existing = normalizeUserContentId(el.getAttribute('id'));
      const baseId =
        existing ||
        normalizeUserContentId(slugifyHeadingText(text)) ||
        USER_CONTENT_ID_PREFIX + 'section';
      let finalId = baseId;
      if (usedIds.has(finalId)) {
        let suffix = 2;
        while (usedIds.has(baseId + '-' + suffix)) suffix += 1;
        finalId = baseId + '-' + suffix;
      }
      usedIds.add(finalId);
      el.setAttribute('id', finalId);
    }
  }

  /**
   * @param {Node} node
   * @returns {node is Element}
   */
  function isElementNode(node) {
    return node.nodeType === Node.ELEMENT_NODE;
  }

  /**
   * @param {string | null | undefined} raw
   * @returns {string}
   */
  function resolveSafeHttpHref(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return '';
      }
      if (parsed.username || parsed.password) return '';
      return parsed.href;
    } catch {
      return '';
    }
  }

  /**
   * @param {string} value
   * @returns {string}
   */
  function stripAsciiControlAndSpace(value) {
    let out = '';
    for (let i = 0; i < value.length; i += 1) {
      if (value.charCodeAt(i) > 0x20) {
        out += value[i];
      }
    }
    return out;
  }

  /**
   * @param {string | null | undefined} raw
   * @returns {boolean}
   */
  function isPlaceholderImageSrc(raw) {
    if (!raw) return true;
    const cleaned = stripAsciiControlAndSpace(
      decodeOfflineEntities(raw),
    ).toLowerCase();
    return !cleaned || /^(?:data:|blob:|about:)/.test(cleaned);
  }

  /**
   * @param {string | null | undefined} raw
   * @param {string | null | undefined} [baseUrl]
   * @returns {string | null}
   */
  function resolveSafeUrl(raw, baseUrl) {
    if (!raw) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    try {
      if (trimmed.startsWith('//')) {
        const protoBase = baseUrl
          ? new URL(trimmed, baseUrl)
          : new URL('https:' + trimmed);
        return protoBase.protocol === 'http:' || protoBase.protocol === 'https:'
          ? protoBase.href
          : null;
      }
      const parsed = new URL(trimmed, baseUrl || window.location.origin);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
        ? parsed.href
        : null;
    } catch {
      return null;
    }
  }

  /**
   * @param {string | null | undefined} raw
   * @param {string | null | undefined} [baseUrl]
   * @returns {string | null}
   */
  function resolveSafeLinkUrl(raw, baseUrl) {
    if (!raw) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    const cleaned = stripAsciiControlAndSpace(decodeOfflineEntities(trimmed));
    if (/^(?:mailto|tel):/i.test(cleaned)) {
      return trimmed;
    }
    return resolveSafeUrl(trimmed, baseUrl);
  }

  /**
   * @param {string | null | undefined} raw
   * @param {string | null | undefined} [baseUrl]
   * @returns {string | null}
   */
  function resolveSafeSrcset(raw, baseUrl) {
    if (!raw) return null;
    const tokens = String(raw).trim().split(/\s+/).filter(Boolean);
    /** @type {string[]} */
    const entries = [];
    let i = 0;
    while (i < tokens.length) {
      let urlToken = tokens[i++];
      if (urlToken === ',') continue;
      let hadTrailingComma = false;
      if (urlToken.endsWith(',')) {
        urlToken = urlToken.slice(0, -1);
        hadTrailingComma = true;
      }
      const validUrl = !isPlaceholderImageSrc(urlToken)
        ? resolveSafeUrl(urlToken, baseUrl)
        : null;
      let descriptor = '';
      if (!hadTrailingComma && i < tokens.length) {
        const next = tokens[i];
        const commaIdx = next.indexOf(',');
        const candidateDesc = commaIdx === -1 ? next : next.slice(0, commaIdx);
        if (/^(\d+(?:\.\d+)?)([wx])$/i.test(candidateDesc)) {
          descriptor = candidateDesc;
          if (commaIdx !== -1 && commaIdx < next.length - 1) {
            tokens[i] = next.slice(commaIdx + 1);
          } else {
            i++;
          }
        }
      }
      if (validUrl) {
        entries.push(descriptor ? `${validUrl} ${descriptor}` : validUrl);
      }
    }
    return entries.length ? entries.join(', ') : null;
  }

  /**
   * @param {string} source
   * @returns {boolean}
   */
  function looksLikeOfflineRawHtml(source) {
    const withoutCode = source
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`[^`\n]+`/g, '')
      .trim();
    return Boolean(withoutCode) && HTML_TAG_DETECT_RE.test(withoutCode);
  }

  /**
   * @param {HTMLElement} container
   * @param {string} text
   */
  function appendInlineCodeAndText(container, text) {
    const parts = text.split(/(`[^`\n]+`)/g);
    for (const part of parts) {
      if (!part) continue;
      if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) {
        const code = document.createElement('code');
        code.textContent = part.slice(1, -1);
        container.append(code);
      } else {
        const lines = part.split('\n');
        lines.forEach((line, idx) => {
          if (idx > 0) container.append(document.createElement('br'));
          if (line) container.append(document.createTextNode(line));
        });
      }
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
    if (!isElementNode(node)) return null;
    const tag = node.tagName.toUpperCase();
    if (NON_TEXT_TAGS.has(tag)) {
      return null;
    }
    const container = SAFE_TAGS.has(tag)
      ? document.createElement(tag.toLowerCase())
      : document.createDocumentFragment();
    if (container instanceof HTMLElement) {
      const rawId =
        node.getAttribute('id') ||
        (tag === 'A' ? node.getAttribute('name') : null);
      const safeId = normalizeUserContentId(rawId);
      if (safeId) {
        container.setAttribute('id', safeId);
      }
      for (const attr of GLOBAL_SAFE_ATTRS) {
        const val = node.getAttribute(attr);
        if (val !== null) container.setAttribute(attr, val);
      }
      const allowedTagAttrs = TAG_SAFE_ATTRS[tag];
      if (allowedTagAttrs) {
        for (const attr of allowedTagAttrs) {
          const val = node.getAttribute(attr);
          if (val !== null) container.setAttribute(attr, val);
        }
      }
      if (tag === 'TD' || tag === 'TH') {
        const rawHeaders = node.getAttribute('headers');
        if (rawHeaders && rawHeaders.length <= 4096) {
          const safeHeaders = rawHeaders
            .trim()
            .split(/\s+/, 64)
            .map((token) => normalizeUserContentId(token))
            .filter(
              /** @param {string | null} t @returns {t is string} */ (t) =>
                Boolean(t),
            );
          if (safeHeaders.length > 0) {
            container.setAttribute('headers', safeHeaders.join(' '));
          }
        }
      }
    }
    if (tag === 'A' && container instanceof HTMLElement) {
      const rawHref = node.getAttribute('href');
      if (extractSameDocumentFragment(rawHref, baseUrl) !== null) {
        const safeFragment = normalizeFragmentHref(rawHref, baseUrl);
        if (safeFragment) {
          container.setAttribute('href', safeFragment);
        }
      } else {
        const safeHref = resolveSafeLinkUrl(rawHref, baseUrl);
        if (safeHref) {
          container.setAttribute('href', safeHref);
          container.setAttribute('target', '_blank');
          container.setAttribute('rel', 'noopener noreferrer');
        }
      }
    } else if (tag === 'IMG' && container instanceof HTMLElement) {
      const primarySrc = node.getAttribute('src');
      const candidateSrc = !isPlaceholderImageSrc(primarySrc)
        ? primarySrc
        : node.getAttribute('data-src') ||
          node.getAttribute('data-lazy-src') ||
          node.getAttribute('data-original');
      const safeSrc = resolveSafeUrl(candidateSrc, baseUrl);
      const safeSrcset = resolveSafeSrcset(
        node.getAttribute('srcset') || node.getAttribute('data-srcset'),
        baseUrl,
      );
      if (!safeSrc && !safeSrcset) return null;
      if (safeSrc) container.setAttribute('src', safeSrc);
      if (safeSrcset) container.setAttribute('srcset', safeSrcset);
      if (!container.hasAttribute('alt')) {
        container.setAttribute('alt', node.getAttribute('alt') || '');
      }
      if (!container.hasAttribute('loading')) {
        container.setAttribute('loading', 'lazy');
      }
    } else if (tag === 'SOURCE' && container instanceof HTMLElement) {
      const safeSrcset = resolveSafeSrcset(
        node.getAttribute('srcset') || node.getAttribute('data-srcset'),
        baseUrl,
      );
      if (safeSrcset) {
        container.setAttribute('srcset', safeSrcset);
      }
    } else if (tag === 'PRE' && container instanceof HTMLElement) {
      if (!(container.getAttribute('tabindex') || '').trim()) {
        container.setAttribute('tabindex', '0');
      }
    }
    for (const child of node.childNodes) {
      const cleanChild = sanitizeDomNode(child, baseUrl);
      if (cleanChild) container.append(cleanChild);
    }
    if (tag === 'A' && container instanceof HTMLElement) {
      const hrefVal = (container.getAttribute('href') || '').trim();
      const childImg = container.querySelector('img');
      if (childImg && hrefVal && !(container.textContent || '').trim()) {
        if (!container.hasAttribute('aria-label')) {
          const alt = (childImg.getAttribute('alt') || '').trim();
          container.setAttribute(
            'aria-label',
            alt || hrefVal || 'Linked image',
          );
        }
        if (!hrefVal.startsWith('#') && !/^(?:mailto|tel):/i.test(hrefVal)) {
          container.setAttribute('data-image-link', 'true');
        }
      }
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
    let source = String(rawHtml || '').trim();
    if (!source) {
      container.textContent = 'This article has no cached text.';
      return;
    }
    let isHtmlPayload = looksLikeOfflineRawHtml(source);
    if (!isHtmlPayload && /^\s*&lt;[a-zA-Z]/.test(source)) {
      const decoded = decodeOfflineEntities(source);
      if (looksLikeOfflineRawHtml(decoded)) {
        source = decoded;
        isHtmlPayload = true;
      }
    }
    if (!isHtmlPayload) {
      const paragraphs = source.split(/\n{2,}/);
      for (const block of paragraphs) {
        const trimmedBlock = block.trim();
        if (!trimmedBlock) continue;
        if (trimmedBlock.startsWith('```') && trimmedBlock.endsWith('```')) {
          const pre = document.createElement('pre');
          pre.setAttribute('tabindex', '0');
          const code = document.createElement('code');
          code.textContent = trimmedBlock
            .replace(/^```[^\n]*\n?/, '')
            .replace(/\n?```$/, '');
          pre.append(code);
          container.append(pre);
          continue;
        }
        const p = document.createElement('p');
        appendInlineCodeAndText(p, trimmedBlock);
        container.append(p);
      }
      if (!container.childNodes.length) {
        const p = document.createElement('p');
        p.textContent = source;
        container.append(p);
      }
      return;
    }
    const parsed = new DOMParser().parseFromString(source, 'text/html');
    const parsedRoot =
      parsed.body && parsed.body.childNodes.length > 0 ? parsed.body : parsed;
    for (const child of parsedRoot.childNodes) {
      const clean = sanitizeDomNode(child, baseUrl);
      if (clean) container.append(clean);
    }
    assignOfflineHeadingIds(container);
    if (!container.textContent?.trim() && !container.querySelector('img')) {
      container.textContent =
        readableText(source) || 'This article has no cached text.';
    }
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
    else if (type === 'hide') {
      article.hidden = true;
      article.hide_reason =
        article.thumbs_down || article.rejected ? 'rejected' : 'manual_hide';
    } else if (type === 'restore') {
      article.hidden = false;
      article.thumbs_down = false;
      article.rejected = false;
      article.hide_reason = null;
    }
    article.updatedAt = Date.now();
  }

  /**
   * @param {string} prefix
   * @returns {string}
   */
  function createId(prefix) {
    const uuid = globalThis.crypto?.randomUUID?.();
    return `${prefix}-${uuid || `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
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
          /** @type {OfflineMutation} */
          const mutation = {
            id: createId('offline-mutation'),
            idempotencyKey: createId('offline-idempotency'),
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
    readBtn.setAttribute('data-action', 'read');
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
    saveBtn.setAttribute('data-action', 'save');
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
    hideBtn.setAttribute('data-action', 'hide');
    const isHidden = Boolean(
      article.hidden || article.thumbs_down || article.rejected,
    );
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
    if (
      link instanceof HTMLAnchorElement &&
      new URL(link.href, window.location.origin).pathname === path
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
    return !article.hidden && !article.thumbs_down && !article.rejected;
  }

  /**
   * @param {CachedArticle[]} articles
   * @param {IDBDatabase} database
   * @param {string | null} scope
   * @param {() => void} rerender
   */
  function renderArticles(articles, database, scope, rerender) {
    if (!results) return;
    const guard = createFocusGuard(results);
    const active = guard.hadFocus ? document.activeElement : null;
    const previousCards = guard.hadFocus
      ? Array.from(results.querySelectorAll('article'))
      : [];
    const previousIndex = active
      ? previousCards.findIndex((card) => isNodeWithin(card, active))
      : -1;
    const focusedCard =
      previousIndex >= 0 ? previousCards[previousIndex] : null;
    const focusedArticleId = focusedCard
      ? focusedCard.getAttribute('data-article-id')
      : null;
    const focusedAction = active ? findActionName(active, results) : null;

    results.replaceChildren();
    if (!articles.length) {
      const empty = document.createElement('p');
      empty.tabIndex = -1;
      empty.textContent = 'No cached stories in this view.';
      results.append(empty);
      guard.restore([empty, heading]);
      return;
    }
    /** @type {HTMLElement[]} */
    const renderedCards = [];
    for (const article of articles) {
      const card = document.createElement('article');
      card.setAttribute('data-article-id', article.id);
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
      renderedCards.push(card);
    }

    if (guard.shouldRestore()) {
      const keptCard = findByAttribute(
        results,
        'article',
        'data-article-id',
        focusedArticleId,
      );
      if (keptCard) {
        const matchingButton = findByAttribute(
          keptCard,
          'button',
          'data-action',
          focusedAction,
        );
        guard.restore([matchingButton, keptCard.querySelector('a'), heading]);
      } else {
        const neighborIndex =
          previousIndex >= 0
            ? Math.min(previousIndex, renderedCards.length - 1)
            : 0;
        const neighborCard = renderedCards[neighborIndex] || null;
        guard.restore([
          neighborCard ? neighborCard.querySelector('a') : null,
          heading,
        ]);
      }
    }
  }

  /**
   * @param {Element} el
   * @returns {boolean}
   */
  function hasOfflineNativeFocus(el) {
    const tag = el.tagName.toUpperCase();
    if (tag === 'A') {
      return Boolean((el.getAttribute('href') || '').trim());
    }
    if (tag === 'SUMMARY') return true;
    if (
      tag === 'BUTTON' ||
      tag === 'INPUT' ||
      tag === 'SELECT' ||
      tag === 'TEXTAREA'
    ) {
      return !el.hasAttribute('disabled');
    }
    return false;
  }

  /**
   * @param {HTMLElement} target
   * @param {HTMLElement} container
   * @returns {HTMLElement}
   */
  function resolveOfflineAnchorFocusTarget(target, container) {
    /** @type {HTMLElement} */
    let focusEl = target;
    const isLinklessEmptyAnchor =
      target.tagName.toUpperCase() === 'A' &&
      !(target.getAttribute('href') || '').trim() &&
      !(target.textContent || '').trim() &&
      !target.querySelector('img');
    if (isLinklessEmptyAnchor) {
      const headingOrSummary = target.closest(
        'h1, h2, h3, h4, h5, h6, summary',
      );
      if (
        headingOrSummary instanceof HTMLElement &&
        isNodeWithin(container, headingOrSummary)
      ) {
        focusEl = headingOrSummary;
      } else if (
        target.nextElementSibling instanceof HTMLElement &&
        isNodeWithin(container, target.nextElementSibling)
      ) {
        focusEl = target.nextElementSibling;
      } else if (
        target.parentElement instanceof HTMLElement &&
        isNodeWithin(container, target.parentElement)
      ) {
        focusEl = target.parentElement;
      }
    }
    if (
      focusEl.tabIndex < 0 &&
      !focusEl.hasAttribute('tabindex') &&
      !hasOfflineNativeFocus(focusEl)
    ) {
      focusEl.setAttribute('tabindex', '-1');
    }
    return focusEl;
  }

  /**
   * @param {HTMLElement} container
   * @param {string | null | undefined} rawHref
   * @param {string | null | undefined} baseUrl
   * @param {boolean} smooth
   * @returns {boolean}
   */
  function scrollOfflineAnchor(container, rawHref, baseUrl, smooth) {
    const rawFragment = extractSameDocumentFragment(rawHref, baseUrl);
    if (!rawFragment || rawFragment.length > MAX_RAW_FRAGMENT_HREF_LENGTH) {
      return false;
    }
    let decoded = rawFragment;
    try {
      decoded = decodeURIComponent(rawFragment);
    } catch {
      // Keep raw fragment when percent-encoding is malformed.
    }
    /** @type {string[]} */
    const candidates = [];
    const directId = normalizeUserContentId(decoded);
    if (directId) candidates.push(directId);
    const slugId = normalizeUserContentId(slugifyHeadingText(decoded));
    if (slugId && !candidates.includes(slugId)) {
      candidates.push(slugId);
    }
    /** @type {Element | null} */
    let target = null;
    for (const candidateId of candidates) {
      const escaped =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(candidateId)
          : candidateId.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
      target = container.querySelector('#' + escaped);
      if (target) break;
    }
    if (!(target instanceof HTMLElement)) return false;
    let ancestor = target.parentElement;
    while (ancestor && ancestor !== container) {
      if (ancestor.tagName === 'DETAILS' && !ancestor.hasAttribute('open')) {
        ancestor.setAttribute('open', '');
      }
      ancestor = ancestor.parentElement;
    }
    const focusEl = resolveOfflineAnchorFocusTarget(target, container);
    const prefersReduced = Boolean(
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    );
    focusEl.scrollIntoView({
      behavior: smooth && !prefersReduced ? 'smooth' : 'auto',
      block: 'start',
    });
    focusEl.focus({ preventScroll: true });
    return true;
  }

  /**
   * @param {CachedArticle[]} articles
   * @param {IDBDatabase} database
   * @param {string | null} scope
   * @param {boolean} [autoRead]
   */
  function renderReader(articles, database, scope, autoRead = true) {
    if (!results) return;
    const guard = createFocusGuard(results);
    const active = guard.hadFocus ? document.activeElement : null;
    const focusedAction = active ? findActionName(active, results) : null;

    results.replaceChildren();
    const id = decodeURIComponent(path.slice('/articles/'.length));
    const article = articles.find((item) => item.id === id);
    if (!article) {
      if (status) {
        status.textContent = 'This article is unavailable offline.';
      }
      guard.restore([heading]);
      return;
    }
    if (heading) {
      heading.textContent = article.title || 'Untitled story';
    }
    if (autoRead && !article.read) {
      if (scope) {
        article.read = true;
      }
      queueOfflineAction(database, scope, article, 'read').catch(
        () => undefined,
      );
    }
    const readerBaseUrl =
      resolveSafeHttpHref(article.external_url) || article.url;
    const body = document.createElement('div');
    body.className = 'article-body';
    renderRichBody(body, article.content || article.summary, readerBaseUrl);
    body.addEventListener('click', (event) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const target =
        event.target &&
        typeof event.target === 'object' &&
        'nodeType' in event.target &&
        isElementNode(/** @type {Node} */ (event.target))
          ? event.target
          : null;
      const anchor = target ? target.closest('a') : null;
      if (!anchor) return;
      const href = anchor.getAttribute('href') || '';
      if (extractSameDocumentFragment(href, readerBaseUrl) !== null) {
        event.preventDefault();
        scrollOfflineAnchor(body, href, readerBaseUrl, true);
      }
    });
    const rerenderReader = () => renderReader(articles, database, scope, false);
    const actionBar = createActionBar(database, scope, article, rerenderReader);
    results.append(body, actionBar);
    const matchingButton = findByAttribute(
      actionBar,
      'button',
      'data-action',
      focusedAction,
    );
    guard.restore([matchingButton, heading]);
    if (autoRead && window.location.hash) {
      scrollOfflineAnchor(body, window.location.hash, readerBaseUrl, false);
    }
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
          renderReader(ownArticles, database, scope);
        } else if (path === '/digest') {
          renderDigest(digests.filter(isOwned));
        } else if (path === '/search') {
          if (searchLabel) {
            searchLabel.hidden = false;
          }
          const rawSearch = query ? query.value.trim() : '';
          /** @type {string[]} */
          const searchTerms = [];
          /** @type {string | null} */
          let categoryOperator = null;
          /** @type {'unread' | 'saved' | 'read' | null} */
          let stateOperator = null;
          const tokenRegex = /"(?:""|[^"])*"|\S+:(?:"(?:""|[^"])*"|\S+)|\S+/g;
          for (const match of rawSearch.matchAll(tokenRegex)) {
            const token = match[0];
            if (!token.startsWith('"')) {
              const catMatch = /^category:([\s\S]+)$/i.exec(token);
              if (catMatch) {
                let rawCat = catMatch[1].trim();
                if (
                  rawCat.length >= 2 &&
                  rawCat.startsWith('"') &&
                  rawCat.endsWith('"')
                ) {
                  rawCat = rawCat.slice(1, -1).replace(/""/g, '"');
                }
                if (rawCat.trim()) {
                  categoryOperator = rawCat.trim().toLowerCase();
                  continue;
                }
              }
              const lowerToken = token.toLowerCase();
              if (
                lowerToken === 'is:unread' ||
                lowerToken === 'status:unread'
              ) {
                stateOperator = 'unread';
                continue;
              }
              if (lowerToken === 'is:saved' || lowerToken === 'status:saved') {
                stateOperator = 'saved';
                continue;
              }
              if (lowerToken === 'is:read' || lowerToken === 'status:read') {
                stateOperator = 'read';
                continue;
              }
            }
            searchTerms.push(token);
          }
          const needle = searchTerms.join(' ').trim().toLowerCase();
          const basePool =
            stateOperator === 'saved'
              ? ownArticles.filter((article) => article.saved)
              : visible;
          const filtered = basePool.filter((article) => {
            if (
              categoryOperator &&
              String(article.feed_category || '')
                .trim()
                .toLowerCase() !== categoryOperator
            ) {
              return false;
            }
            if (stateOperator === 'unread' && article.read) return false;
            if (stateOperator === 'read' && !article.read) return false;
            if (!needle) return true;
            return [
              article.title,
              article.feed_title,
              article.feed_category,
              readableText(article.content || article.summary),
            ].some((value) =>
              String(value || '')
                .toLowerCase()
                .includes(needle),
            );
          });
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
                (article.hidden || article.thumbs_down || article.rejected),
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
          const categoryFilter = (
            new URLSearchParams(location.search).get('category') || ''
          )
            .trim()
            .toLowerCase();
          const categoryVisible = categoryFilter
            ? visible.filter(
                (article) =>
                  String(article.feed_category || '')
                    .trim()
                    .toLowerCase() === categoryFilter,
              )
            : visible;
          renderArticles(
            path === '/inbox'
              ? categoryVisible.filter((article) => !article.read)
              : categoryVisible,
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
