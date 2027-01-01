<script lang="ts">
  import { tick } from 'svelte';
  import {
    FILTER_RULE_RETROACTIVE_APPLY_LIMIT,
    type FilterRulePreviewCounts,
    type FilterRulePreviewOutcome,
    type FilterRulePreviewResponse,
    type FilterRuleRetroactiveApplyResponse,
    type FilterRuleRetroactiveUndoResponse,
  } from '#lib/filter-rule-preview.ts';
  import { createFocusGuard } from '#lib/utils/focus.ts';

  type Props = {
    id: string;
    open: boolean;
    loading: boolean;
    error: string;
    result: FilterRulePreviewResponse | null;
    stale: boolean;
    showFeedTitle?: boolean;
    emptyMessage?: string;
    applyScopeLabel?: string;
    hasUnsavedChanges?: boolean;
    applying?: boolean;
    applyError?: string;
    applyResult?: FilterRuleRetroactiveApplyResponse | null;
    undoing?: boolean;
    undoError?: string;
    undoResult?: FilterRuleRetroactiveUndoResponse | null;
    onApply?: () => void | Promise<void>;
    onUndo?: (runId: string) => void | Promise<void>;
    onClose?: () => void;
  };

  let {
    id,
    open,
    loading,
    error,
    result,
    stale,
    showFeedTitle = false,
    emptyMessage = 'No recent stored articles available to test against.',
    applyScopeLabel = 'this scope',
    hasUnsavedChanges = false,
    applying = false,
    applyError = '',
    applyResult = null,
    undoing = false,
    undoError = '',
    undoResult = null,
    onApply,
    onUndo,
    onClose,
  }: Props = $props();

  let confirmingApply = $state(false);
  let applyTriggerEl = $state<HTMLButtonElement | null>(null);
  let confirmApplyButtonEl = $state<HTMLButtonElement | null>(null);
  let undoApplyButtonEl = $state<HTMLButtonElement | null>(null);
  let applyResultBannerEl = $state<HTMLDivElement | null>(null);
  let undoResultBannerEl = $state<HTMLDivElement | null>(null);

  async function openApplyConfirmation(): Promise<void> {
    if (!canApply) return;
    confirmingApply = true;
    await tick();
    confirmApplyButtonEl?.focus();
  }

  async function cancelApplyConfirmation(): Promise<void> {
    if (applying) return;
    confirmingApply = false;
    await tick();
    applyTriggerEl?.focus();
  }

  async function confirmApply(triggerEl?: HTMLElement | null): Promise<void> {
    if (!onApply || applying) return;
    const focusGuard = createFocusGuard(
      triggerEl ?? (() => confirmApplyButtonEl),
    );
    confirmingApply = false;
    try {
      await onApply();
    } finally {
      await tick();
      focusGuard.restore([
        () => undoApplyButtonEl,
        () => applyResultBannerEl,
        () => applyTriggerEl,
      ]);
    }
  }

  async function handleUndo(
    runId: string,
    triggerEl?: HTMLElement | null,
  ): Promise<void> {
    if (!onUndo || undoing) return;
    const focusGuard = createFocusGuard(triggerEl ?? (() => undoApplyButtonEl));
    try {
      await onUndo(runId);
    } finally {
      await tick();
      focusGuard.restore([
        () => undoResultBannerEl,
        () => undoApplyButtonEl,
        () => applyTriggerEl,
      ]);
    }
  }

  $effect(() => {
    if (hasUnsavedChanges || stale || !result || applying || applyResult) {
      confirmingApply = false;
    }
  });

  const unreadPreview = $derived(result?.unreadPreview ?? null);
  const unreadMatchedCount = $derived(unreadPreview?.matchedCount ?? 0);
  const unreadArticleLimit = $derived(
    unreadPreview?.articleLimit ?? FILTER_RULE_RETROACTIVE_APPLY_LIMIT,
  );
  const canApply = $derived(
    Boolean(onApply) &&
      !hasUnsavedChanges &&
      !stale &&
      !loading &&
      !applying &&
      !undoing &&
      unreadPreview !== null &&
      unreadMatchedCount > 0,
  );

  function formatActionBreakdown(counts: FilterRulePreviewCounts): string {
    const parts: string[] = [];
    if (counts.hiddenByBlock > 0) {
      parts.push(`${counts.hiddenByBlock} hidden (block)`);
    }
    if (counts.hiddenByKeep > 0) {
      parts.push(`${counts.hiddenByKeep} hidden (keep)`);
    }
    if (counts.autoSaved > 0) {
      parts.push(`${counts.autoSaved} auto-saved`);
    }
    if (counts.markedRead > 0) {
      parts.push(`${counts.markedRead} marked read`);
    }
    if (counts.autoTagged > 0) {
      parts.push(`${counts.autoTagged} auto-tagged`);
    }
    return parts.join(', ');
  }

  function formatUndoBreakdown(
    reverted: FilterRuleRetroactiveUndoResponse['reverted'],
  ): string {
    const parts: string[] = [];
    if (reverted.unhidden > 0) parts.push(`${reverted.unhidden} unhidden`);
    if (reverted.unsaved > 0) parts.push(`${reverted.unsaved} unsaved`);
    if (reverted.unread > 0) parts.push(`${reverted.unread} marked unread`);
    if (reverted.untagged > 0) parts.push(`${reverted.untagged} untagged`);
    return parts.join(', ');
  }

  function outcomeLabel(outcome: FilterRulePreviewOutcome): string {
    switch (outcome) {
      case 'hidden_by_block':
        return 'Hidden (block)';
      case 'hidden_by_keep':
        return 'Hidden (keep)';
      case 'auto_saved':
        return 'Auto-saved';
      case 'marked_read':
        return 'Marked read';
      case 'auto_tagged':
        return 'Auto-tagged';
    }
  }

  function outcomeBadgeClasses(outcome: FilterRulePreviewOutcome): string {
    switch (outcome) {
      case 'hidden_by_block':
      case 'hidden_by_keep':
        return 'border-[var(--fmm-error-border)] bg-[var(--fmm-error-bg)] text-[var(--fmm-error-fg)]';
      case 'auto_saved':
        return 'border-[var(--fmm-success-border)] bg-[var(--fmm-success-bg)] text-[var(--fmm-success-fg)]';
      case 'marked_read':
        return 'border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] text-[var(--fmm-ink-muted)]';
      case 'auto_tagged':
        return 'border-[var(--fmm-accent-border)] bg-[var(--fmm-canvas)] text-[var(--fmm-accent-fg)]';
    }
  }

  const announcement = $derived.by(() => {
    if (!open || error) return '';
    if (loading) return 'Testing rules against recent stored articles…';
    if (!result) return '';
    if (stale) return 'Preview is outdated.';
    if (result.evaluatedCount === 0) return emptyMessage;
    return `Preview ready: ${result.totalMatched} of ${result.evaluatedCount} recent articles matched.`;
  });
