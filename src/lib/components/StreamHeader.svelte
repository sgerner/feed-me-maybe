<script lang="ts">
  import { getContext, type Snippet } from 'svelte';

  let {
    title,
    eyebrow,
    subtitle,
    srOnly = false,
    showQuickJump = true,
    class: className = '',
    heading,
    badges,
    actions,
  }: {
    title?: string;
    eyebrow?: string | Snippet;
    subtitle?: string | Snippet;
    srOnly?: boolean;
    showQuickJump?: boolean;
    class?: string;
    heading?: Snippet;
    badges?: Snippet;
    actions?: Snippet;
  } = $props();

  const openQuickJump = getContext<(() => void) | undefined>('openQuickJump');
</script>

{#if srOnly}
  {#if heading}
    {@render heading()}
  {:else if title}
    <h1 class="sr-only">{title}</h1>
  {/if}
{:else}
  <header
    class={`stream-header mb-4 flex flex-col gap-3 border-b border-[var(--fmm-rule-strong)] pb-4 md:mb-6 lg:flex-row lg:items-start lg:justify-between ${className}`.trim()}
  >
    <div class="min-w-0 flex-1">
      {#if eyebrow}
        {#if typeof eyebrow === 'string'}
          <p class="eyebrow text-[var(--fmm-accent)]">{eyebrow}</p>
        {:else}
          {@render eyebrow()}
        {/if}
      {/if}

      {#if heading}
        {@render heading()}
      {:else if title}
        <h1 class="section-title break-words">{title}</h1>
      {/if}

      {#if subtitle}
        {#if typeof subtitle === 'string'}
          <p class="section-subtitle max-w-2xl">{subtitle}</p>
        {:else}
          {@render subtitle()}
        {/if}
      {/if}

      {#if badges}
        {@render badges()}
      {/if}
    </div>

    {#if actions || (showQuickJump && openQuickJump)}
      <div
        class="flex shrink-0 flex-wrap items-center gap-2 empty:hidden lg:justify-end"
      >
        {#if actions}
          {@render actions()}
        {/if}
        {#if showQuickJump && openQuickJump}
          <button
            type="button"
            data-quick-jump-trigger
            aria-haspopup="dialog"
            class="btn preset-tonal inline-flex h-9 items-center gap-1.5 rounded-none px-3 text-xs font-medium md:hidden"
            onclick={() => openQuickJump()}
            title="Quick jump (⌘K)"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-4-4" />
            </svg>
            <span>Jump</span>
          </button>
        {/if}
      </div>
    {/if}
  </header>
{/if}
