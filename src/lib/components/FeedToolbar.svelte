<script lang="ts">
  import { getContext, type Snippet } from 'svelte';

  let {
    children,
    actions,
    filters,
    showQuickJump = true,
    class: className = '',
  }: {
    children: Snippet;
    actions?: Snippet;
    filters?: Snippet;
    showQuickJump?: boolean;
    class?: string;
  } = $props();

  const openQuickJump = getContext<(() => void) | undefined>('openQuickJump');
</script>

<div class={`mb-3 flex flex-col gap-2.5 md:mb-5 ${className}`.trim()}>
  <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      {@render children()}
    </div>
    {#if actions || (showQuickJump && openQuickJump)}
      <div class="flex flex-wrap items-center gap-2 empty:hidden">
        {#if actions}
          {@render actions()}
        {/if}
        {#if showQuickJump && openQuickJump}
          <button
            type="button"
            data-quick-jump-trigger
            aria-haspopup="dialog"
            class="btn preset-tonal inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-xs font-medium md:hidden"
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
  </div>
  {#if filters}
    {@render filters()}
  {/if}
</div>
