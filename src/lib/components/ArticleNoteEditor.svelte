<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { slide } from 'svelte/transition';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    clearSessionExpired,
    markSessionExpired,
  } from '#lib/client/session-auth.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import {
    MAX_ARTICLE_NOTE_LENGTH,
    normalizeArticleNote,
    validateArticleNote,
  } from '#lib/utils/article-note.ts';

  let {
    articleId,
    note = '',
    noteUpdatedAt = null,
    disabled = false,
    onNoteChange = undefined,
  }: {
    articleId: string;
    note?: string;
    noteUpdatedAt?: string | null;
    disabled?: boolean;
    onNoteChange?: (
      articleId: string,
      nextNote: string,
      nextNoteUpdatedAt: string | null,
    ) => void;
  } = $props();

  let savedNote = $state(untrack(() => normalizeArticleNote(note)));
  let savedUpdatedAt = $state<string | null>(
    untrack(() => noteUpdatedAt ?? null),
  );
  let draft = $state(untrack(() => normalizeArticleNote(note)));
  let expanded = $state(untrack(() => normalizeArticleNote(note).length > 0));
  let saving = $state(false);
  let statusMessage = $state('');
  let errorMessage = $state('');
  let browserOffline = $state(
    typeof navigator !== 'undefined' && navigator.onLine === false,
  );
  let containerEl = $state<HTMLElement | null>(null);
  let textareaEl = $state<HTMLTextAreaElement | null>(null);
  let lastArticleId = untrack(() => articleId);

  const isDisabled = $derived(disabled || browserOffline);
  const normalizedDraft = $derived(normalizeArticleNote(draft));
  const hasUnsavedChanges = $derived(normalizedDraft !== savedNote);
  const remainingChars = $derived(
    MAX_ARTICLE_NOTE_LENGTH - normalizedDraft.length,
  );
  const isOverLimit = $derived(remainingChars < 0);
  const canSave = $derived(
    !isDisabled && !saving && hasUnsavedChanges && !isOverLimit,
  );
  const canClear = $derived(
    !isDisabled && !saving && (savedNote.length > 0 || draft.trim().length > 0),
  );
  const toggleDisabled = $derived(isDisabled && savedNote.length === 0);

  $effect(() => {
    const incomingId = articleId;
    if (incomingId !== lastArticleId) {
      lastArticleId = incomingId;
      const incomingNote = normalizeArticleNote(note);
      savedNote = incomingNote;
      savedUpdatedAt = noteUpdatedAt ?? null;
      draft = incomingNote;
      expanded = incomingNote.length > 0;
      saving = false;
      statusMessage = '';
      errorMessage = '';
    }
  });

  $effect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function'
    ) {
      return;
    }
    const syncOnlineState = () => {
      browserOffline =
        typeof navigator !== 'undefined' && navigator.onLine === false;
    };
    syncOnlineState();
    window.addEventListener('online', syncOnlineState);
    window.addEventListener('offline', syncOnlineState);
    return () => {
      window.removeEventListener('online', syncOnlineState);
      window.removeEventListener('offline', syncOnlineState);
    };
  });

  function checkOffline(): boolean {
    const offline =
      typeof navigator !== 'undefined' && navigator.onLine === false;
    browserOffline = offline;
    return offline;
  }

  async function toggleExpanded(): Promise<void> {
    if (toggleDisabled) return;
    expanded = !expanded;
    if (expanded && !isDisabled) {
      await tick();
      textareaEl?.focus();
    }
  }

  async function persistNote(rawValue: string): Promise<void> {
    if (isDisabled || checkOffline() || saving) return;

    const validated = validateArticleNote(rawValue);
    if (!validated.ok) {
      errorMessage = validated.error;
      statusMessage = '';
      return;
    }

    if (validated.value === savedNote) {
      draft = validated.value;
      errorMessage = '';
      return;
    }

    const requestArticleId = articleId;
    saving = true;
    errorMessage = '';
    statusMessage = 'Saving…';

    try {
      const res = await fetchWithCsrf(
        `/api/articles/${encodeURIComponent(requestArticleId)}/note`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note: validated.value }),
        },
      );
      const payload = (await res.json().catch(() => ({}))) as {
        articleId?: string;
        note?: string;
        noteUpdatedAt?: string | null;
        error?: string;
      };

      if (articleId !== requestArticleId) {
        return;
      }

      if (!res.ok) {
        if (res.status === 401) {
          markSessionExpired();
        }
        const message = payload.error || 'Failed to save article note';
        errorMessage = message;
        statusMessage = '';
        addToast(message, 'error');
        return;
      }

      clearSessionExpired();
      const nextNote =
        typeof payload.note === 'string' ? payload.note : validated.value;
      const nextUpdatedAt =
        typeof payload.noteUpdatedAt === 'string' && payload.noteUpdatedAt
          ? payload.noteUpdatedAt
          : null;

      savedNote = nextNote;
      savedUpdatedAt = nextUpdatedAt;
      draft = nextNote;
      errorMessage = '';
      statusMessage = nextNote ? 'Saved' : 'Note cleared';
      onNoteChange?.(requestArticleId, nextNote, nextUpdatedAt);
    } catch {
      if (articleId === requestArticleId) {
        const message = 'Failed to save article note';
        errorMessage = message;
        statusMessage = '';
        addToast(message, 'error');
      }
    } finally {
      if (articleId === requestArticleId) {
        saving = false;
      }
    }
  }

  function handleClear(): void {
    if (!canClear) return;
    draft = '';
    if (savedNote.length === 0) {
      errorMessage = '';
      statusMessage = '';
      return;
    }
    void persistNote('');
  }

  function handleKeydown(event: KeyboardEvent): void {
    event.stopPropagation();
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSave) {
      event.preventDefault();
      void persistNote(draft);
    }
  }

  function handleBlur(event: FocusEvent): void {
    const related = event.relatedTarget as HTMLElement | null;
    if (
      related &&
      containerEl?.contains(related) &&
      (related.hasAttribute('data-article-note-save') ||
        related.hasAttribute('data-article-note-clear'))
    ) {
      return;
    }
    if (canSave) {
      void persistNote(draft);
    }
  }
