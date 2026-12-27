<script lang="ts">
  import type {
    FilterRulePreviewOutcome,
    FilterRulePreviewResponse,
  } from '#lib/filter-rule-preview.ts';

  type Props = {
    id: string;
    open: boolean;
    loading: boolean;
    error: string;
    result: FilterRulePreviewResponse | null;
    stale: boolean;
    showFeedTitle?: boolean;
    emptyMessage?: string;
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
    onClose,
  }: Props = $props();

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
    {/if}
  </div>
{/if}
