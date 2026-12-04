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
    'HR',
    'STRONG',
    'EM',
    'B',
    'I',
    'SUP',
    'SUB',
    'SPAN',
    'DIV',
    'SECTION',
    'DETAILS',
    'SUMMARY',
    'DL',
    'DT',
    'DD',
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
    'H5',
    'H6',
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
    if (!isElementNode(node)) return null;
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
    if (container instanceof HTMLElement) {
      const rawId =
        node.getAttribute('id') ||
        (tag === 'A' ? node.getAttribute('name') : null);
      const safeId = normalizeUserContentId(rawId);
      if (safeId) {
        container.setAttribute('id', safeId);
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
        const safeHref = resolveSafeUrl(rawHref, baseUrl);
        if (safeHref) {
          container.setAttribute('href', safeHref);
          container.setAttribute('target', '_blank');
          container.setAttribute('rel', 'noopener noreferrer');
        }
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
      container.textContent = 'This article has no cached text.';
      return;
    }
    if (!/<[a-z][\s\S]*>/i.test(source)) {
      const p = document.createElement('p');
      p.textContent = source;
      container.append(p);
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
    if (type === 'read') {
      article.read = true;
      article.read_at = article.read_at || Date.now();
    } else if (type === 'unread') {
      article.read = false;
      article.read_at = null;
      if (
        (article.hide_on_open || article.hide_reason === 'hide_on_open') &&
        !article.thumbs_down &&
        !article.rejected
      ) {
        article.hidden = false;
        article.hide_on_open = false;
        article.hide_reason = null;
      }
    } else if (type === 'save') article.saved = true;
    else if (type === 'unsave') article.saved = false;
    else if (type === 'hide') {
      article.hidden = true;
      article.hide_on_open = false;
      article.hide_reason =
        article.thumbs_down || article.rejected ? 'rejected' : 'manual_hide';
    } else if (type === 'restore') {
      article.hidden = false;
      article.thumbs_down = false;
      article.rejected = false;
      article.hide_on_open = false;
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
    '/history': 'Reading history',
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
    const body = document.createElement('div');
    body.className = 'article-body';
    renderRichBody(body, article.content || article.summary, article.url);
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
      const anchor = target ? target.closest('a[href]') : null;
      if (!anchor) return;
      const href = anchor.getAttribute('href') || '';
      if (extractSameDocumentFragment(href, article.url) !== null) {
        event.preventDefault();
        scrollOfflineAnchor(body, href, article.url, true);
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
      scrollOfflineAnchor(body, window.location.hash, article.url, false);
    }
  }

  /**
   * @param {CachedDigest} entry
   * @returns {boolean}
   */
  function isAiDigestEntry(entry) {
    const payload = entry.payload;
    return (
      payload !== null &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      (payload.aiGenerated === true || payload.synthesisStatus === 'ai')
    );
  }

  /**
   * @param {CachedDigest} entry
   * @returns {boolean}
   */
  function isAuthoritativeDigestEntry(entry) {
    if (isAiDigestEntry(entry)) return true;
    const payload = entry.payload;
    return (
      payload !== null &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      (payload.synthesisStatus === 'heuristic' ||
        (payload.aiEnabled === false && payload.synthesisStatus !== 'fallback'))
    );
  }

  /**
   * @param {CachedDigest} entry
   * @returns {boolean}
   */
  function isHistoricalDigestEntry(entry) {
    const payload = entry.payload;
    return (
      payload !== null &&
      typeof payload === 'object' &&
      !Array.isArray(payload) &&
      payload.isHistorical === true
    );
  }

  /**
   * @param {CachedDigest[]} digests
   */
  function renderDigest(digests) {
    const sorted = digests.sort(
      (left, right) =>
        Number(isAuthoritativeDigestEntry(right)) -
          Number(isAuthoritativeDigestEntry(left)) ||
        Number(!isHistoricalDigestEntry(right)) -
          Number(!isHistoricalDigestEntry(left)) ||
        right.updatedAt - left.updatedAt,
    );
    const searchParams = new URLSearchParams(location.search);
    const rawDays = searchParams.get('days');
    const requestedDays =
      rawDays && /^\d+$/.test(rawDays) ? Number(rawDays) : 7;
    const requestedCategory = (searchParams.get('category') || '').trim();
    const requestedFeedId = !requestedCategory
      ? (searchParams.get('feedId') || '').trim()
      : '';
    const requestedSignature = (searchParams.get('signature') || '').trim();
    const signatureMatch = requestedSignature
      ? sorted.find((entry) => {
          const payload = entry.payload;
          return (
            payload !== null &&
            typeof payload === 'object' &&
            !Array.isArray(payload) &&
            payload.signature === requestedSignature
          );
        })
      : null;
    const liveCandidates = sorted.filter(
      (entry) => !isHistoricalDigestEntry(entry),
    );
    const windowMatches = liveCandidates.filter((entry) => {
      const payload = entry.payload;
      if (
        payload !== null &&
        typeof payload === 'object' &&
        !Array.isArray(payload)
      ) {
        const entryCat =
          typeof payload.category === 'string' ? payload.category : '';
        const entryFeed =
          typeof payload.feedId === 'string' ? payload.feedId : '';
        if (entryCat !== requestedCategory || entryFeed !== requestedFeedId) {
          return false;
        }
        return payload.windowDays === requestedDays;
      }
      return (
        !requestedCategory &&
        !requestedFeedId &&
        entry.id === 'briefing-' + requestedDays
      );
    });
    const sameScopeFallbacks =
      requestedCategory || requestedFeedId
        ? liveCandidates.filter((entry) => {
            const payload = entry.payload;
            if (
              payload === null ||
              typeof payload !== 'object' ||
              Array.isArray(payload)
            ) {
              return false;
            }
            const entryCat =
              typeof payload.category === 'string' ? payload.category : '';
            const entryFeed =
              typeof payload.feedId === 'string' ? payload.feedId : '';
            return (
              entryCat === requestedCategory && entryFeed === requestedFeedId
            );
          })
        : liveCandidates;
    const matched = requestedSignature
      ? signatureMatch
      : windowMatches.find(isAuthoritativeDigestEntry) ||
        windowMatches[0] ||
        sameScopeFallbacks[0];
    const rawPayload = matched?.payload;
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
      const rawSearchParams = new URLSearchParams(location.search);
      const rawSort = rawSearchParams.get('sort');
      const ownArticles = articles.filter(isOwned).sort((left, right) => {
        if (rawSort === 'newest') {
          return (
            (right.published_at || right.fetched_at || right.updatedAt || 0) -
              (left.published_at || left.fetched_at || left.updatedAt || 0) ||
            right.id.localeCompare(left.id)
          );
        }
        if (rawSort === 'oldest') {
          return (
            (left.published_at || left.fetched_at || left.updatedAt || 0) -
              (right.published_at ||
                right.fetched_at ||
                right.updatedAt ||
                0) || left.id.localeCompare(right.id)
          );
        }
        return (
          (right.offline_rank_score ?? -Infinity) -
            (left.offline_rank_score ?? -Infinity) ||
          (right.published_at || right.fetched_at || 0) -
            (left.published_at || left.fetched_at || 0)
        );
      });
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
          /**
           * @param {string} raw
           * @returns {string}
           */
          const unquoteToken = (raw) => {
            const trimmed = raw.trim();
            if (
              trimmed.length >= 2 &&
              trimmed.startsWith('"') &&
              trimmed.endsWith('"')
            ) {
              return trimmed.slice(1, -1).replace(/""/g, '"').trim();
            }
            return trimmed;
          };
          /** @type {string[]} */
          const searchTerms = [];
          /** @type {string[]} */
          const excludeTerms = [];
          /** @type {string | null} */
          let categoryOperator = null;
          /** @type {string[]} */
          const excludeCategories = [];
          /** @type {'unread' | 'saved' | 'read' | 'hidden' | 'rejected' | null} */
          let stateOperator = null;
          let excludeHidden = false;
          /** @type {string | null} */
          let queryError = null;
          const rawTokens = Array.from(
            rawSearch.matchAll(
              /"(?:""|[^"])*"|\S+:(?:"(?:""|[^"])*"|\S+)|\S+/g,
            ),
            (match) => match[0],
          );
          for (let i = 0; i < rawTokens.length; i += 1) {
            const rawToken = rawTokens[i];
            if (rawToken === 'OR') continue;

            let negated = false;
            let candidate = rawToken;
            if (rawToken === 'NOT') {
              if (i + 1 < rawTokens.length) {
                const next = rawTokens[i + 1];
                if (next !== 'OR' && next !== 'NOT') {
                  negated = true;
                  i += 1;
                  candidate = next;
                  if (candidate.startsWith('-') && candidate.length > 1) {
                    candidate = candidate.slice(1);
                  }
                } else {
                  continue;
                }
              } else {
                continue;
              }
            } else if (rawToken.startsWith('-') && rawToken.length > 1) {
              negated = true;
              candidate = rawToken.slice(1);
            }

            if (!candidate.startsWith('"')) {
              const opMatch = /^([a-z][a-z_]*)\s*:(.*)$/i.exec(candidate);
              if (opMatch) {
                const opName = opMatch[1].toLowerCase();
                if (opName === 'category') {
                  const normalizedCat = unquoteToken(opMatch[2])
                    .replace(/\s+/g, ' ')
                    .trim()
                    .toLowerCase();
                  if (!normalizedCat) {
                    queryError = 'category requires a value';
                    break;
                  }
                  if (negated) {
                    excludeCategories.push(normalizedCat);
                  } else {
                    categoryOperator = normalizedCat;
                  }
                  continue;
                }
                if (opName === 'is' || opName === 'status') {
                  const unquotedState = unquoteToken(opMatch[2]);
                  if (!unquotedState) {
                    queryError = `${opName} requires a value`;
                    break;
                  }
                  const stateParts = unquotedState.toLowerCase().split(',');
                  for (const rawPart of stateParts) {
                    const state = rawPart.trim();
                    if (!state) {
                      queryError = `${opName} requires a value`;
                      break;
                    }
                    if (
                      state !== 'unread' &&
                      state !== 'read' &&
                      state !== 'saved' &&
                      state !== 'hidden' &&
                      state !== 'rejected'
                    ) {
                      queryError = `Unsupported ${opName}:${state} filter`;
                      break;
                    }
                    if (negated) {
                      if (state === 'unread') {
                        stateOperator = 'read';
                        excludeHidden = false;
                      } else if (state === 'read') {
                        stateOperator = 'unread';
                        excludeHidden = false;
                      } else if (state === 'hidden') {
                        stateOperator = null;
                        excludeHidden = true;
                      } else {
                        queryError = `Unsupported -${opName}:${state} filter`;
                        break;
                      }
                    } else {
                      stateOperator = state;
                      excludeHidden = false;
                    }
                  }
                  if (queryError) break;
                  continue;
                }
              }
            }

            const cleanedTerm = unquoteToken(candidate).toLowerCase();
            if (cleanedTerm) {
              if (negated) {
                excludeTerms.push(cleanedTerm);
              } else {
                searchTerms.push(cleanedTerm);
              }
            }
          }

          if (queryError) {
            if (status) {
              status.textContent = queryError;
            }
            renderArticles([], database, scope, renderCurrentRoute);
          } else {
            const needle = searchTerms.join(' ').trim().toLowerCase();
            const filtered = ownArticles.filter((article) => {
              const isRead = Boolean(article.read);
              const isSaved = Boolean(article.saved);
              const isHidden = Boolean(article.hidden);
              const isRejected = Boolean(
                article.rejected || article.thumbs_down,
              );
              const isPureHideOnOpenRead =
                isRead &&
                article.cleared_at == null &&
                Boolean(
                  article.hide_on_open ||
                  article.hide_reason === 'hide_on_open',
                ) &&
                article.hide_reason !== 'manual_hide' &&
                article.hide_reason !== 'preference_model' &&
                article.hide_reason !== 'rejected' &&
                !isRejected;

              if (article.cleared_at != null && !isSaved) return false;
              const isFeedEnabled =
                article.feed_enabled !== false && article.feed_enabled !== 0;
              if (
                stateOperator !== 'saved' &&
                stateOperator !== 'hidden' &&
                stateOperator !== 'rejected' &&
                !isFeedEnabled
              ) {
                return false;
              }

              if (excludeHidden) {
                if (
                  isHidden ||
                  (stateOperator !== 'rejected' &&
                    stateOperator !== 'saved' &&
                    isRejected)
                ) {
                  return false;
                }
              } else if (
                stateOperator !== 'hidden' &&
                stateOperator !== 'rejected' &&
                stateOperator !== 'saved'
              ) {
                if ((isHidden && !isPureHideOnOpenRead) || isRejected) {
                  return false;
                }
              }

              if (stateOperator === 'unread' && isRead) return false;
              if (stateOperator === 'read' && !isRead) return false;
              if (stateOperator === 'saved' && !isSaved) return false;
              if (stateOperator === 'hidden' && !isHidden) return false;
              if (stateOperator === 'rejected' && !isRejected) return false;

              const articleCat = String(article.feed_category || '')
                .replace(/\s+/g, ' ')
                .trim()
                .toLowerCase();
              if (categoryOperator && articleCat !== categoryOperator) {
                return false;
              }
              if (
                excludeCategories.length > 0 &&
                excludeCategories.includes(articleCat)
              ) {
                return false;
              }

              const searchableFields = [
                article.title,
                article.feed_title,
                article.feed_category,
                readableText(article.content || article.summary),
              ].map((value) => String(value || '').toLowerCase());

              if (
                excludeTerms.some((term) =>
                  searchableFields.some((field) => field.includes(term)),
                )
              ) {
                return false;
              }
              if (!needle) return true;
              return searchableFields.some((field) => field.includes(needle));
            });

            if (stateOperator === 'read' && !needle) {
              filtered.sort(
                (left, right) =>
                  (right.read_at ||
                    right.updated_at ||
                    right.fetched_at ||
                    right.updatedAt ||
                    0) -
                    (left.read_at ||
                      left.updated_at ||
                      left.fetched_at ||
                      left.updatedAt ||
                      0) ||
                  String(right.id || '').localeCompare(String(left.id || '')),
              );
            }

            if (status) {
              status.textContent = `${filtered.length} cached ${filtered.length === 1 ? 'match' : 'matches'}`;
            }
            renderArticles(filtered, database, scope, renderCurrentRoute);
          }
        } else if (path === '/saved') {
          renderArticles(
            ownArticles.filter((article) => article.saved),
            database,
            scope,
            renderCurrentRoute,
          );
        } else if (path === '/history') {
          const historyItems = ownArticles
            .filter(
              (article) =>
                Boolean(article.read) &&
                article.cleared_at == null &&
                !article.thumbs_down &&
                !article.rejected &&
                (!article.hidden || Boolean(article.hide_on_open)),
            )
            .sort(
              (left, right) =>
                (right.read_at ||
                  right.updated_at ||
                  right.fetched_at ||
                  right.updatedAt ||
                  0) -
                  (left.read_at ||
                    left.updated_at ||
                    left.fetched_at ||
                    left.updatedAt ||
                    0) ||
                String(right.id || '').localeCompare(String(left.id || '')),
            );
          renderArticles(historyItems, database, scope, renderCurrentRoute);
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
          const unreadOnly =
            new URLSearchParams(location.search).get('unread') === '1';
          renderArticles(
            visible.filter(
              (article) =>
                typeof article.feed_id === 'string' &&
                article.feed_id.length > 0 &&
                '/feeds/' + encodeURIComponent(article.feed_id) === path &&
                (!unreadOnly || !article.read),
            ),
            database,
            scope,
            renderCurrentRoute,
          );
        } else {
          const rawCategory = (
            new URLSearchParams(location.search).get('category') || ''
          ).trim();
          const categoryFilter = rawCategory.toLowerCase();
          if (heading && rawCategory) {
            heading.textContent =
              path === '/inbox' ? rawCategory + ' inbox' : rawCategory;
          }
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