</script>

<div
  bind:this={containerEl}
  data-article-note-editor
  class="border border-[var(--fmm-rule)] bg-[var(--fmm-surface)]"
>
  <button
    type="button"
    data-article-note-toggle
    aria-expanded={expanded}
    aria-controls={`article-note-panel-${articleId}`}
    disabled={toggleDisabled}
    title={toggleDisabled ? 'Article notes are unavailable offline' : undefined}
    class="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-[var(--fmm-ink-secondary)] transition-colors hover:bg-[var(--fmm-surface-hover)] hover:text-[var(--fmm-ink)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--fmm-focus-ring)] disabled:cursor-not-allowed disabled:opacity-50"
    onclick={() => void toggleExpanded()}
  >
    <span class="inline-flex items-center gap-1.5">
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        class={`h-3.5 w-3.5 shrink-0 transition-transform ${expanded ? 'rotate-90' : ''}`}
        fill="none"
        stroke="currentColor"
        stroke-width="1.75"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M6 4l4 4-4 4" />
      </svg>
      <span class="text-[var(--fmm-ink)]">Article note</span>
      {#if savedNote.length > 0 && !expanded}
        <span
          class="max-w-[240px] truncate font-normal text-[var(--fmm-ink-muted)] sm:max-w-[360px]"
        >
          — {savedNote}
        </span>
      {/if}
    </span>
    <span class="shrink-0 text-[11px] font-normal text-[var(--fmm-ink-muted)]">
      {#if isDisabled}
        Offline
      {:else if saving}
        Saving…
      {:else if hasUnsavedChanges}
        Unsaved
      {:else if savedNote.length > 0}
        Saved
      {:else}
        {expanded ? 'Hide' : 'Add note'}
      {/if}
    </span>
  </button>

  {#if expanded}
    <div
      id={`article-note-panel-${articleId}`}
      data-article-note-panel
      transition:slide={{ duration: 140 }}
      class="border-t border-[var(--fmm-rule)] px-3 py-2.5"
    >
      <textarea
        bind:this={textareaEl}
        data-article-note-input
        aria-label="Article note"
        rows="3"
        maxlength={MAX_ARTICLE_NOTE_LENGTH}
        disabled={isDisabled || saving}
        placeholder="Write a summary or takeaway for this article…"
        bind:value={draft}
        oninput={() => {
          errorMessage = '';
          if (statusMessage) {
            statusMessage = '';
          }
        }}
        onkeydown={handleKeydown}
        onblur={handleBlur}
        class="w-full resize-y border border-[var(--fmm-rule-strong)] bg-[var(--fmm-canvas)] px-2.5 py-2 text-xs leading-relaxed text-[var(--fmm-ink)] placeholder:text-[var(--fmm-ink-muted)] focus:border-[var(--fmm-accent-rule)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
      ></textarea>

      <div class="mt-2 flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2 text-[11px]">
          <span
            data-article-note-remaining
            class={isOverLimit
              ? 'font-medium text-[var(--fmm-danger-fg,var(--fmm-ink))]'
              : 'text-[var(--fmm-ink-muted)]'}
          >
            {#if isOverLimit}
              {Math.abs(remainingChars).toLocaleString()} characters over limit
            {:else}
              {remainingChars.toLocaleString()} characters left
            {/if}
          </span>
          {#if errorMessage}
            <span
              role="alert"
              data-article-note-error
              class="font-medium text-[var(--fmm-danger-fg,var(--fmm-ink))]"
            >
              {errorMessage}
            </span>
          {:else if statusMessage}
            <span
              role="status"
              aria-live="polite"
              data-article-note-status
              class="text-[var(--fmm-accent-fg)]"
            >
              {statusMessage}
            </span>
          {:else if savedUpdatedAt && savedNote.length > 0 && !hasUnsavedChanges}
            <span
              data-article-note-saved-hint
              class="text-[var(--fmm-ink-muted)]"
            >
              Included in Markdown export
            </span>
          {/if}
        </div>

        <div class="flex items-center gap-1.5">
          {#if savedNote.length > 0 || draft.trim().length > 0}
            <button
              type="button"
              data-article-note-clear
              disabled={!canClear}
              class="fmm-chip h-7 justify-center px-2.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-40"
              onclick={handleClear}
            >
              Clear
            </button>
          {/if}
          <button
            type="button"
            data-article-note-save
            disabled={!canSave}
            class="inline-flex h-7 items-center justify-center border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] px-2.5 text-xs font-medium text-[var(--fmm-accent-fg)] transition-colors hover:bg-[var(--fmm-surface-hover)] disabled:cursor-not-allowed disabled:opacity-40"
            onclick={() => void persistNote(draft)}
          >
            {saving ? 'Saving…' : 'Save note'}
          </button>
        </div>
      </div>
    </div>
  {/if}
</div>
