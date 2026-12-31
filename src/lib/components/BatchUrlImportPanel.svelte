<script lang="ts">
  import {
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';

  type Props = {
    busy?: boolean;
    idPrefix: string;
    class?: string;
    onPreview: (
      text: string,
      options?: { label?: string; trigger?: HTMLElement | null },
    ) => void | Promise<void>;
    onClose?: () => void;
  };

  let {
    busy = false,
    idPrefix,
    class: className = '',
    onPreview,
    onClose,
  }: Props = $props();

  let urlListText = $state('');
  let fileInputEl = $state<HTMLInputElement | null>(null);
  let submitButtonEl = $state<HTMLButtonElement | null>(null);
  let fileButtonEl = $state<HTMLButtonElement | null>(null);

  const submitDisabled = $derived(busy || !urlListText.trim());

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (submitDisabled) return;
    await onPreview(urlListText, {
      label: 'Pasted URL list',
      trigger: submitButtonEl,
    });
  }

  async function handleFileChange(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || busy) return;
    const content = await file.text();
    if (!content.trim()) return;
    urlListText = content;
    await onPreview(content, {
      label: file.name || 'URL list file',
      trigger: fileButtonEl,
    });
  }
</script>

<section
  class="p-4 {className}"
  aria-labelledby="{idPrefix}-url-list-import-heading"
>
  <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
    <div>
      <h2
        id="{idPrefix}-url-list-import-heading"
        class="text-sm font-semibold text-[var(--fmm-ink)]"
      >
        Import from URL list or CSV
      </h2>
      <p class="mt-0.5 text-xs text-[var(--fmm-ink-muted)]">
        Paste newline-separated feed or site URLs, a Newsboat urls file, or CSV
        rows. Up to 25 unique URLs are discovered and previewed before
        subscribing.
      </p>
    </div>
    {#if onClose}
      <button
        type="button"
        class="btn preset-tonal min-h-8 px-2.5 text-xs"
        aria-disabled={busy ? 'true' : undefined}
        onclick={(event) => {
          if (guardAriaDisabledClick(event, busy)) return;
          onClose();
        }}
        onkeydown={(event) => guardAriaDisabledKeydown(event, busy)}
      >
        Close
      </button>
    {/if}
  </div>

  <form class="space-y-2.5" onsubmit={(event) => void handleSubmit(event)}>
    <label class="sr-only" for="{idPrefix}-url-list-textarea">
      Feed or site URLs (one per line or CSV)
    </label>
    <textarea
      id="{idPrefix}-url-list-textarea"
      rows="4"
      class="input glass-input w-full font-mono text-xs"
      bind:value={urlListText}
      readonly={busy}
      aria-disabled={busy ? 'true' : undefined}
      placeholder="https://example.com/feed.xml&#10;https://another-blog.org/"
    ></textarea>

    <input
      bind:this={fileInputEl}
      type="file"
      accept=".txt,.csv,text/plain,text/csv"
      class="sr-only"
      tabindex="-1"
      aria-hidden="true"
      onchange={(event) => void handleFileChange(event)}
    />

    <div class="flex flex-wrap items-center gap-2">
      <button
        bind:this={submitButtonEl}
        type="submit"
        class="btn preset-filled-primary-500 min-h-9 px-3 text-xs {submitDisabled
          ? 'cursor-not-allowed opacity-65'
          : ''}"
        aria-disabled={submitDisabled ? 'true' : undefined}
        aria-busy={busy ? 'true' : undefined}
        onclick={(event) => guardAriaDisabledClick(event, submitDisabled)}
        onkeydown={(event) => guardAriaDisabledKeydown(event, submitDisabled)}
      >
        {busy ? 'Discovering…' : 'Preview feeds'}
      </button>
      <button
        bind:this={fileButtonEl}
        type="button"
        class="btn preset-tonal min-h-9 px-3 text-xs {busy
          ? 'cursor-not-allowed opacity-65'
          : ''}"
        aria-disabled={busy ? 'true' : undefined}
        onclick={(event) => {
          if (guardAriaDisabledClick(event, busy)) return;
          fileInputEl?.click();
        }}
        onkeydown={(event) => guardAriaDisabledKeydown(event, busy)}
      >
        Choose .txt / .csv
      </button>
    </div>
  </form>
</section>
