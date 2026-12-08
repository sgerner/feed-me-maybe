<script lang="ts">
  import {
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';
  import {
    formatPreferenceLabel,
    formatPreferenceType,
    type AutoHideAttributionFeature,
  } from '#lib/utils/preference-format.ts';

  let {
    features,
    archivingPrefId = null,
    compact = false,
    offline = false,
    showMemoryLink = true,
    onArchive,
  }: {
    features: readonly AutoHideAttributionFeature[];
    archivingPrefId?: string | null;
    compact?: boolean;
    offline?: boolean;
    showMemoryLink?: boolean;
    onArchive: (
      feature: AutoHideAttributionFeature,
      trigger?: HTMLButtonElement | null,
    ) => void;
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
      {@const isDisabled = isArchiving || offline}
      <span
        data-attribution-chip
        data-attribution-active={feature.active ? 'true' : 'false'}
        data-pref-id={feature.id}
        class="inline-flex items-center rounded border py-0.5 {feature.active
          ? 'gap-1.5 border-warning-500/30 bg-warning-500/10 pl-2 pr-1 text-warning-200'
          : 'gap-1 border-surface-400/20 bg-surface-500/10 px-2 text-surface-300'}"
      >
        <a
          href={`/settings/memory?pref=${encodeURIComponent(feature.id)}`}
          class="no-underline transition-colors hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 {feature.active
            ? 'hover:text-warning-100 focus-visible:ring-warning-400/70'
            : 'hover:text-surface-100 focus-visible:ring-primary-400/60'}"
          title={feature.active
            ? `Inspect "${typeLabel}: ${displayLabel}" in Memory settings`
            : `View archived preference "${typeLabel}: ${displayLabel}" in Memory settings`}
        >
          {typeLabel} · {displayLabel}
        </a>
        {#if feature.active}
          <button
            type="button"
            class="rounded px-1.5 py-0.5 text-[11px] font-semibold text-warning-200 transition-colors hover:bg-warning-500/20 hover:text-warning-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-warning-400/70 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            aria-disabled={isDisabled}
            aria-busy={isArchiving}
            aria-label={`Archive preference ${typeLabel}: ${displayLabel}`}
            title={offline
              ? 'Reconnect to archive preference'
              : 'Archive preference'}
            onclick={(event) => {
              event.stopPropagation();
              if (guardAriaDisabledClick(event, isDisabled)) {
                if (!isArchiving && offline) {
                  onArchive(feature, event.currentTarget);
                }
                return;
              }
              onArchive(feature, event.currentTarget);
            }}
            onkeydown={(event) => {
              if (guardAriaDisabledKeydown(event, isDisabled)) {
                if (!isArchiving && offline) {
                  onArchive(feature, event.currentTarget);
                }
              }
            }}
          >
            {isArchiving ? 'Archiving…' : 'Archive'}
          </button>
        {:else}
          <span class="text-[10px] uppercase tracking-wider text-surface-400">
            Archived
          </span>
        {/if}
      </span>
    {/each}
    {#if showMemoryLink}
      <a
        href={memoryHref}
        class="ml-auto whitespace-nowrap text-surface-300 no-underline transition-colors hover:text-surface-100 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-400/60"
      >
        Memory settings →
      </a>
    {/if}
  </div>
{/if}
