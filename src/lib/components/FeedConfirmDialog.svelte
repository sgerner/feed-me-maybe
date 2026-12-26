<script lang="ts">
  import { onMount, tick, type Snippet } from 'svelte';
  import {
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';
  import {
    hasShortcutModifiers,
    isEditableTarget,
    isModalTargetOrOpen,
  } from '#lib/utils/keyboard-shortcuts.ts';

  let {
    element = $bindable<HTMLDivElement | null>(null),
    idPrefix,
    heading,
    description,
    details,
    warning = '',
    confirmLabel,
    busyLabel = confirmLabel,
    cancelLabel = 'Cancel',
    tone = 'danger',
    busy = false,
    class: extraClass = 'mb-6',
    onConfirm,
    onCancel,
  }: {
    element?: HTMLDivElement | null;
    idPrefix: string;
    heading: string;
    description: string;
    details?: Snippet;
    warning?: string;
    confirmLabel: string;
    busyLabel?: string;
    cancelLabel?: string;
    tone?: 'danger' | 'warning';
    busy?: boolean;
    class?: string;
    onConfirm: (triggerEl?: HTMLButtonElement | null) => void | Promise<void>;
    onCancel: () => void | Promise<void>;
  } = $props();

  let cancelButtonEl = $state<HTMLButtonElement | null>(null);

  const headingId = $derived(`${idPrefix}-heading`);
  const descriptionId = $derived(`${idPrefix}-description`);
  const detailsId = $derived(`${idPrefix}-details`);
  const warningId = $derived(`${idPrefix}-warning`);
  const hasWarning = $derived(warning.trim().length > 0);
  const describedByIds = $derived(
    [descriptionId, details ? detailsId : null, hasWarning ? warningId : null]
      .filter((id): id is string => Boolean(id))
      .join(' '),
  );

  onMount(() => {
    cancelButtonEl?.focus();
    void tick().then(() => {
      cancelButtonEl?.focus();
    });

    const handleKeydown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        hasShortcutModifiers(event)
      ) {
        return;
      }
      const activeEl = document.activeElement;
      if (
        busy ||
        isModalTargetOrOpen(event.target) ||
        isEditableTarget(event.target) ||
        (activeEl && isEditableTarget(activeEl))
      ) {
        return;
      }
      event.preventDefault();
      void onCancel();
    };

    document.addEventListener('keydown', handleKeydown);
    return () => {
      document.removeEventListener('keydown', handleKeydown);
    };
  });
</script>

<div
  bind:this={element}
  class="glass-card flex flex-col gap-3 border border-l-2 p-4 md:flex-row md:items-center md:justify-between {extraClass}"
  style={tone === 'warning'
    ? 'border-color: var(--fmm-warning-border); border-left-color: var(--fmm-warning-fg); background-color: var(--fmm-warning-bg);'
    : 'border-color: var(--fmm-error-border); border-left-color: var(--fmm-error-fg); background-color: var(--fmm-error-bg);'}
  role="alertdialog"
  aria-labelledby={headingId}
  aria-describedby={describedByIds}
>
  <div class="text-sm text-[var(--fmm-ink)]">
    <h2
      id={headingId}
      class="text-sm font-semibold"
      style={tone === 'warning'
        ? 'color: var(--fmm-warning-fg);'
        : 'color: var(--fmm-error-fg);'}
    >
      {heading}
    </h2>
    <p id={descriptionId} class="mt-1 text-[var(--fmm-ink-secondary)]">
      {description}
    </p>
    {#if details}
      <div id={detailsId} class="mt-2">
        {@render details()}
      </div>
    {/if}
    {#if hasWarning}
      <p
        id={warningId}
        class="mt-1 text-xs font-medium"
        style="color: var(--fmm-warning-fg);"
      >
        {warning}
      </p>
    {/if}
  </div>
  <div class="flex shrink-0 items-center gap-2">
    <button
      type="button"
      class="btn px-3 py-1.5 text-xs {tone === 'warning'
        ? 'action-btn'
        : 'preset-tonal-error'}"
      style={tone === 'warning'
        ? 'border-color: var(--fmm-warning-border); background: var(--fmm-warning-bg); color: var(--fmm-warning-fg);'
        : undefined}
      aria-disabled={busy}
      aria-busy={busy}
      onclick={(event) => {
        if (guardAriaDisabledClick(event, busy)) return;
        void onConfirm(event.currentTarget);
      }}
      onkeydown={(event) => guardAriaDisabledKeydown(event, busy)}
    >
      {busy ? busyLabel : confirmLabel}
    </button>
    <button
      type="button"
      class="btn preset-tonal px-3 py-1.5 text-xs"
      bind:this={cancelButtonEl}
      aria-disabled={busy}
      onclick={(event) => {
        if (guardAriaDisabledClick(event, busy)) return;
        void onCancel();
      }}
      onkeydown={(event) => guardAriaDisabledKeydown(event, busy)}
    >
      {cancelLabel}
    </button>
  </div>
</div>
