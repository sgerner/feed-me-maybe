<script lang="ts">
  import { fromAction } from 'svelte/attachments';
  import { refreshAll } from '$app/navigation';
  import { page } from '$app/state';
  import { tick, untrack } from 'svelte';
  import { fly } from 'svelte/transition';
  import {
    MAX_ARTICLE_TAG_LENGTH,
    type UserTagSummary,
  } from '#lib/article-tags.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    clearSessionFeedToken,
    readSessionFeedToken,
    writeSessionFeedToken,
  } from '#lib/client/feed-token-session.ts';
  import SpinnerButton from '#lib/components/SpinnerButton.svelte';
  import { parseSavedArticleSort } from '#lib/constants/article-sort.ts';
  import { OFFLINE_PRIVATE_DATA_CLEARED_EVENT } from '#lib/offline/index.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import {
    buildSyndicationUrl,
    isValidFeedTokenSecret,
    normalizeSyndicationFormat,
    SYNDICATION_FORMAT_LABELS,
    type ReadTokenScope,
    type SyndicationFormat,
    type SyndicationStreamKind,
  } from '#lib/syndication.ts';
  import {
    createFocusGuard,
    escapeDismiss,
    findElementById,
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';

  type TokenRecord = {
    id: string;
    userId?: string;
    name: string;
    tokenPrefix: string;
    scope: ReadTokenScope;
    lastUsedAt: number | null;
    createdAt: number;
  };

  type SavedSearchOption = {
    id: string;
    name: string;
    query: string;
    sort: 'recent' | 'oldest' | 'relevance';
  };

  let {
    data,
  }: {
    data: {
      tokens: TokenRecord[];
      categories: string[];
      savedSearches: SavedSearchOption[];
      tags?: UserTagSummary[];
    };
  } = $props();

  const SCOPE_OPTIONS: ReadonlyArray<{
    value: ReadTokenScope;
    label: string;
    badge: string;
    description: string;
  }> = [
    {
      value: 'feeds',
      label: 'Outbound Feeds Only',
      badge: 'Feeds only',
      description:
        'Read access to RSS 2.0, Atom 1.0, and JSON Feed 1.1 streams under /syndication/* via ?token= or request headers.',
    },
    {
      value: 'api',
      label: 'Read-Only API + Outbound Feeds',
      badge: 'Read API + Feeds',
      description:
        'GET and HEAD access to /api/articles, /api/search, /api/searches, and /api/digest via Bearer or X-Auth-Token headers, plus all outbound feeds.',
    },
  ];

  const STREAM_OPTIONS: ReadonlyArray<{
    value: SyndicationStreamKind;
    label: string;
    description: string;
  }> = [
    {
      value: 'saved',
      label: 'Saved Articles',
      description: 'Your bookmarked stories ordered newest saved first.',
    },
    {
      value: 'tag',
      label: 'Tag Stream',
      description: 'Stories carrying one of your personal article tags.',
    },
    {
      value: 'category',
      label: 'Category Stream',
      description: 'Stories from enabled feeds in a specific category.',
    },
    {
      value: 'search',
      label: 'Saved Search or Query',
      description: 'Stories matching a saved search ID or live search query.',
    },
    {
      value: 'briefing',
      label: 'Weekly Digest / Briefing',
      description: 'Top ranked briefing stories across a rolling day window.',
    },
  ];

  const FORMAT_OPTIONS: ReadonlyArray<{
    value: SyndicationFormat;
    label: string;
  }> = [
    { value: 'rss', label: SYNDICATION_FORMAT_LABELS.rss },
    { value: 'atom', label: SYNDICATION_FORMAT_LABELS.atom },
    { value: 'json', label: SYNDICATION_FORMAT_LABELS.json },
  ];

  const BRIEFING_DAYS_OPTIONS = [1, 3, 7, 14, 30] as const;

  function parseInitialStream(raw: string | null): SyndicationStreamKind {
    if (
      raw === 'saved' ||
      raw === 'tag' ||
      raw === 'category' ||
      raw === 'search' ||
      raw === 'briefing'
    ) {
      return raw;
    }
    return 'saved';
  }

  function parseInitialDays(raw: string | null): number {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 30) {
      return parsed;
    }
    return 7;
  }

  const initialParams = untrack(() => page.url.searchParams);
  const initialCategories = untrack(() => data.categories ?? []);
  const initialSearches = untrack(() => data.savedSearches ?? []);
  const initialTags = untrack(() => data.tags ?? []);

  let tokenName = $state('');
  let tokenScope = $state<ReadTokenScope>('feeds');
  let createError = $state('');
  let createErrorField = $state<'name' | 'scope' | 'form' | null>(null);
  let isCreating = $state(false);
  let createFormEl = $state<HTMLFormElement | null>(null);
  let createSubmitBtnEl = $state<HTMLButtonElement | null>(null);

  let revealedSecret = $state<string | null>(null);
  let revealedToken = $state<TokenRecord | null>(null);
  let copiedSecret = $state(false);

  let confirmingRevokeId = $state<string | null>(null);
  let revokingId = $state<string | null>(null);
  let actionError = $state('');

  const initialSearchIdParam = initialParams.get('searchId')?.trim() || '';
  const initialQueryParam = initialParams.get('q')?.trim() || '';
  const initialTagParam = initialParams.get('tag')?.trim() || '';

  const initialStream = parseInitialStream(initialParams.get('stream'));
  const initialUnreadParam = initialParams.get('unread') === '1';

  let builderStream = $state<SyndicationStreamKind>(initialStream);
  let builderFormat = $state<SyndicationFormat>(
    normalizeSyndicationFormat(initialParams.get('format')) ?? 'rss',
  );
  let builderSavedTag = $state(
    initialStream === 'saved' ? initialTagParam : '',
  );
  let builderSavedUnread = $state(
    initialStream === 'saved' && initialUnreadParam,
  );
  let builderSavedSort = $state<'newest' | 'ranked' | 'oldest'>(
    initialStream === 'saved'
      ? parseSavedArticleSort(initialParams.get('sort'))
      : 'newest',
  );
  let builderTag = $state(initialTagParam || initialTags[0]?.tag || '');
  let builderTagUnread = $state(initialStream === 'tag' && initialUnreadParam);
  let builderTagSort = $state<'newest' | 'ranked' | 'oldest'>(
    initialStream === 'tag'
      ? initialParams.get('sort') === 'ranked'
        ? 'ranked'
        : initialParams.get('sort') === 'oldest'
          ? 'oldest'
          : 'newest'
      : 'newest',
  );
  let builderCategory = $state(
    initialParams.get('category')?.trim() || initialCategories[0] || '',
  );
  let builderCategoryUnread = $state(
    initialStream === 'category' && initialUnreadParam,
  );
  let builderCategorySort = $state<'newest' | 'ranked' | 'oldest'>(
    initialParams.get('sort') === 'ranked'
      ? 'ranked'
      : initialParams.get('sort') === 'oldest'
        ? 'oldest'
        : 'newest',
  );
  let builderSearchMode = $state<'saved' | 'query'>(
    initialSearchIdParam
      ? 'saved'
      : initialQueryParam
        ? 'query'
        : initialSearches.length > 0
          ? 'saved'
          : 'query',
  );
  let builderSearchId = $state(
    initialSearchIdParam || initialSearches[0]?.id || '',
  );
  let builderSearchQuery = $state(initialQueryParam || 'is:saved');
  let builderSearchSort = $state<'recent' | 'oldest' | 'relevance'>(
    initialParams.get('sort') === 'relevance'
      ? 'relevance'
      : initialParams.get('sort') === 'oldest'
        ? 'oldest'
        : 'recent',
  );
  let builderBriefingDays = $state<number>(
    parseInitialDays(initialParams.get('days')),
  );
  let builderBriefingCategory = $state(
    initialParams.get('stream') === 'briefing'
      ? initialParams.get('category')?.trim() || ''
      : '',
  );
  const builderBriefingFeedId =
    initialParams.get('stream') === 'briefing'
      ? initialParams.get('feedId')?.trim() || ''
      : '';
  let builderToken = $state(readSessionFeedToken());
  let copiedBuilderUrl = $state(false);
  let isCreatingBuilderToken = $state(false);
  let builderTokenError = $state('');

  const hasAttachedToken = $derived(isValidFeedTokenSecret(builderToken));

  $effect(() => {
    if (typeof window === 'undefined') return;
    if (!untrack(() => builderToken.trim())) {
      const cached = readSessionFeedToken();
      if (cached) {
        builderToken = cached;
      }
    }
    const handlePrivateDataCleared = () => {
      builderToken = '';
      revealedSecret = null;
      revealedToken = null;
    };
    window.addEventListener(
      OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
      handlePrivateDataCleared,
    );
    return () => {
      window.removeEventListener(
        OFFLINE_PRIVATE_DATA_CLEARED_EVENT,
        handlePrivateDataCleared,
      );
    };
  });

  const tokens = $derived<TokenRecord[]>(data.tokens ?? []);
  const categories = $derived<string[]>(data.categories ?? []);
  const savedSearches = $derived<SavedSearchOption[]>(data.savedSearches ?? []);
  const tags = $derived<UserTagSummary[]>(data.tags ?? []);

  const currentOrigin = $derived(page.url.origin || 'http://localhost:3000');

  const generatedFeedUrl = $derived.by(() => {
    if (builderStream === 'saved') {
      return buildSyndicationUrl(currentOrigin, {
        stream: 'saved',
        format: builderFormat,
        tag: builderSavedTag.trim() || null,
        unread: builderSavedUnread,
        sort: builderSavedSort === 'newest' ? null : builderSavedSort,
        token: builderToken,
      });
    }
    if (builderStream === 'tag') {
      return buildSyndicationUrl(currentOrigin, {
        stream: 'tag',
        format: builderFormat,
        tag: builderTag.trim() || 'systems',
        unread: builderTagUnread,
        sort: builderTagSort === 'newest' ? null : builderTagSort,
        token: builderToken,
      });
    }
    if (builderStream === 'category') {
      return buildSyndicationUrl(currentOrigin, {
        stream: 'category',
        format: builderFormat,
        category: builderCategory.trim() || 'Tech',
        unread: builderCategoryUnread,
        sort: builderCategorySort === 'newest' ? null : builderCategorySort,
        token: builderToken,
      });
    }
    if (builderStream === 'search') {
      if (builderSearchMode === 'saved' && builderSearchId.trim()) {
        return buildSyndicationUrl(currentOrigin, {
          stream: 'search',
          format: builderFormat,
          searchId: builderSearchId.trim(),
          token: builderToken,
        });
      }
      return buildSyndicationUrl(currentOrigin, {
        stream: 'search',
        format: builderFormat,
        query: builderSearchQuery.trim() || 'is:saved',
        sort: builderSearchSort,
        token: builderToken,
      });
    }
    return buildSyndicationUrl(currentOrigin, {
      stream: 'briefing',
      format: builderFormat,
      days: builderBriefingDays,
      category: builderBriefingCategory.trim() || null,
      feedId: builderBriefingCategory.trim()
        ? null
        : builderBriefingFeedId.trim() || null,
      token: builderToken,
    });
  });

  const builderValidationHint = $derived.by(() => {
    if (builderStream === 'tag' && !builderTag.trim()) {
      return 'Enter or select a tag name (previewing "systems").';
    }
    if (builderStream === 'category' && !builderCategory.trim()) {
      return 'Enter or select a category name (previewing "Tech").';
    }
    if (
      builderStream === 'search' &&
      builderSearchMode === 'saved' &&
      !builderSearchId.trim()
    ) {
      return 'Select a saved search or switch to a custom query.';
    }
    if (
      builderStream === 'search' &&
      builderSearchMode === 'query' &&
      !builderSearchQuery.trim()
    ) {
      return 'Enter a search query (previewing "is:saved").';
    }
    if (!builderToken.trim()) {
      return 'Click Create and attach feeds token or paste an existing fmm_ secret above before copying so external readers do not receive HTTP 401.';
    }
    if (!hasAttachedToken) {
      return 'Enter a valid fmm_ read token secret or click Create and attach feeds token above.';
    }
    return '';
  });

  function formatTimestamp(ms: number | null | undefined): string {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
      return 'Never';
    }
    try {
      return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date(ms));
    } catch {
      return new Date(ms).toISOString();
    }
  }

  function scopeBadgeLabel(scope: ReadTokenScope): string {
    return scope === 'api' ? 'Read API + Feeds' : 'Feeds only';
  }

  async function copyTextToClipboard(text: string): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // Fall through to textarea fallback.
      }
    }
    if (typeof document === 'undefined') return false;
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', 'true');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  }

  async function handleCreateToken(event: SubmitEvent) {
    event.preventDefault();
    if (isCreating) return;

    const trimmedName = tokenName.trim();
    if (!trimmedName) {
      createError = 'Enter a label for this token.';
      createErrorField = 'name';
      return;
    }

    const form =
      (event.currentTarget as HTMLFormElement | null) ?? createFormEl;
    const activeEl =
      typeof document !== 'undefined'
        ? (document.activeElement as HTMLElement | null)
        : null;
    const submitOrigin =
      (activeEl && activeEl !== form && form?.contains(activeEl)
        ? activeEl
        : null) ??
      event.submitter ??
      createSubmitBtnEl;
    const focusGuard = createFocusGuard(submitOrigin ?? form);

    isCreating = true;
    createError = '';
    createErrorField = null;
    actionError = '';

    let created = false;
    try {
      const res = await fetchWithCsrf('/api/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: trimmedName,
          scope: tokenScope,
        }),
      });

      const body = (await res.json().catch(() => ({}))) as {
        token?: TokenRecord;
        secret?: string;
        error?: string;
        field?: 'name' | 'scope';
      };

      if (!res.ok || !body.secret || !body.token) {
        createError = body.error || 'Failed to create read token.';
        createErrorField = body.field ?? 'form';
        addToast(createError, 'error');
      } else {
        created = true;
        revealedSecret = body.secret;
        revealedToken = body.token;
        copiedSecret = false;
        builderToken = body.secret;
        if (body.token.scope === 'feeds') {
          writeSessionFeedToken(body.secret);
        }
        tokenName = '';
        addToast(`Created token "${body.token.name}"`, 'success');
        await refreshAll();
      }
    } catch {
      createError =
        'Could not create token. Check your connection and try again.';
      createErrorField = 'form';
      addToast(createError, 'error');
    } finally {
      isCreating = false;
    }

    await tick();
    if (created) {
      focusGuard.restore([
        () => findElementById('created-token-secret-heading'),
        () => createSubmitBtnEl,
        () => findElementById('token-name'),
      ]);
    } else {
      focusGuard.retain([
        () => createSubmitBtnEl,
        () => findElementById('token-name'),
      ]);
    }
  }

  function defaultBuilderTokenName(): string {
    if (builderStream === 'tag' && builderTag.trim()) {
      return `RSS Reader (#${builderTag.trim()})`.slice(0, 120);
    }
    if (builderStream === 'saved' && builderSavedTag.trim()) {
      return `RSS Reader (Saved #${builderSavedTag.trim()})`.slice(0, 120);
    }
    if (builderStream === 'category' && builderCategory.trim()) {
      return `RSS Reader (${builderCategory.trim()})`.slice(0, 120);
    }
    if (builderStream === 'search') {
      return 'RSS Reader (Search)';
    }
    if (builderStream === 'briefing') {
      return 'RSS Reader (Briefing)';
    }
    return 'RSS Reader (Saved)';
  }

  async function handleCreateAndAttachFeedsToken(trigger?: HTMLElement | null) {
    if (isCreatingBuilderToken) return;
    const focusGuard = createFocusGuard(
      trigger ??
        document.querySelector<HTMLButtonElement>(
          '[data-create-and-attach-token]',
        ),
    );
    isCreatingBuilderToken = true;
    builderTokenError = '';

    let created = false;
    try {
      const res = await fetchWithCsrf('/api/tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: defaultBuilderTokenName(),
          scope: 'feeds',
        }),
      });

      const body = (await res.json().catch(() => ({}))) as {
        token?: TokenRecord;
        secret?: string;
        error?: string;
      };

      if (!res.ok || !body.secret || !body.token) {
        builderTokenError = body.error || 'Failed to create feeds token.';
        addToast(builderTokenError, 'error');
      } else {
        created = true;
        builderToken = body.secret;
        writeSessionFeedToken(body.secret);
        revealedSecret = body.secret;
        revealedToken = body.token;
        copiedSecret = false;
        addToast(`Created and attached "${body.token.name}"`, 'success');
        await refreshAll();
      }
    } catch {
      builderTokenError =
        'Could not create feeds token. Check your connection and try again.';
      addToast(builderTokenError, 'error');
    } finally {
      isCreatingBuilderToken = false;
    }

    await tick();
    if (created) {
      focusGuard.restore([
        () =>
          document.querySelector<HTMLButtonElement>(
            '[data-copy-builder-feed-url]',
          ),
        () =>
          document.querySelector<HTMLButtonElement>(
            '[data-create-and-attach-token]',
          ),
      ]);
    } else {
      focusGuard.retain([
        () =>
          document.querySelector<HTMLButtonElement>(
            '[data-create-and-attach-token]',
          ),
        () => findElementById('builder-token'),
      ]);
    }
  }

  async function dismissRevealedSecret(trigger?: HTMLElement | null) {
    const focusGuard = createFocusGuard(trigger);
    revealedSecret = null;
    revealedToken = null;
    await tick();
    focusGuard.restore([
      () => findElementById('create-token-heading'),
      () => findElementById('token-name'),
      () => findElementById('active-tokens-heading'),
    ]);
  }

  async function handleCopySecret() {
    if (!revealedSecret) return;
    const ok = await copyTextToClipboard(revealedSecret);
    if (ok) {
      copiedSecret = true;
      addToast('Copied token secret to clipboard', 'success');
      setTimeout(() => {
        copiedSecret = false;
      }, 2500);
    } else {
      addToast(
        'Could not access clipboard — select and copy manually',
        'error',
      );
    }
  }

  async function handleCopyBuilderUrl() {
    if (!hasAttachedToken) return;
    const ok = await copyTextToClipboard(generatedFeedUrl);
    if (ok) {
      copiedBuilderUrl = true;
      addToast('Copied outbound feed URL to clipboard', 'success');
      setTimeout(() => {
        copiedBuilderUrl = false;
      }, 2500);
    } else {
      addToast(
        'Could not access clipboard — select and copy manually',
        'error',
      );
    }
  }

  async function promptRevoke(id: string) {
    confirmingRevokeId = id;
    actionError = '';
    await tick();
    document
      .querySelector<HTMLButtonElement>(`[data-token-confirm-revoke="${id}"]`)
      ?.focus();
  }

  async function cancelRevoke(id: string) {
    if (revokingId === id) return;
    confirmingRevokeId = null;
    await tick();
    document
      .querySelector<HTMLButtonElement>(`[data-token-revoke="${id}"]`)
      ?.focus();
  }

  async function confirmRevoke(
    token: TokenRecord,
    trigger?: HTMLElement | null,
  ) {
    if (revokingId === token.id) return;
    const index = tokens.findIndex((item) => item.id === token.id);
    const focusGuard = createFocusGuard(
      trigger ??
        document.querySelector<HTMLButtonElement>(
          `[data-token-confirm-revoke="${token.id}"]`,
        ),
    );
    revokingId = token.id;
    actionError = '';

    let revoked = false;
    try {
      const res = await fetchWithCsrf(
        `/api/tokens/${encodeURIComponent(token.id)}`,
        { method: 'DELETE' },
      );

      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        const message = err.error || 'Failed to revoke token.';
        actionError = message;
        addToast(message, 'error');
      } else {
        revoked = true;
        if (
          revealedToken?.id === token.id ||
          readSessionFeedToken().startsWith(token.tokenPrefix)
        ) {
          clearSessionFeedToken();
        }
        if (
          builderToken.trim().startsWith(token.tokenPrefix) ||
          (revealedToken?.id === token.id && builderToken === revealedSecret)
        ) {
          builderToken = '';
        }
        if (revealedToken?.id === token.id) {
          revealedSecret = null;
          revealedToken = null;
        }
        confirmingRevokeId = null;
        addToast(`Revoked token "${token.name}"`, 'success');
        await refreshAll();
      }
    } catch {
      actionError = 'Failed to revoke token.';
      addToast(actionError, 'error');
    } finally {
      revokingId = null;
    }

    await tick();
    if (revoked) {
      focusGuard.restore([
        () => {
          const revokeButtons = Array.from(
            document.querySelectorAll<HTMLButtonElement>('[data-token-revoke]'),
          );
          return (
            revokeButtons[Math.min(index, revokeButtons.length - 1)] ?? null
          );
        },
        () => findElementById('active-tokens-heading'),
      ]);
    } else {
      focusGuard.retain([
        () =>
          document.querySelector<HTMLButtonElement>(
            `[data-token-confirm-revoke="${token.id}"]`,
          ),
        () => findElementById('active-tokens-heading'),
      ]);
    }
  }