</script>

<p class="sr-only" role="status">{announcement}</p>

{#if open}
  <div
    {id}
    class="mt-3 space-y-3 rounded-none border p-4"
    style="border-color: var(--fmm-rule); background: var(--fmm-surface);"
    aria-busy={loading}
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h3 class="text-sm font-semibold text-[var(--fmm-ink)]">
          Filter rule dry-run preview
        </h3>
        <p class="text-xs text-[var(--fmm-ink-muted)]">
          Read-only simulation against recent stored articles. No articles or
          settings are modified.
        </p>
      </div>
      {#if onClose}
        <button type="button" class="btn btn-sm preset-tonal" onclick={onClose}>
          Hide preview
        </button>
      {/if}
    </div>

    {#if stale && result}
      <p
        class="rounded-none border border-[var(--fmm-warning-border,var(--fmm-rule))] bg-[var(--fmm-warning-bg,var(--fmm-canvas))] px-3 py-2 text-xs text-[var(--fmm-warning-fg,var(--fmm-ink))]"
      >
        Preview is outdated — rules have changed since the last test. Select
        Test rules to refresh.
      </p>
    {/if}

    {#if error}
      <p class="text-sm text-[var(--fmm-error-fg)]" role="alert">
        {error}
      </p>
    {:else if loading && !result}
      <p class="text-xs text-[var(--fmm-ink-muted)]">
        Testing rules against recent stored articles…
      </p>
    {:else if result}
      {#if result.evaluatedCount === 0}
        <p class="text-xs text-[var(--fmm-ink-muted)]">
          {emptyMessage}
        </p>
      {:else}
        <p class="text-xs text-[var(--fmm-ink-muted)]">
          Evaluated <strong>{result.evaluatedCount}</strong> recent stored
          {result.evaluatedCount === 1 ? 'article' : 'articles'} (window cap:
          {result.articleLimit}).
        </p>

        <dl class="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          <div
            class="rounded-none border p-2"
            style="border-color: var(--fmm-rule); background: var(--fmm-canvas);"
          >
            <dt class="text-[11px] text-[var(--fmm-ink-muted)]">
              Hidden (block)
            </dt>
            <dd class="mt-0.5 text-base font-semibold text-[var(--fmm-ink)]">
              {result.counts.hiddenByBlock}
            </dd>
          </div>
          <div
            class="rounded-none border p-2"
            style="border-color: var(--fmm-rule); background: var(--fmm-canvas);"
          >
            <dt class="text-[11px] text-[var(--fmm-ink-muted)]">
              Hidden (keep)
            </dt>
            <dd class="mt-0.5 text-base font-semibold text-[var(--fmm-ink)]">
              {result.counts.hiddenByKeep}
            </dd>
          </div>
          <div
            class="rounded-none border p-2"
            style="border-color: var(--fmm-rule); background: var(--fmm-canvas);"
          >
            <dt class="text-[11px] text-[var(--fmm-ink-muted)]">Auto-saved</dt>
            <dd class="mt-0.5 text-base font-semibold text-[var(--fmm-ink)]">
              {result.counts.autoSaved}
            </dd>
          </div>
          <div
            class="rounded-none border p-2"
            style="border-color: var(--fmm-rule); background: var(--fmm-canvas);"
          >
            <dt class="text-[11px] text-[var(--fmm-ink-muted)]">Marked read</dt>
            <dd class="mt-0.5 text-base font-semibold text-[var(--fmm-ink)]">
              {result.counts.markedRead}
            </dd>
          </div>
          <div
            class="rounded-none border p-2"
            style="border-color: var(--fmm-rule); background: var(--fmm-canvas);"
          >
            <dt class="text-[11px] text-[var(--fmm-ink-muted)]">Auto-tagged</dt>
            <dd class="mt-0.5 text-base font-semibold text-[var(--fmm-ink)]">
              {result.counts.autoTagged ?? 0}
            </dd>
          </div>
          <div
            class="rounded-none border p-2"
            style="border-color: var(--fmm-rule); background: var(--fmm-canvas);"
          >
            <dt class="text-[11px] text-[var(--fmm-ink-muted)]">Unchanged</dt>
            <dd class="mt-0.5 text-base font-semibold text-[var(--fmm-ink)]">
              {result.counts.unchanged}
            </dd>
          </div>
        </dl>

        {#if result.samples.length === 0}
          <p class="text-xs text-[var(--fmm-ink-muted)]">
            No recent stored articles matched any hide, action, or auto-tag
            rule.
          </p>
        {:else}
          <div class="space-y-2">
            <p class="text-xs font-medium text-[var(--fmm-ink)]">
              Sample matched articles ({result.totalMatched >
              result.samples.length
                ? `${result.samples.length} of ${result.totalMatched}`
                : result.samples.length})
            </p>
            <ul
              class="divide-y divide-[var(--fmm-rule)] border border-[var(--fmm-rule)]"
            >
              {#each result.samples as sample (sample.articleId)}
                <li
                  class="flex flex-col gap-1 px-3 py-2 text-xs sm:flex-row sm:items-center sm:justify-between"
                >
                  <div class="min-w-0 flex-1">
                    <p class="truncate font-medium text-[var(--fmm-ink)]">
                      {sample.title}
                    </p>
                    {#if showFeedTitle && sample.feedTitle}
                      <p
                        class="truncate text-[11px] text-[var(--fmm-ink-muted)]"
                      >
                        {sample.feedTitle}
                      </p>
                    {/if}
                  </div>
                  <div
                    class="flex flex-wrap items-center gap-1.5 sm:justify-end"
                  >
                    <span
                      class={`rounded-none border px-1.5 py-0.5 text-[11px] font-medium ${outcomeBadgeClasses(sample.outcome)}`}
                    >
                      {outcomeLabel(sample.outcome)}
                    </span>
                    {#if sample.matchedTags && sample.matchedTags.length > 0}
                      {#each sample.matchedTags as tag (tag)}
                        <span
                          class="rounded-none border border-[var(--fmm-accent-border)] bg-[var(--fmm-canvas)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--fmm-accent-fg)]"
                          data-auto-tag={tag}
                        >
                          #{tag}
                        </span>
                      {/each}
                    {/if}
                    <span
                      class="rounded-none border border-[var(--fmm-rule)] px-1.5 py-0.5 text-[11px] text-[var(--fmm-ink-muted)]"
                    >
                      {sample.ruleScope === 'feed'
                        ? 'Feed rule'
                        : 'Global rule'}
                    </span>
                    <code
                      class="max-w-56 truncate rounded-none bg-[var(--fmm-canvas)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--fmm-ink)]"
                      title={sample.matchedRule}
                    >
                      {sample.matchedRule}
                    </code>
                  </div>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
      {/if}

      {#if onApply && unreadPreview}
        <div
          class="space-y-2 rounded-none border p-3"
          style="border-color: var(--fmm-rule); background: var(--fmm-canvas);"
          data-retroactive-apply-section
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="space-y-0.5">
              <p class="text-xs font-medium text-[var(--fmm-ink)]">
                Apply saved rules to existing unread articles
              </p>
              <p class="text-[11px] text-[var(--fmm-ink-muted)]">
                {unreadMatchedCount} matching unread
                {unreadMatchedCount === 1 ? 'article' : 'articles'} of
                {unreadPreview.evaluatedCount} checked (cap:
                {unreadArticleLimit.toLocaleString()}).
              </p>
            </div>
            {#if !confirmingApply}
              <button
                type="button"
                class="btn btn-sm preset-filled-primary-500 disabled:cursor-not-allowed disabled:opacity-50"
                disabled={!canApply}
                data-apply-filter-rules-trigger
                bind:this={applyTriggerEl}
                onclick={() => {
                  void openApplyConfirmation();
                }}
              >
                {applying ? 'Applying…' : 'Apply to existing unread'}
              </button>
            {/if}
          </div>

          {#if hasUnsavedChanges}
            <p class="text-[11px] text-[var(--fmm-ink-muted)]">
              Save your rule changes first before applying to existing unread
              articles.
            </p>
          {:else if stale}
            <p class="text-[11px] text-[var(--fmm-ink-muted)]">
              Preview is outdated — re-run Test rules before applying to
              existing unread articles.
            </p>
          {:else if unreadMatchedCount === 0}
            <p class="text-[11px] text-[var(--fmm-ink-muted)]">
              No existing unread visible articles match the saved rules.
            </p>
          {/if}

          {#if confirmingApply && canApply}
            <div
              class="space-y-2 rounded-none border p-3"
              style="border-color: var(--fmm-warning-border, var(--fmm-rule)); background: var(--fmm-warning-bg, var(--fmm-surface));"
              role="region"
              aria-label="Confirm retroactive rule apply"
              data-apply-confirm-box
            >
              <p class="text-xs font-medium text-[var(--fmm-ink)]">
                Apply saved rules to
                <strong>{unreadMatchedCount}</strong>
                matching unread
                {unreadMatchedCount === 1 ? 'article' : 'articles'} in
                <strong>{applyScopeLabel}</strong>
                (cap: {unreadArticleLimit.toLocaleString()})?
              </p>
              {#if formatActionBreakdown(unreadPreview.counts)}
                <p class="text-[11px] text-[var(--fmm-ink-muted)]">
                  Expected actions: {formatActionBreakdown(
                    unreadPreview.counts,
                  )}.
                </p>
              {/if}
              <div class="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  class="btn btn-sm preset-filled-primary-500"
                  disabled={applying}
                  data-confirm-apply-filter-rules
                  bind:this={confirmApplyButtonEl}
                  onclick={(event) => {
                    void confirmApply(event.currentTarget);
                  }}
                >
                  {applying ? 'Applying…' : 'Confirm apply'}
                </button>
                <button
                  type="button"
                  class="btn btn-sm preset-tonal"
                  disabled={applying}
                  data-cancel-apply-filter-rules
                  onclick={() => {
                    void cancelApplyConfirmation();
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          {/if}
        </div>
      {/if}
    {/if}

    {#if applyError}
      <p class="text-xs text-[var(--fmm-error-fg)]" role="alert">
        {applyError}
      </p>
    {/if}

    {#if applyResult}
      <div
        class="flex flex-wrap items-center justify-between gap-2 rounded-none border px-3 py-2 text-xs"
        style="border-color: var(--fmm-success-border); background: var(--fmm-success-bg); color: var(--fmm-success-fg);"
        role="status"
        aria-live="polite"
        tabindex="-1"
        data-apply-result-banner
        bind:this={applyResultBannerEl}
      >
        <div>
          <p class="font-medium">
            Applied saved rules to {applyResult.affectedCount} unread
            {applyResult.affectedCount === 1 ? 'article' : 'articles'}
            ({applyResult.evaluatedCount} checked).
          </p>
          {#if formatActionBreakdown(applyResult.counts)}
            <p class="mt-0.5 text-[11px] opacity-90">
              {formatActionBreakdown(applyResult.counts)}
            </p>
          {/if}
        </div>
        {#if onUndo && applyResult.affectedCount > 0 && (!undoResult || undoResult.runId !== applyResult.runId)}
          <button
            type="button"
            class="btn btn-sm preset-tonal"
            disabled={undoing}
            data-undo-apply-filter-rules
            bind:this={undoApplyButtonEl}
            onclick={(event) => {
              void handleUndo(applyResult.runId, event.currentTarget);
            }}
          >
            {undoing ? 'Undoing…' : 'Undo'}
          </button>
        {/if}
      </div>
    {/if}

    {#if undoError}
      <p class="text-xs text-[var(--fmm-error-fg)]" role="alert">
        {undoError}
      </p>
    {/if}

    {#if undoResult}
      <div
        class="rounded-none border px-3 py-2 text-xs"
        style="border-color: var(--fmm-rule); background: var(--fmm-canvas); color: var(--fmm-ink);"
        role="status"
        aria-live="polite"
        tabindex="-1"
        data-undo-result-banner
        bind:this={undoResultBannerEl}
      >
        <p class="font-medium">
          Undid retroactive apply for {undoResult.revertedCount}
          {undoResult.revertedCount === 1 ? 'article' : 'articles'}.
        </p>
        {#if formatUndoBreakdown(undoResult.reverted)}
          <p class="mt-0.5 text-[11px] text-[var(--fmm-ink-muted)]">
            {formatUndoBreakdown(
              undoResult.reverted,
            )}{#if undoResult.skippedCount > 0}
              ({undoResult.skippedCount} skipped due to later manual changes)
            {/if}
          </p>
        {:else if undoResult.skippedCount > 0}
          <p class="mt-0.5 text-[11px] text-[var(--fmm-ink-muted)]">
            {undoResult.skippedCount}
            {undoResult.skippedCount === 1 ? 'article' : 'articles'} skipped due to
            later manual changes.
          </p>
        {/if}
      </div>
    {/if}
  </div>
{/if}
