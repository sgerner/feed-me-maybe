<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import ModalHeader from '#lib/components/ModalHeader.svelte';
  import { attachFocusTrap, type MaybeGetter } from '#lib/utils/focus-trap.ts';
  import {
    getSingleKeyShortcutsEnabled,
    SINGLE_KEY_SHORTCUTS_CHANGE_EVENT,
    setSingleKeyShortcutsEnabled,
  } from '#lib/utils/keyboard-shortcuts.ts';

  let {
    open = $bindable(false),
    reader = false,
    readerMode = null,
    previouslyFocused = null,
    fallbackFocus,
  }: {
    open?: boolean;
    reader?: boolean;
    readerMode?: 'app' | 'iframe' | 'proxy' | 'archive' | null;
    previouslyFocused?: HTMLElement | null;
    fallbackFocus?: MaybeGetter<HTMLElement | null | undefined>;
  } = $props();
  let dialogEl = $state<HTMLDivElement | null>(null);
  let singleKeyShortcutsEnabled = $state(true);

  type ShortcutSection = {
    title: string;
    items: Array<{ key: string; description: string }>;
  };

  const globalSection: ShortcutSection = {
    title: 'Global & Navigation',
    items: [
      { key: '?', description: 'Show keyboard shortcuts' },
      {
        key: 'Cmd+K / Ctrl+K',
        description: 'Quick jump to category, feed, or view',
      },
      { key: 'g c', description: 'Quick jump to category or feed' },
      { key: '/', description: 'Search library' },
      { key: '+', description: 'Add new feed' },
      { key: 'R', description: 'Sync feeds now' },
      { key: 'g a', description: 'Go to All' },
      { key: 'g b', description: 'Go to Saved' },
      { key: 'g h', description: 'Go to History' },
      { key: 'g d', description: 'Go to Briefing' },
      { key: 'g f', description: 'Go to Feeds' },
      { key: 'g s', description: 'Go to Settings' },
    ],
  };

  const listSection: ShortcutSection = {
    title: 'Article List',
    items: [
      { key: '\\', description: 'Toggle All / Unread view' },
      { key: 'j', description: 'Focus next article' },
      { key: 'k', description: 'Focus previous article' },
      { key: 'o', description: 'Open focused article' },
      { key: 'e', description: 'Expand or collapse focused article inline' },
      { key: 'v', description: 'Open original link in new tab' },
      { key: 'b', description: 'Open original link in background tab' },
      { key: 'c', description: 'Open discussion link in new tab' },
      { key: 'h', description: 'Hide focused article' },
      { key: 's', description: 'Save focused article' },
      { key: 't', description: 'Add or edit tags on focused article' },
      { key: 'z', description: 'Snooze focused article' },
      {
        key: 'Shift + S',
        description: 'Send focused article to external service',
      },
      { key: 'm', description: 'Toggle read / unread for focused article' },
      {
        key: 'Shift + K',
        description: 'Mark unread articles above focused article as read',
      },
      {
        key: 'Shift + J',
        description: 'Mark unread articles below focused article as read',
      },
      {
        key: 'Shift + A',
        description: 'Mark all unread articles in view as read',
      },
      { key: 'l', description: 'Like or boost focused article' },
      { key: 'x', description: 'Dislike and hide focused article' },
      { key: 'Enter', description: 'Open article (when focused)' },
      { key: 'Space', description: 'Open article (when focused)' },
    ],
  };

  const recoverySection: ShortcutSection = {
    title: 'Recovery',
    items: [
      { key: 'j', description: 'Focus next recovery article' },
      { key: 'k', description: 'Focus previous recovery article' },
      { key: 'Space', description: 'Toggle selection for focused article' },
      { key: 'o', description: 'Open focused article in reader' },
      { key: 'v', description: 'Open original link in new tab' },
      { key: 'r', description: 'Restore focused article' },
      { key: 'l', description: 'Keep & boost focused article' },
    ],
  };

  const isEmbeddedReaderMode = $derived(
    reader && (readerMode === 'iframe' || readerMode === 'proxy'),
  );

  const readerSection = $derived.by<ShortcutSection>(() => ({
    title: 'Article Reader',
    items: [
      { key: 'j', description: 'Go to next article' },
      { key: 'k', description: 'Go to previous article' },
      { key: 'u', description: 'Return to article list' },
      { key: 'Esc', description: 'Close overlay or return to list' },
      {
        key: 'o',
        description:
          reader && readerMode === 'archive'
            ? 'Open archived source in new tab'
            : reader && readerMode !== null
              ? 'Open original source in new tab'
              : 'Open source in new tab (archived in Archive mode)',
      },
      { key: 'v', description: 'Open original link in new tab' },
      { key: 'b', description: 'Open original link in background tab' },
      { key: 'c', description: 'Open discussion in new tab' },
      { key: 'F', description: 'Open parent feed' },
      { key: ']', description: 'Toggle focus mode (hide sidebar)' },
      ...(!isEmbeddedReaderMode
        ? [
            { key: 'Space', description: 'Page down or go to next article' },
            { key: 'Shift+Space', description: 'Page up in article' },
            {
              key: 'd',
              description:
                reader && readerMode === 'archive'
                  ? 'Fetch or refresh archived snapshot'
                  : reader && readerMode === 'app'
                    ? 'Fetch or refresh full article text'
                    : 'Fetch full or archived text',
            },
            { key: '[', description: 'Toggle table of contents' },
            { key: '{ / }', description: 'Previous / next heading' },
            { key: 'f', description: 'Toggle paragraph focus guide' },
            {
              key: '↑ / ↓',
              description: 'Previous / next paragraph (when focus guide is on)',
            },
            {
              key: 'Alt+j / Alt+k',
              description: 'Focus next / previous paragraph',
            },
            { key: 'Shift+H', description: 'Highlight focused paragraph' },
            {
              key: 'Shift+J / Shift+K',
              description: 'Next / previous saved highlight',
            },
            { key: 'y', description: 'Copy focused paragraph as quote' },
            { key: 'n', description: 'Next search match' },
            { key: 'Shift+N', description: 'Previous search match' },
            {
              key: 'Shift+G',
              description: 'Summarize or regenerate AI summary',
            },
            {
              key: 'Q',
              description: 'Translate article or show original',
            },
            { key: 'p', description: 'Listen, pause, or resume speech' },
            { key: 'Shift+P', description: 'Stop speech playback' },
            { key: ',', description: 'Decrease speech speed' },
            { key: '.', description: 'Increase speech speed' },
            { key: '←', description: 'Previous spoken block' },
            { key: '→', description: 'Next spoken block' },
          ]
        : []),
      { key: 'h', description: 'Hide or restore this article' },
      { key: 's', description: 'Toggle saved for this article' },
      { key: 't', description: 'Add or edit tags for this article' },
      { key: 'z', description: 'Snooze this article' },
      { key: 'e', description: 'Add or edit note for this article' },
      {
        key: 'Shift + S',
        description: 'Send this article to external service',
      },
      { key: 'm', description: 'Toggle read / unread for this article' },
      { key: 'l', description: 'Like this article' },
      { key: 'x', description: 'Dislike and hide this article' },
    ],
  }));

  const shortcutSections = $derived(
    reader
      ? [readerSection, globalSection, listSection, recoverySection]
      : [globalSection, listSection, recoverySection, readerSection],
  );

  onMount(() => {
    const syncShortcutPreference = () => {
      singleKeyShortcutsEnabled = getSingleKeyShortcutsEnabled();
    };

    syncShortcutPreference();
    window.addEventListener(
      SINGLE_KEY_SHORTCUTS_CHANGE_EVENT,
      syncShortcutPreference,
    );

    return () => {
      window.removeEventListener(
        SINGLE_KEY_SHORTCUTS_CHANGE_EVENT,
        syncShortcutPreference,
      );
    };
  });

  function updateShortcutPreference(event: Event) {
    singleKeyShortcutsEnabled = (event.currentTarget as HTMLInputElement)
      .checked;
    setSingleKeyShortcutsEnabled(singleKeyShortcutsEnabled);
  }

  $effect(() => {
    if (!open) return;

    return attachFocusTrap({
      container: () => dialogEl,
      initialFocus: 'container',
      initialFocusTiming: 'raf',
      previouslyFocused: untrack(() => previouslyFocused),
      fallbackFocus: untrack(() => fallbackFocus),
      onEscape: () => {
        open = false;
      },
    });
  });