</script>

<svelte:head>
  <title>Tokens · Feed Me Maybe</title>
</svelte:head>

<div class="space-y-6">
  {#if revealedSecret && revealedToken}
    <section
      class="glass-card border border-[var(--fmm-warning-border)] bg-warning-500/[0.06] p-5 md:p-6"
      aria-labelledby="created-token-secret-heading"
      in:fly={{ y: 8, duration: 240 }}
    >
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2
            id="created-token-secret-heading"
            tabindex="-1"
            class="text-sm font-semibold text-[var(--fmm-warning-fg)]"
          >
            Save token secret for "{revealedToken.name}" now
          </h2>
          <p class="mt-1 text-xs text-[var(--fmm-ink-secondary)]">
            This secret is shown only once. Feed Me Maybe stores only its
            SHA-256 digest and prefix (<code>
              {revealedToken.tokenPrefix}…
            </code>), so it cannot be recovered after you leave this page.
          </p>
        </div>
        <span
          class="rounded-none border border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--fmm-warning-fg)]"
        >
          {scopeBadgeLabel(revealedToken.scope)}
        </span>
      </div>

      <div
        class="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center"
        role="group"
        aria-label="New token secret actions"
      >
        <input
          id="created-token-secret-value"
          data-created-token-secret
          type="text"
          readonly
          value={revealedSecret}
          aria-label="Newly generated token secret"
          class="input glass-input flex-1 font-mono text-xs text-[var(--fmm-accent-fg)]"
          onclick={(event) => event.currentTarget.select()}
        />
        <div class="flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="btn preset-filled-primary-500 h-9 px-3 text-xs"
            onclick={() => void handleCopySecret()}
          >
            {copiedSecret ? 'Copied token' : 'Copy token'}
          </button>
          <button
            type="button"
            class="btn preset-tonal h-9 px-3 text-xs"
            onclick={(event) => void dismissRevealedSecret(event.currentTarget)}
          >
            Dismiss
          </button>
        </div>
      </div>
    </section>
  {/if}

  <section
    class="glass-card p-5 md:p-6"
    aria-labelledby="create-token-heading"
    in:fly={{ y: 12, duration: 320 }}
  >
    <h2
      id="create-token-heading"
      tabindex="-1"
      class="mb-1 flex items-center gap-2 text-sm font-semibold text-[var(--fmm-ink)]"
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path
          d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"
        />
      </svg>
      Create Read Token
    </h2>
    <p class="mb-4 text-xs text-[var(--fmm-ink-muted)]">
      Issue revocable read-only tokens for external RSS readers, automation
      scripts, and personal dashboards without sharing your admin session.
    </p>

    <form
      bind:this={createFormEl}
      class="grid gap-4"
      onsubmit={handleCreateToken}
      aria-describedby={createError && createErrorField === 'form'
        ? 'token-create-error'
        : undefined}
    >
      <label class="label" for="token-name">
        <span
          class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
        >
          Token Label
        </span>
        <input
          id="token-name"
          type="text"
          bind:value={tokenName}
          oninput={() => {
            if (createErrorField === 'name' || createErrorField === 'form') {
              createError = '';
              createErrorField = null;
            }
          }}
          placeholder="e.g. NetNewsWire iPhone or Raycast Digest"
          maxlength="120"
          required
          class="input glass-input text-sm"
          aria-invalid={createErrorField === 'name' ? 'true' : undefined}
          aria-describedby={createErrorField === 'name'
            ? 'token-name-help token-create-error'
            : 'token-name-help'}
        />
        <span
          id="token-name-help"
          class="mt-1 block text-xs text-[var(--fmm-ink-muted)]"
        >
          Required. Name the app or device so you can audit or revoke it
          independently.
        </span>
      </label>

      <fieldset class="space-y-2">
        <legend class="text-xs font-medium text-[var(--fmm-ink-secondary)]">
          Access Scope
        </legend>
        <div class="grid gap-2.5 sm:grid-cols-2">
          {#each SCOPE_OPTIONS as option (option.value)}
            <label
              class="flex cursor-pointer items-start gap-2.5 rounded-none border p-3 text-xs transition {tokenScope ===
              option.value
                ? 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-ink)]'
                : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] text-[var(--fmm-ink-muted)] hover:border-[var(--fmm-rule)]'}"
            >
              <input
                type="radio"
                name="token-scope"
                value={option.value}
                bind:group={tokenScope}
                class="radio mt-0.5"
              />
              <span class="block">
                <span class="block font-semibold text-[var(--fmm-ink)]">
                  {option.label}
                </span>
                <span
                  class="mt-1 block leading-relaxed text-[var(--fmm-ink-muted)]"
                >
                  {option.description}
                </span>
              </span>
            </label>
          {/each}
        </div>
      </fieldset>

      {#if createError}
        <p
          id="token-create-error"
          class="text-sm text-[var(--fmm-error-fg)]"
          role="alert"
        >
          {createError}
        </p>
      {/if}

      <div>
        <SpinnerButton
          bind:buttonEl={createSubmitBtnEl}
          type="submit"
          busy={isCreating}
          label="Create token"
          busyLabel="Creating token…"
          baseClass="btn preset-filled-primary-500 inline-flex h-10 items-center justify-center gap-2 px-4 text-sm"
        />
      </div>
    </form>
  </section>

  <section
    class="glass-card p-5 md:p-6"
    aria-labelledby="active-tokens-heading"
    in:fly={{ y: 12, duration: 320, delay: 40 }}
  >
    <div class="mb-4 flex flex-wrap items-center justify-between gap-2">
      <h2
        id="active-tokens-heading"
        tabindex="-1"
        class="text-sm font-semibold text-[var(--fmm-ink)]"
      >
        Active Read Tokens ({tokens.length})
      </h2>
      <span class="text-xs text-[var(--fmm-ink-muted)]">
        Revoking deletes the SHA-256 digest immediately
      </span>
    </div>

    {#if actionError}
      <p class="mb-3 text-sm text-[var(--fmm-error-fg)]" role="alert">
        {actionError}
      </p>
    {/if}

    {#if tokens.length === 0}
      <div
        class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-6 text-center"
      >
        <p class="text-sm font-medium text-[var(--fmm-ink-secondary)]">
          No active read tokens
        </p>
        <p class="mt-1 text-xs text-[var(--fmm-ink-muted)]">
          Create a token above to subscribe to outbound RSS, Atom, or JSON Feeds
          or query the read-only API.
        </p>
      </div>
    {:else}
      <div class="space-y-2.5">
        {#each tokens as token (token.id)}
          <div
            class="flex flex-col justify-between gap-3 rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3.5 sm:flex-row sm:items-center"
            data-token-row={token.id}
          >
            <div class="min-w-0 space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-semibold text-[var(--fmm-ink)] break-words">
                  {token.name}
                </span>
                <code
                  class="rounded-none bg-[var(--fmm-surface-hover)] px-2 py-0.5 font-mono text-[11px] text-[var(--fmm-accent-fg)]"
                >
                  {token.tokenPrefix}…
                </code>
                <span
                  class="rounded-none border px-2.5 py-0.5 text-[11px] font-medium {token.scope ===
                  'api'
                    ? 'border-secondary-400/40 bg-secondary-500/15 text-secondary-200'
                    : 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]'}"
                >
                  {scopeBadgeLabel(token.scope)}
                </span>
              </div>
              <div
                class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--fmm-ink-muted)]"
              >
                <span>Created: {formatTimestamp(token.createdAt)}</span>
                <span data-token-last-used={token.id}>
                  Last used: {formatTimestamp(token.lastUsedAt)}
                </span>
              </div>
            </div>

            <div class="flex shrink-0 flex-wrap items-center gap-2">
              {#if confirmingRevokeId === token.id}
                <div
                  class="flex flex-wrap items-center gap-2"
                  role="group"
                  aria-label={`Confirm revoking token ${token.name}`}
                  {@attach fromAction(escapeDismiss, () => ({
                    enabled: revokingId !== token.id,
                    onEscape: () => {
                      if (
                        revokingId === token.id ||
                        document.querySelector('[aria-modal="true"]')
                      ) {
                        return;
                      }
                      void cancelRevoke(token.id);
                    },
                  }))}
                >
                  <SpinnerButton
                    data-token-confirm-revoke={token.id}
                    busy={revokingId === token.id}
                    label="Confirm revoke"
                    busyLabel="Revoking…"
                    aria-label={`Confirm revoke ${token.name}`}
                    baseClass="btn preset-filled-error-500 inline-flex h-8 items-center justify-center gap-1.5 px-3 text-xs"
                    onclick={(event) =>
                      void confirmRevoke(token, event.currentTarget)}
                  />
                  <button
                    type="button"
                    aria-disabled={revokingId === token.id}
                    aria-label={`Cancel revoke ${token.name}`}
                    class="btn preset-tonal h-8 px-3 text-xs"
                    onclick={(event) => {
                      if (
                        guardAriaDisabledClick(event, revokingId === token.id)
                      ) {
                        return;
                      }
                      void cancelRevoke(token.id);
                    }}
                    onkeydown={(event) => {
                      guardAriaDisabledKeydown(event, revokingId === token.id);
                    }}
                  >
                    Cancel
                  </button>
                </div>
              {:else}
                <button
                  type="button"
                  data-token-revoke={token.id}
                  aria-label={`Revoke ${token.name}`}
                  class="btn preset-tonal-error h-8 px-3 text-xs"
                  onclick={() => void promptRevoke(token.id)}
                >
                  Revoke
                </button>
              {/if}
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </section>

  <section
    class="glass-card p-5 md:p-6"
    aria-labelledby="feed-builder-heading"
    in:fly={{ y: 12, duration: 320, delay: 80 }}
  >
    <h2
      id="feed-builder-heading"
      tabindex="-1"
      class="mb-1 text-sm font-semibold text-[var(--fmm-ink)]"
    >
      Feed URL Builder
    </h2>
    <p class="mb-4 text-xs text-[var(--fmm-ink-muted)]">
      Build authenticated RSS 2.0, Atom 1.0, or JSON Feed 1.1 subscription URLs
      for any external feed reader, newsletter tool, or automation workflow.
    </p>

    <div class="grid gap-4">
      <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <label class="label" for="builder-stream">
          <span
            class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
          >
            Curated Stream
          </span>
          <select
            id="builder-stream"
            bind:value={builderStream}
            class="select glass-input text-sm"
          >
            {#each STREAM_OPTIONS as option (option.value)}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
        </label>

        <label class="label" for="builder-format">
          <span
            class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
          >
            Syndication Format
          </span>
          <select
            id="builder-format"
            bind:value={builderFormat}
            class="select glass-input text-sm"
          >
            {#each FORMAT_OPTIONS as option (option.value)}
              <option value={option.value}>{option.label}</option>
            {/each}
          </select>
        </label>
      </div>

      <datalist id="builder-tag-options">
        {#each tags as item (item.normalizedTag)}
          <option value={item.tag}></option>
        {/each}
      </datalist>

      {#if builderStream === 'saved'}
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <label class="label" for="builder-saved-tag">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Tag Filter (Optional)
            </span>
            <input
              id="builder-saved-tag"
              type="text"
              list="builder-tag-options"
              maxlength={MAX_ARTICLE_TAG_LENGTH}
              bind:value={builderSavedTag}
              placeholder="All tags"
              class="input glass-input text-sm"
            />
          </label>

          <label class="label" for="builder-saved-filter">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Filter
            </span>
            <select
              id="builder-saved-filter"
              bind:value={
                () => (builderSavedUnread ? 'unread' : 'all'),
                (nextValue) => {
                  builderSavedUnread = nextValue === 'unread';
                }
              }
              class="select glass-input text-sm"
            >
              <option value="all">All saved articles</option>
              <option value="unread">Unread saved only</option>
            </select>
          </label>

          <label class="label" for="builder-saved-sort">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Order
            </span>
            <select
              id="builder-saved-sort"
              bind:value={builderSavedSort}
              class="select glass-input text-sm"
            >
              <option value="newest">Newest saved first</option>
              <option value="ranked">AI ranked</option>
              <option value="oldest">Oldest saved first</option>
            </select>
          </label>
        </div>
      {:else if builderStream === 'tag'}
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <label class="label" for="builder-tag">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Tag
            </span>
            <input
              id="builder-tag"
              type="text"
              list="builder-tag-options"
              maxlength={MAX_ARTICLE_TAG_LENGTH}
              bind:value={builderTag}
              placeholder="e.g. systems or read-later"
              class="input glass-input text-sm"
            />
          </label>

          <label class="label" for="builder-tag-filter">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Filter
            </span>
            <select
              id="builder-tag-filter"
              bind:value={
                () => (builderTagUnread ? 'unread' : 'all'),
                (nextValue) => {
                  builderTagUnread = nextValue === 'unread';
                }
              }
              class="select glass-input text-sm"
            >
              <option value="all">All stories</option>
              <option value="unread">Unread only</option>
            </select>
          </label>

          <label class="label" for="builder-tag-sort">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Order
            </span>
            <select
              id="builder-tag-sort"
              bind:value={builderTagSort}
              class="select glass-input text-sm"
            >
              <option value="newest">Newest first</option>
              <option value="ranked">AI ranked</option>
              <option value="oldest">Oldest first</option>
            </select>
          </label>
        </div>
      {:else if builderStream === 'category'}
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <label class="label" for="builder-category">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Category
            </span>
            <input
              id="builder-category"
              type="text"
              list="builder-category-options"
              bind:value={builderCategory}
              placeholder="e.g. Systems or Tech"
              class="input glass-input text-sm"
            />
            <datalist id="builder-category-options">
              {#each categories as category (category)}
                <option value={category}></option>
              {/each}
            </datalist>
          </label>

          <label class="label" for="builder-category-filter">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Filter
            </span>
            <select
              id="builder-category-filter"
              bind:value={
                () => (builderCategoryUnread ? 'unread' : 'all'),
                (nextValue) => {
                  builderCategoryUnread = nextValue === 'unread';
                }
              }
              class="select glass-input text-sm"
            >
              <option value="all">All stories</option>
              <option value="unread">Unread only</option>
            </select>
          </label>

          <label class="label" for="builder-category-sort">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Order
            </span>
            <select
              id="builder-category-sort"
              bind:value={builderCategorySort}
              class="select glass-input text-sm"
            >
              <option value="newest">Newest first</option>
              <option value="ranked">AI ranked</option>
              <option value="oldest">Oldest first</option>
            </select>
          </label>
        </div>
      {:else if builderStream === 'search'}
        <div class="space-y-3">
          <div
            class="flex flex-wrap gap-2"
            role="group"
            aria-label="Search stream source"
          >
            <button
              type="button"
              class="rounded-none border px-3 py-1 text-xs font-semibold transition {builderSearchMode ===
              'saved'
                ? 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]'
                : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] text-[var(--fmm-ink-muted)]'}"
              aria-pressed={builderSearchMode === 'saved'}
              onclick={() => (builderSearchMode = 'saved')}
            >
              Saved search
            </button>
            <button
              type="button"
              class="rounded-none border px-3 py-1 text-xs font-semibold transition {builderSearchMode ===
              'query'
                ? 'border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] text-[var(--fmm-accent-fg)]'
                : 'border-[var(--fmm-rule)] bg-[var(--fmm-surface)] text-[var(--fmm-ink-muted)]'}"
              aria-pressed={builderSearchMode === 'query'}
              onclick={() => (builderSearchMode = 'query')}
            >
              Custom query
            </button>
          </div>

          {#if builderSearchMode === 'saved'}
            <label class="label" for="builder-saved-search">
              <span
                class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
              >
                Saved Search
              </span>
              {#if savedSearches.length > 0}
                <select
                  id="builder-saved-search"
                  bind:value={builderSearchId}
                  class="select glass-input text-sm"
                >
                  {#each savedSearches as item (item.id)}
                    <option value={item.id}>
                      {item.name} ({item.query})
                    </option>
                  {/each}
                </select>
              {:else}
                <p
                  class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3 text-xs text-[var(--fmm-ink-muted)]"
                >
                  No saved searches yet. Create one on the
                  <a
                    class="text-[var(--fmm-accent-fg)] underline"
                    href="/search"
                  >
                    Search
                  </a>
                  page or switch to a custom query above.
                </p>
              {/if}
            </label>
          {:else}
            <div class="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_10rem]">
              <label class="label" for="builder-search-query">
                <span
                  class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
                >
                  Search Query
                </span>
                <input
                  id="builder-search-query"
                  type="text"
                  bind:value={builderSearchQuery}
                  placeholder="e.g. rust OR sqlite after:7d"
                  class="input glass-input font-mono text-xs"
                />
              </label>

              <label class="label" for="builder-search-sort">
                <span
                  class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
                >
                  Sort
                </span>
                <select
                  id="builder-search-sort"
                  bind:value={builderSearchSort}
                  class="select glass-input text-sm"
                >
                  <option value="recent">Newest</option>
                  <option value="oldest">Oldest</option>
                  <option value="relevance">Relevance</option>
                </select>
              </label>
            </div>
          {/if}
        </div>
      {:else if builderStream === 'briefing'}
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label class="label" for="builder-briefing-days">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Lookback Window
            </span>
            <select
              id="builder-briefing-days"
              bind:value={builderBriefingDays}
              class="select glass-input text-sm"
            >
              {#each BRIEFING_DAYS_OPTIONS as daysOption (daysOption)}
                <option value={daysOption}>
                  Last {daysOption}
                  {daysOption === 1 ? 'day' : 'days'}
                </option>
              {/each}
            </select>
          </label>

          <label class="label" for="builder-briefing-category">
            <span
              class="mb-1 block text-xs font-medium text-[var(--fmm-ink-secondary)]"
            >
              Category Filter (Optional)
            </span>
            <input
              id="builder-briefing-category"
              type="text"
              list="builder-category-options"
              bind:value={builderBriefingCategory}
              placeholder="All categories"
              class="input glass-input text-sm"
            />
          </label>
        </div>
      {/if}

      <div class="space-y-1.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <label
            class="text-xs font-medium text-[var(--fmm-ink-secondary)]"
            for="builder-token"
          >
            Read Token Secret (for RSS Reader <code>?token=</code> Auth)
          </label>
          <span
            data-builder-token-status={hasAttachedToken
              ? 'attached'
              : 'required'}
            class="rounded-none border px-2.5 py-0.5 text-[11px] font-semibold {hasAttachedToken
              ? 'border-[var(--fmm-success-border)] bg-[var(--fmm-success-bg)] text-[var(--fmm-success-fg)]'
              : 'border-[var(--fmm-warning-border)] bg-[var(--fmm-warning-bg)] text-[var(--fmm-warning-fg)]'}"
          >
            {hasAttachedToken
              ? 'Token attached'
              : 'Token required for external readers'}
          </span>
        </div>
        <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            id="builder-token"
            type="password"
            bind:value={builderToken}
            oninput={() => {
              builderTokenError = '';
            }}
            placeholder="fmm_…"
            autocomplete="off"
            class="input glass-input flex-1 font-mono text-xs"
          />
          <SpinnerButton
            type="button"
            data-create-and-attach-token
            busy={isCreatingBuilderToken}
            label="Create and attach feeds token"
            busyLabel="Creating feeds token…"
            baseClass="btn preset-tonal-primary inline-flex h-9 shrink-0 items-center justify-center gap-1.5 px-3.5 text-xs"
            onclick={(event) =>
              void handleCreateAndAttachFeedsToken(event.currentTarget)}
          />
        </div>
        {#if builderTokenError}
          <p class="text-xs text-[var(--fmm-error-fg)]" role="alert">
            {builderTokenError}
          </p>
        {/if}
        <span class="block text-xs text-[var(--fmm-ink-muted)]">
          Query-string <code>?token=</code> authentication is accepted
          exclusively on <code>/syndication/*</code> routes so feed readers that cannot
          set HTTP headers can subscribe safely.
        </span>
      </div>

      <div
        class="rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3.5"
      >
        <label
          for="builder-feed-url"
          class="mb-1.5 block text-xs font-semibold text-[var(--fmm-ink-secondary)]"
        >
          Subscription URL
        </label>
        <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            id="builder-feed-url"
            data-builder-feed-url
            type="text"
            readonly
            value={generatedFeedUrl}
            class="input glass-input flex-1 font-mono text-xs text-[var(--fmm-accent-fg)]"
            onclick={(event) => event.currentTarget.select()}
          />
          <button
            type="button"
            data-copy-builder-feed-url
            class="btn preset-filled-primary-500 h-9 shrink-0 px-3.5 text-xs"
            disabled={!hasAttachedToken}
            onclick={() => void handleCopyBuilderUrl()}
          >
            {copiedBuilderUrl ? 'Copied feed URL' : 'Copy feed URL'}
          </button>
        </div>
        {#if builderValidationHint}
          <p
            class="mt-2 text-xs {hasAttachedToken
              ? 'text-[var(--fmm-ink-muted)]'
              : 'text-[var(--fmm-warning-fg)]'}"
          >
            {builderValidationHint}
          </p>
        {/if}
      </div>
    </div>
  </section>

  <section
    class="glass-card p-5 md:p-6"
    aria-labelledby="api-usage-heading"
    in:fly={{ y: 12, duration: 320, delay: 120 }}
  >
    <h2
      id="api-usage-heading"
      tabindex="-1"
      class="mb-1 text-sm font-semibold text-[var(--fmm-ink)]"
    >
      Read-Only JSON API Usage
    </h2>
    <p class="mb-3 text-xs text-[var(--fmm-ink-muted)]">
      Tokens created with the <strong>Read API + Feeds</strong> scope can query
      allowlisted read-only endpoints via <code>GET</code> or <code>HEAD</code>
      with zero session cookies:
      <code>/api/articles</code>, <code>/api/search</code>,
      <code>/api/searches</code>, and <code>/api/digest</code>.
    </p>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <pre
      role="region"
      aria-labelledby="api-usage-heading"
      tabindex="0"
      class="overflow-x-auto rounded-none border border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3 font-mono text-xs text-[var(--fmm-ink-secondary)]"><code
        >curl -H "Authorization: Bearer fmm_your_token" \
  "{currentOrigin}/api/articles?saved=1&amp;limit=25"

curl -H "X-Auth-Token: fmm_your_token" \
  "{currentOrigin}/api/search?q=sqlite&amp;sort=recent"</code
      ></pre>
  </section>
</div>
