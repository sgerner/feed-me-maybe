<script lang="ts">
  import { fromAction } from 'svelte/attachments';
  import { isBrokenThumbnailElement } from '#lib/client/article-card.ts';

  let {
    src = null,
    variant = 'card',
    class: customClass = '',
    imgClass = 'h-full w-full object-contain',
    lazy = undefined,
  }: {
    src?: string | null;
    variant?: 'card' | 'sidebar';
    class?: string;
    imgClass?: string;
    lazy?: boolean;
  } = $props();

  let failedSrc = $state<string | null>(null);

  const normalizedSrc = $derived(src?.trim() || '');
  const showImage = $derived(
    normalizedSrc.length > 0 && failedSrc !== normalizedSrc,
  );
  const shouldLazyLoad = $derived(lazy !== false);
  const containerClass = $derived(
    customClass ||
      (variant === 'sidebar'
        ? 'flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden bg-[var(--fmm-surface-hover)]'
        : 'flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden border border-[var(--fmm-rule)] bg-[var(--fmm-canvas)]'),
  );

  function markBroken(url: string) {
    if (url) {
      failedSrc = url;
    }
  }

  function monitorIcon(node: HTMLImageElement, currentSrc: string) {
    let trackedSrc = currentSrc;
    if (isBrokenThumbnailElement(node)) {
      markBroken(trackedSrc);
    }
    return {
      update(nextSrc: string) {
        trackedSrc = nextSrc;
        if (isBrokenThumbnailElement(node)) {
          markBroken(trackedSrc);
        }
      },
    };
  }

  function handleLoad(event: Event) {
    const img = event.currentTarget as HTMLImageElement | null;
    if ((img?.naturalWidth ?? 0) === 0) {
      markBroken(normalizedSrc);
    }
  }
</script>

<span class={containerClass}>
  {#if showImage}
    <img
      src={normalizedSrc}
      alt=""
      class={imgClass}
      loading={shouldLazyLoad ? 'lazy' : undefined}
      decoding={shouldLazyLoad ? 'async' : undefined}
      {@attach fromAction(monitorIcon, () => normalizedSrc)}
      onload={handleLoad}
      onerror={() => markBroken(normalizedSrc)}
    />
  {:else if variant === 'sidebar'}
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      aria-hidden="true"
      style="color: var(--fmm-ink-muted);"
    >
      <path d="M4 11a9 9 0 0 1 9 9" /><path d="M4 4a16 16 0 0 1 16 16" /><circle
        cx="5"
        cy="19"
        r="1"
      />
    </svg>
  {:else}
    <span class="text-lg" style="color: var(--fmm-accent);" aria-hidden="true">
      ✦
    </span>
  {/if}
</span>
