<script lang="ts">
  import {
    COLOR_MODES,
    THEMES,
    themeStore,
    type ColorModePreference,
  } from '#lib/stores/theme.svelte.ts';

  const MODE_LABELS: Record<ColorModePreference, string> = {
    system: 'System',
    light: 'Light',
    dark: 'Dark',
  };

  let currentTheme = $derived(
    THEMES.find((theme) => theme.name === themeStore.current) ?? THEMES[0],
  );

  function selectTheme(name: string) {
    themeStore.set(name);
  }
</script>

<div class="space-y-5">
  <div
    class="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--fmm-rule)] pb-3.5"
  >
    <p class="text-sm text-[var(--fmm-ink)]">
      <span class="font-semibold">{currentTheme.label}</span>
      <span class="text-[var(--fmm-ink-muted)]">
        · {MODE_LABELS[themeStore.mode]} ({themeStore.resolvedMode})
      </span>
    </p>

    <div class="feed-sort-tabs" role="group" aria-label="Color mode">
      {#each COLOR_MODES as mode (mode)}
        <button
          type="button"
          class={[
            'feed-sort-tab',
            { 'feed-sort-tab-active': themeStore.mode === mode },
          ]}
          aria-pressed={themeStore.mode === mode}
          onclick={() => themeStore.setMode(mode)}
        >
          {MODE_LABELS[mode]}
        </button>
      {/each}
    </div>
  </div>

  <div
    id="theme-collection"
    class="grid grid-cols-2 border-t border-l border-[var(--fmm-rule)] sm:grid-cols-3 lg:grid-cols-4"
  >
    {#each THEMES as { name, label } (name)}
      <button
        type="button"
        data-theme={name}
        aria-pressed={currentTheme.name === name}
        class="group relative flex min-h-24 flex-col justify-between gap-3 border-r border-b border-[var(--fmm-rule)] bg-[var(--fmm-surface)] p-3.5 text-left transition-colors hover:bg-[var(--fmm-surface-hover)] focus-visible:z-10"
        style={currentTheme.name === name
          ? 'box-shadow: inset 3px 0 0 0 var(--fmm-accent-rule); background: var(--fmm-surface-active);'
          : ''}
        onclick={() => selectTheme(name)}
      >
        <div class="flex w-full items-center justify-between gap-2">
          <span
            class="text-[11px] font-bold uppercase tracking-[0.1em] transition-colors {currentTheme.name ===
            name
              ? 'text-[var(--fmm-accent)]'
              : 'text-[var(--fmm-ink-secondary)] group-hover:text-[var(--fmm-ink)]'}"
          >
            {label}
          </span>
          {#if currentTheme.name === name}
            <span
              class="text-[10px] font-bold uppercase tracking-wider text-[var(--fmm-accent)]"
              aria-hidden="true"
            >
              Active
            </span>
          {/if}
        </div>

        <div class="flex h-3 w-full gap-0.5" aria-hidden="true">
          <div
            class="h-full flex-1"
            style="background-color: var(--color-primary-500)"
          ></div>
          <div
            class="h-full flex-1"
            style="background-color: var(--color-secondary-500)"
          ></div>
          <div
            class="h-full flex-1"
            style="background-color: var(--color-tertiary-500)"
          ></div>
          <div
            class="h-full flex-1"
            style="background-color: var(--color-surface-500)"
          ></div>
        </div>
      </button>
    {/each}
  </div>
</div>
