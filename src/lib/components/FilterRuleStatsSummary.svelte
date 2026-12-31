<script lang="ts">
  import {
    FILTER_RULE_STATS_WINDOW_DAYS,
    type FilterRuleStatEntry,
  } from '#lib/filter-rule-preview.ts';

  type Props = {
    entries: readonly FilterRuleStatEntry[];
    windowDays?: number;
    categoryLabel?: string;
  };

  let {
    entries,
    windowDays = FILTER_RULE_STATS_WINDOW_DAYS,
    categoryLabel = 'Rule activity',
  }: Props = $props();

  const dateFormatter = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  function formatLastMatched(ts: number | null): string {
    if (ts === null || !Number.isFinite(ts)) {
      return `No matches in ${windowDays}d`;
    }
    return `Last matched ${dateFormatter.format(new Date(ts))}`;
  }
</script>

{#if entries.length > 0}
  <div
    class="mt-1.5 rounded-none border px-2.5 py-2"
    style="border-color: var(--fmm-rule); background: var(--fmm-canvas);"
    data-filter-rule-stats
  >
    <p class="mb-1 text-[11px] font-medium text-[var(--fmm-ink-muted)]">
      {windowDays}-day rule activity
    </p>
    <ul class="space-y-1" aria-label={categoryLabel}>
      {#each entries as entry (entry.rule)}
        <li
          class="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px]"
          data-rule-stat-item={entry.rule}
        >
          <code
            class="max-w-full truncate font-mono text-[11px] text-[var(--fmm-ink)]"
            title={entry.rule}
          >
            {entry.rule}
          </code>
          <span
            class="flex shrink-0 items-center gap-2 text-[var(--fmm-ink-muted)]"
          >
            <span
              class="rounded-none border px-1.5 py-0.25 font-medium"
              style={entry.hits > 0
                ? 'border-color: var(--fmm-accent-border); color: var(--fmm-accent-fg);'
                : 'border-color: var(--fmm-rule); color: var(--fmm-ink-muted);'}
            >
              {`${entry.hits} ${entry.hits === 1 ? 'hit' : 'hits'}`}
            </span>
            <span class="text-[11px] text-[var(--fmm-ink-muted)]">
              {formatLastMatched(entry.lastMatchedAt)}
            </span>
          </span>
        </li>
      {/each}
    </ul>
  </div>
{/if}
