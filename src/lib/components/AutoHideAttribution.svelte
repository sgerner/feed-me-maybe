<script lang="ts">
  import {
    formatPreferenceLabel,
    formatPreferenceType,
    type AutoHideAttributionFeature,
  } from '#lib/utils/preference-format.ts';

  let {
    features,
    archivingPrefId = null,
    compact = false,
    onArchive,
  }: {
    features: readonly AutoHideAttributionFeature[];
    archivingPrefId?: string | null;
    compact?: boolean;
    onArchive: (feature: AutoHideAttributionFeature) => void;
  } = $props();

  const memoryHref = $derived(
    features.length > 0
      ? `/settings/memory?pref=${encodeURIComponent(features[0]!.id)}`
      : '/settings/memory',
  );
</script>

{#if features.length > 0}
  <div
    data-auto-hide-attribution
    role="presentation"
    class="flex flex-wrap items-center gap-1.5 text-xs {compact
      ? 'mt-2'
      : 'mt-2.5'}"
    onpointerdown={(event) => event.stopPropagation()}
    onpointerup={(event) => event.stopPropagation()}
    onclick={(event) => event.stopPropagation()}
  >
    <span class="font-medium text-surface-400">Hidden by:</span>
    {#each features as feature (`${feature.type}|${feature.label}|${feature.id}`)}
      {@const typeLabel = formatPreferenceType(feature.type, 'negative')}
      {@const displayLabel = formatPreferenceLabel(feature.label, feature.type)}
      {@const isArchiving = archivingPrefId === feature.id}
      {#if feature.active}
        <span
          data-attribution-chip
          data-attribution-active="true"
          data-pref-id={feature.id}
          class="inline-flex items-center gap-1.5 rounded border border-warning-500/30 bg-warning-500/10 py-0.5 pl-2 pr-1 text-warning-200"
        >
          <a
            href={`/settings/memory?pref=${encodeURIComponent(feature.id)}`}
            class="no-underline transition-colors hover:text-warning-100 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warning-400/70"
            title={`Inspect "${typeLabel}: ${displayLabel}" in Memory settings`}
          >
            {typeLabel} · {displayLabel}
          </a>
          <button
            type="button"
            class="rounded px-1.5 py-0.5 text-[11px] font-semibold text-warning-200 transition-colors hover:bg-warning-500/20 hover:text-warning-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warning-400/70 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={isArchiving}
            aria-busy={isArchiving}
            aria-label={`Archive preference ${typeLabel}: ${displayLabel}`}
            title="Archive preference"
            onclick={(event) => {
              event.stopPropagation();
              onArchive(feature);
            }}
          >
            {isArchiving ? 'Archiving…' : 'Archive'}
          </button>
        </span>
      {:else}
        <span
          data-attribution-chip
          data-attribution-active="false"
          data-pref-id={feature.id}
          class="inline-flex items-center gap-1 rounded border border-surface-400/20 bg-surface-500/10 px-2 py-0.5 text-surface-300"
        >
          <a
            href={`/settings/memory?pref=${encodeURIComponent(feature.id)}`}
            class="no-underline transition-colors hover:text-surface-100 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400/60"
            title={`View archived preference "${typeLabel}: ${displayLabel}" in Memory settings`}
          >
            {typeLabel} · {displayLabel}
          </a>
          <span class="text-[10px] uppercase tracking-wider text-surface-400">
            Archived
          </span>
        </span>
      {/if}
    {/each}
    <a
      href={memoryHref}
      class="ml-auto whitespace-nowrap text-surface-300 no-underline transition-colors hover:text-surface-100 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400/60"
    >
      Memory settings →
    </a>
  </div>
{/if}
