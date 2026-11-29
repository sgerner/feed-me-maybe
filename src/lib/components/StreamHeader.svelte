<script lang="ts">
  import type { Snippet } from 'svelte';

  let {
    title,
    eyebrow,
    subtitle,
    srOnly = false,
    class: className = '',
    heading,
    badges,
    actions,
  }: {
    title?: string;
    eyebrow?: string | Snippet;
    subtitle?: string | Snippet;
    srOnly?: boolean;
    class?: string;
    heading?: Snippet;
    badges?: Snippet;
    actions?: Snippet;
  } = $props();
</script>

{#if srOnly}
  {#if heading}
    {@render heading()}
  {:else if title}
    <h1 class="sr-only">{title}</h1>
  {/if}
{:else}
  <header
    class={`mb-4 flex flex-col gap-3 md:mb-6 lg:flex-row lg:items-start lg:justify-between ${className}`.trim()}
  >
    <div class="min-w-0 flex-1">
      {#if eyebrow}
        {#if typeof eyebrow === 'string'}
          <p class="eyebrow text-primary-300">{eyebrow}</p>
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

    {#if actions}
      <div
        class="flex shrink-0 flex-wrap items-center gap-2 empty:hidden lg:justify-end"
      >
        {@render actions()}
      </div>
    {/if}
  </header>
{/if}