</script>

{#if open}
  <div
    class="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4"
    transition:fade={{ duration: 160 }}
    onclick={(event) => {
      if (event.target === event.currentTarget) open = false;
    }}
    role="presentation"
  >
    <div
      bind:this={dialogEl}
      class="glass-card flex max-h-[90dvh] w-full max-w-md flex-col overflow-y-auto border-[var(--fmm-rule-strong)] p-6"
      transition:fly={{ y: 12, duration: 220 }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="keyboard-shortcuts-title"
      tabindex="-1"
    >
      <ModalHeader
        id="keyboard-shortcuts-title"
        title="Keyboard Shortcuts"
        spacingClass="mb-6"
        onClose={() => (open = false)}
      />

      <label
        class="mb-5 flex cursor-pointer items-start gap-3 border-b border-[var(--fmm-rule)] pb-5"
      >
        <input
          type="checkbox"
          class="mt-1 h-4 w-4 accent-[var(--fmm-accent)]"
          checked={singleKeyShortcutsEnabled}
          onchange={updateShortcutPreference}
        />
        <span class="space-y-1">
          <span class="block text-sm font-semibold text-[var(--fmm-ink)]">
            Enable single-character shortcuts
          </span>
          <span
            class="block text-xs leading-relaxed text-[var(--fmm-ink-muted)]"
          >
            Turn this off to disable single-key and g-chord navigation, search,
            sync, outline, speech, and article triage shortcuts.
          </span>
        </span>
      </label>

      <div class="min-h-0 flex-1 space-y-6 overflow-y-auto pr-1">
        {#each shortcutSections as section (section.title)}
          <section class="space-y-2.5">
            <h4
              class="text-xs font-bold uppercase tracking-wider text-[var(--fmm-ink-muted)]"
            >
              {section.title}
            </h4>
            <div class="space-y-2.5">
              {#each section.items as shortcut (`${section.title}:${shortcut.key}`)}
                <div class="flex items-center justify-between gap-3">
                  <span class="text-sm text-[var(--fmm-ink-secondary)]">
                    {shortcut.description}
                  </span>
                  <kbd
                    class="fmm-kbd shrink-0 px-2 py-1 text-xs font-mono text-[var(--fmm-accent-fg)]"
                  >
                    {shortcut.key}
                  </kbd>
                </div>
              {/each}
            </div>
          </section>
        {/each}
      </div>
      <p class="mt-5 text-xs text-[var(--fmm-ink-muted)]">
        Press <kbd
          class="fmm-kbd px-1.5 py-0.5 font-mono text-[var(--fmm-accent-fg)]"
        >
          ?
        </kbd> outside a text field to open this list while single-key shortcuts are
        enabled.
      </p>
    </div>
  </div>
{/if}
