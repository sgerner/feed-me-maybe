<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import {
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';

  const DEFAULT_BASE_CLASS =
    'btn preset-filled-primary-500 inline-flex min-h-11 items-center justify-center gap-2';

  type Props = Omit<HTMLButtonAttributes, 'children' | 'class'> & {
    busy?: boolean;
    ariaDisabled?: boolean;
    label?: string;
    busyLabel?: string;
    baseClass?: string;
    class?: string;
    iconClass?: string;
    spinnerClass?: string;
    labelClass?: string;
    buttonEl?: HTMLButtonElement | null;
    icon?: Snippet;
    children?: Snippet;
  };

  let {
    type = 'button',
    busy = false,
    disabled = false,
    ariaDisabled = false,
    label = '',
    busyLabel,
    baseClass = DEFAULT_BASE_CLASS,
    class: className = '',
    iconClass = '',
    spinnerClass = 'animate-spin',
    labelClass = '',
    buttonEl = $bindable<HTMLButtonElement | null>(null),
    icon,
    children,
    onclick,
    onkeydown,
    'aria-disabled': ariaDisabledAttr,
    ...restProps
  }: Props = $props();

  const isInactive = $derived(
    busy ||
      Boolean(disabled) ||
      Boolean(ariaDisabled) ||
      ariaDisabledAttr === true ||
      ariaDisabledAttr === 'true',
  );

  const resolvedClass = $derived(
    [baseClass, className].filter(Boolean).join(' '),
  );

  const resolvedLabelClass = $derived(
    [labelClass, isInactive ? 'opacity-65' : ''].filter(Boolean).join(' '),
  );

  const resolvedIconClass = $derived(
    [iconClass, isInactive ? 'opacity-65' : ''].filter(Boolean).join(' '),
  );

  const resolvedSpinnerClass = $derived(
    [spinnerClass, !iconClass && isInactive ? 'opacity-65' : '']
      .filter(Boolean)
      .join(' '),
  );

  function handleClick(
    event: MouseEvent & { currentTarget: EventTarget & HTMLButtonElement },
  ) {
    if (guardAriaDisabledClick(event, isInactive)) {
      return;
    }
    onclick?.(event);
  }

  function handleKeydown(
    event: KeyboardEvent & { currentTarget: EventTarget & HTMLButtonElement },
  ) {
    if (guardAriaDisabledKeydown(event, isInactive)) {
      return;
    }
    onkeydown?.(event);
  }

  $effect(() => {
    if (type !== 'submit' || !buttonEl) return;
    const form = buttonEl.form ?? buttonEl.closest('form');
    if (!form) return;

    const handleFormSubmit = (event: Event) => {
      if (event.target && event.target !== form) return;
      const submitter = (event as SubmitEvent).submitter;
      if (submitter && submitter !== buttonEl) return;
      if (isInactive || buttonEl?.getAttribute('aria-disabled') === 'true') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
      }
    };

    const doc = form.ownerDocument;
    doc?.addEventListener('submit', handleFormSubmit, true);
    form.addEventListener('submit', handleFormSubmit, true);
    return () => {
      doc?.removeEventListener('submit', handleFormSubmit, true);
      form.removeEventListener('submit', handleFormSubmit, true);
    };
  });
</script>

<button
  bind:this={buttonEl}
  {type}
  class={resolvedClass || undefined}
  aria-disabled={isInactive}
  aria-busy={busy}
  onclick={handleClick}
  onkeydown={handleKeydown}
  {...restProps}
>
  {#if busy}
    {#if resolvedIconClass}
      <span class={resolvedIconClass}>
        <svg
          class={spinnerClass || undefined}
          xmlns="http://www.w3.org/2000/svg"
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <path d="M21 12a9 9 0 1 1-6.219-8.56" />
        </svg>
      </span>
    {:else}
      <svg
        class={resolvedSpinnerClass || undefined}
        xmlns="http://www.w3.org/2000/svg"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        aria-hidden="true"
      >
        <path d="M21 12a9 9 0 1 1-6.219-8.56" />
      </svg>
    {/if}
    {#if resolvedLabelClass}
      <span class={resolvedLabelClass}>{busyLabel ?? label}</span>
    {:else}
      {busyLabel ?? label}
    {/if}
  {:else}
    {#if icon}
      {#if resolvedIconClass}
        <span class={resolvedIconClass}>{@render icon()}</span>
      {:else}
        {@render icon()}
      {/if}
    {/if}
    {#if children}
      {#if isInactive}
        <span class="opacity-65">{@render children()}</span>
      {:else}
        {@render children()}
      {/if}
    {:else if resolvedLabelClass}
      <span class={resolvedLabelClass}>{label}</span>
    {:else}
      {label}
    {/if}
  {/if}
</button>
