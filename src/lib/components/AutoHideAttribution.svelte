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
    <span class="font-medium text-[var(--fmm-ink-muted)]">
      Related preferences
    </span>
    {#each features as feature (`${feature.type}|${feature.label}|${feature.id}`)}
      {const typeLabel = $derived(
        formatPreferenceType(feature.type, 'negative'),
      )}
      {const displayLabel = $derived(
        formatPreferenceLabel(feature.label, feature.type),
      )}
      {const isArchiving = $derived(archivingPrefId === feature.id)}
      {const isDisabled = $derived(isArchiving || offline)}
      <span
        data-attribution-chip
        data-attribution-active={feature.active ? 'true' : 'false'}
        data-pref-id={feature.id}
        class="inline-flex items-center border py-0.5 {feature.active
          ? 'gap-1.5 pl-2 pr-1'
          : 'gap-1 border-[var(--fmm-rule)] bg-[var(--fmm-canvas)] px-2 text-[var(--fmm-ink-muted)]'}"
        style={feature.active
          ? 'border-color: var(--fmm-warning-border); background: var(--fmm-warning-bg); color: var(--fmm-warning-fg);'
          : undefined}
      >
        <a
          href={`/settings/memory?pref=${encodeURIComponent(feature.id)}`}
          class="no-underline transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fmm-focus-ring)]"
          title={feature.active
            ? `Inspect "${typeLabel}: ${displayLabel}" in Memory settings`
            : `View archived preference "${typeLabel}: ${displayLabel}" in Memory settings`}
        >
          {typeLabel} · {displayLabel}
        </a>
        {#if feature.active}
          <button
            type="button"
            class="px-1.5 py-0.5 text-[11px] font-semibold transition-colors hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fmm-focus-ring)] aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            style="color: var(--fmm-warning-fg);"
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
          <span
            class="text-[10px] uppercase tracking-wider text-[var(--fmm-ink-muted)]"
          >
            Archived
          </span>
        {/if}
      </span>
    {/each}
    {#if showMemoryLink}
      <a
        href={memoryHref}
        class="ml-auto whitespace-nowrap text-[var(--fmm-ink-muted)] no-underline transition-colors hover:text-[var(--fmm-ink)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fmm-focus-ring)]"
      >
        Memory settings →
      </a>
    {/if}
  </div>
{/if}
