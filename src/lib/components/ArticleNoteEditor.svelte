<script module lang="ts">
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';

  type NoteVersion = { note: string; updatedAt: string | null };

  // In-memory only, so they survive article switches and leaving the reader.
  // Text the server has not confirmed yet, by article id.
  const unsavedDrafts = new SvelteMap<string, string>();
  // The last save per article, plus the versions it replaced, so stale
  // article data cannot bring an old note back.
  const savedVersions = new SvelteMap<
    string,
    { latest: NoteVersion; replaced: Set<string> }
  >();

  const versionKey = (version: NoteVersion): string =>
    JSON.stringify([version.note, version.updatedAt]);

  export function resetArticleNoteMemory(): void {
    unsavedDrafts.clear();
    savedVersions.clear();
  }

  // Dispatched on logout; drafts must not reach the next account.
  if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    window.addEventListener(
      'feed-me-maybe:private-data-cleared',
      resetArticleNoteMemory,
    );
  }
</script>

<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import { slide } from 'svelte/transition';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    clearSessionExpired,
    markSessionExpired,
  } from '#lib/client/session-auth.ts';
  import { formatAudioTime } from '#lib/stores/audio-player.svelte.ts';
  import { addToast } from '#lib/stores/toast.svelte.ts';
  import {
    MAX_ARTICLE_NOTE_LENGTH,
    insertTimestampIntoNote,
    normalizeArticleNote,
    validateArticleNote,
  } from '#lib/utils/article-note.ts';
  import { findTimestampMatches } from '#lib/utils/podcast-timestamps.ts';

  let {
    articleId,
    note = undefined,
    noteUpdatedAt = null,
    disabled = false,
    hasAudioEnclosure = false,
    currentAudioTime = 0,
    audioDurationSeconds = null,
    onSeekAudio = undefined,
    onNoteChange = undefined,
    onEscape = undefined,
  }: {
    articleId: string;
    /** `undefined` means the stored note is unknown (offline snapshot). */
    note?: string;
    noteUpdatedAt?: string | null;
    disabled?: boolean;
    hasAudioEnclosure?: boolean;
    currentAudioTime?: number;
    audioDurationSeconds?: number | null;
    onSeekAudio?: (seconds: number) => void;
    onNoteChange?: (
      articleId: string,
      note: string,
      noteUpdatedAt: string | null,
    ) => void;
    onEscape?: () => void;
  } = $props();

  let known = $state(false);
  let savedNote = $state('');
  let savedUpdatedAt = $state<string | null>(null);
  let draft = $state('');
  let expanded = $state(false);
  const inFlight = new SvelteSet<string>();
  let statusMessage = $state('');
  let errorMessage = $state('');
  let browserOffline = $state(
    typeof navigator !== 'undefined' && navigator.onLine === false,
  );
  let containerEl = $state<HTMLElement | null>(null);
  let textareaEl = $state<HTMLTextAreaElement | null>(null);
  let lastArticleId = '';

  const offline = $derived(disabled || browserOffline);
  const isDisabled = $derived(offline || !known);
  const saving = $derived(inFlight.has(articleId));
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
  const toggleDisabled = $derived(
    isDisabled && savedNote.length === 0 && draft.length === 0,
  );
  const timestampChips = $derived.by(() => {
    if (!hasAudioEnclosure || !draft) return [];
    const matches = findTimestampMatches(draft, audioDurationSeconds);
    const seen: Record<number, true> = {};
    const chips: { text: string; seconds: number }[] = [];
    for (const match of matches) {
      if (seen[match.seconds]) continue;
      seen[match.seconds] = true;
      chips.push({ text: match.text, seconds: match.seconds });
    }
    return chips;
  });

  /** The note as the user currently sees it, saved or not. */
  export function currentNote(): string {
    return normalizedDraft;
  }

  /** Expand the note editor if needed and focus the textarea. */
  export async function openEditor(options?: {
    scrollIntoView?: boolean;
  }): Promise<boolean> {
    if (isDisabled || checkOffline()) return false;
    if (!expanded) {
      expanded = true;
    }
    await tick();
    if (options?.scrollIntoView) {
      containerEl?.scrollIntoView?.({ block: 'nearest' });
    }
    textareaEl?.focus();
    return true;
  }

  /** Expand the note editor if needed, insert a formatted audio timestamp, and focus the textarea. */
  export async function insertTimestamp(seconds: number): Promise<boolean> {
    if (isDisabled || checkOffline()) return false;
    const token = `[${formatAudioTime(seconds)}]`;
    const hasSelection =
      expanded &&
      textareaEl !== null &&
      typeof textareaEl.selectionStart === 'number' &&
      typeof textareaEl.selectionEnd === 'number';
    const selStart = hasSelection ? textareaEl!.selectionStart : draft.length;
    const selEnd = hasSelection ? textareaEl!.selectionEnd : draft.length;

    const result = insertTimestampIntoNote(draft, token, selStart, selEnd);
    if (!result.ok) {
      errorMessage = result.error;
      statusMessage = '';
      if (!expanded) {
        expanded = true;
      }
      await tick();
      textareaEl?.focus();
      return false;
    }

    draft = result.value;
    errorMessage = '';
    statusMessage = '';
    if (!expanded) {
      expanded = true;
    }
    await tick();
    if (textareaEl) {
      textareaEl.focus();
      textareaEl.setSelectionRange?.(result.caret, result.caret);
    }
    return true;
  }

  function resolveIncoming(id: string): NoteVersion {
    const incoming = {
      note: normalizeArticleNote(note ?? ''),
      updatedAt: noteUpdatedAt ?? null,
    };
    const record = savedVersions.get(id);
    return record?.replaced.has(versionKey(incoming))
      ? record.latest
      : incoming;
  }

  function loadArticle(id: string): void {
    lastArticleId = id;
    known = note !== undefined;
    const version = known ? resolveIncoming(id) : { note: '', updatedAt: null };
    savedNote = version.note;
    savedUpdatedAt = version.updatedAt;
    draft = unsavedDrafts.get(id) ?? version.note;
    expanded = draft.length > 0;
    statusMessage = '';
    errorMessage = '';
  }

  /** Newer data for the article on screen: adopt it unless the draft is dirty. */
  function adoptIncoming(): void {
    const version = resolveIncoming(articleId);
    const clean = normalizeArticleNote(draft) === savedNote;
    if (version.note && !savedNote) expanded = true;
    known = true;
    savedNote = version.note;
    savedUpdatedAt = version.updatedAt;
    if (clean) draft = version.note;
  }

  /** Keep, and try to save, the draft of the article being left. */
  function leaveArticle(): void {
    // An unknown note must never be overwritten without the user seeing it.
    if (!known) return;
    const id = lastArticleId;
    if (normalizeArticleNote(draft) === savedNote && !inFlight.has(id)) {
      unsavedDrafts.delete(id);
      return;
    }
    unsavedDrafts.set(id, draft);
    void persistNote(id, draft, {
      note: savedNote,
      updatedAt: savedUpdatedAt,
    });
  }

  untrack(() => loadArticle(articleId));
  onDestroy(leaveArticle);

  $effect(() => {
    const incomingId = articleId;
    const incomingNote = note;
    void noteUpdatedAt;
    untrack(() => {
      if (incomingId !== lastArticleId) {
        leaveArticle();
        loadArticle(incomingId);
      } else if (incomingNote !== undefined) {
        adoptIncoming();
      }
    });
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

  async function persistNote(
    id: string,
    rawValue: string,
    base: NoteVersion,
  ): Promise<void> {
    if (checkOffline() || inFlight.has(id)) return;
    const isCurrent = () => articleId === id;

    const fail = (message: string) => {
      if (isCurrent()) {
        errorMessage = message;
        statusMessage = '';
        addToast(message, 'error');
      } else {
        addToast(`${message}. Reopen that article to retry.`, 'error');
      }
    };

    const validated = validateArticleNote(rawValue);
    if (!validated.ok) {
      fail(validated.error);
      return;
    }
    const value = validated.value;

    if (value === base.note) {
      unsavedDrafts.delete(id);
      if (isCurrent()) {
        draft = value;
        errorMessage = '';
      }
      return;
    }

    inFlight.add(id);
    unsavedDrafts.set(id, value);
    if (isCurrent()) {
      errorMessage = '';
      statusMessage = 'Saving…';
    }

    let saved: NoteVersion;
    try {
      const res = await fetchWithCsrf(
        `/api/articles/${encodeURIComponent(id)}/note`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ note: value }),
        },
      );
      const payload = (await res.json().catch(() => ({}))) as {
        note?: string;
        noteUpdatedAt?: string | null;
        error?: string;
      };

      if (!res.ok) {
        if (res.status === 401) {
          markSessionExpired();
        }
        fail(payload.error || 'Failed to save article note');
        return;
      }

      clearSessionExpired();
      saved = {
        note: typeof payload.note === 'string' ? payload.note : value,
        updatedAt: payload.noteUpdatedAt || null,
      };
    } catch {
      fail('Failed to save article note');
      return;
    } finally {
      inFlight.delete(id);
    }

    const replaced = savedVersions.get(id)?.replaced ?? new SvelteSet<string>();
    replaced.add(versionKey(base));
    replaced.delete(versionKey(saved));
    savedVersions.set(id, { latest: saved, replaced });
    onNoteChange?.(id, saved.note, saved.updatedAt);

    // A newer draft may have been stashed while this request was running.
    const pending = unsavedDrafts.get(id);
    if (pending === value) unsavedDrafts.delete(id);

    if (isCurrent()) {
      // Never replace text typed during the save.
      const untouched = normalizeArticleNote(draft) === value;
      savedNote = saved.note;
      savedUpdatedAt = saved.updatedAt;
      if (untouched) draft = saved.note;
      errorMessage = '';
      statusMessage = !untouched ? '' : saved.note ? 'Saved' : 'Note cleared';
    } else if (pending !== undefined && pending !== value) {
      void persistNote(id, pending, saved);
    }
  }

  function saveDraft(value: string): void {
    if (isDisabled) return;
    void persistNote(articleId, value, {
      note: savedNote,
      updatedAt: savedUpdatedAt,
    });
  }

  function handleClear(): void {
    if (!canClear) return;
    draft = '';
    if (savedNote.length === 0) {
      errorMessage = '';
      statusMessage = '';
      return;
    }
    saveDraft('');
  }

  function handleKeydown(event: KeyboardEvent): void {
    event.stopPropagation();
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSave) {
      event.preventDefault();
      saveDraft(draft);
      return;
    }
    if (
      event.key === 'Escape' &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.preventDefault();
      if (canSave) {
        saveDraft(draft);
      }
      textareaEl?.blur();
      onEscape?.();
    }
  }

  function handleBlur(event: FocusEvent): void {
    const related = event.relatedTarget as HTMLElement | null;
    if (
      related &&
      containerEl?.contains(related) &&
      (related.hasAttribute('data-article-note-save') ||
        related.hasAttribute('data-article-note-clear') ||
        related.hasAttribute('data-article-note-timestamp'))
    ) {
      return;
    }
    if (canSave) {
      saveDraft(draft);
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
    title={!toggleDisabled
      ? undefined
      : offline
        ? 'Article notes are unavailable offline'
        : 'This article note has not loaded'}
    class="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-[var(--fmm-ink-secondary)] transition-colors hover:bg-[var(--fmm-surface-hover)] hover:text-[var(--fmm-ink)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--fmm-focus-ring)] disabled:cursor-not-allowed disabled:opacity-50"
    onclick={() => void toggleExpanded()}
  >
    <span class="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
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
      <span class="shrink-0 text-[var(--fmm-ink)]">Article note</span>
      {#if savedNote.length > 0 && !expanded}
        <span
          class="min-w-0 flex-1 truncate font-normal text-[var(--fmm-ink-muted)] sm:max-w-[360px]"
        >
          — {savedNote}
        </span>
      {/if}
    </span>
    <span class="shrink-0 text-[11px] font-normal text-[var(--fmm-ink-muted)]">
      {#if offline}
        Offline
      {:else if !known}
        Unavailable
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
        disabled={isDisabled}
        placeholder={known
          ? 'Write a summary or takeaway for this article…'
          : 'This note has not loaded'}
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

      {#if hasAudioEnclosure && timestampChips.length > 0}
        <div
          data-article-note-timestamps
          class="mt-2 flex flex-wrap items-center gap-1.5"
        >
          <span class="text-[11px] text-[var(--fmm-ink-muted)]">
            Timestamps
          </span>
          {#each timestampChips as chip (chip.seconds)}
            <button
              type="button"
              data-article-note-timestamp-chip
              data-audio-seek-seconds={String(chip.seconds)}
              aria-label={`Jump to ${chip.text}`}
              class="fmm-chip h-6 justify-center gap-1 px-2 text-[11px] font-medium tabular-nums"
              onclick={() => onSeekAudio?.(chip.seconds)}
            >
              {chip.text}
            </button>
          {/each}
        </div>
      {/if}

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

        <div class="flex flex-wrap items-center gap-1.5">
          {#if hasAudioEnclosure}
            <button
              type="button"
              data-article-note-timestamp
              disabled={isDisabled}
              onmousedown={(event) => event.preventDefault()}
              class="fmm-chip h-7 justify-center px-2.5 text-xs font-medium tabular-nums disabled:cursor-not-allowed disabled:opacity-40"
              aria-label={`Insert timestamp ${formatAudioTime(currentAudioTime)}`}
              onclick={() => void insertTimestamp(currentAudioTime)}
            >
              Insert {formatAudioTime(currentAudioTime)}
            </button>
          {/if}
          {#if savedNote.length > 0 || draft.trim().length > 0}
            <button
              type="button"
              data-article-note-clear
              disabled={!canClear}
              onmousedown={(event) => event.preventDefault()}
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
            onmousedown={(event) => event.preventDefault()}
            class="inline-flex h-7 items-center justify-center border border-[var(--fmm-accent-border)] bg-[var(--fmm-surface-active)] px-2.5 text-xs font-medium text-[var(--fmm-accent-fg)] transition-colors hover:bg-[var(--fmm-surface-hover)] disabled:cursor-not-allowed disabled:opacity-40"
            onclick={() => saveDraft(draft)}
          >
            {saving ? 'Saving…' : 'Save note'}
          </button>
        </div>
      </div>
    </div>
  {/if}
</div>
