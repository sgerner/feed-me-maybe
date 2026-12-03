<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import {
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';
  import {
    createToggleLabelInvariant,
    resolveToggleButtonContract,
  } from '#lib/utils/toggle-button.ts';

  type BaseButtonAttributes = Omit<
    HTMLButtonAttributes,
    | 'type'
    | 'disabled'
    | 'aria-pressed'
    | 'aria-label'
    | 'aria-labelledby'
    | 'children'
  >;

  interface Props extends BaseButtonAttributes {
    pressed: boolean;
    label: string;
    accessibleLabel?: string;
    iconOnly?: boolean;
    labelClass?: string;
    pressedClass?: string;
    unpressedClass?: string;
    contextKey?: unknown;
    busy?: boolean;
    disabled?: boolean;
    buttonEl?: HTMLButtonElement | null;
    icon?: Snippet;
  }

  let {
    pressed,
    label,
    accessibleLabel,
    iconOnly = false,
    labelClass,
    pressedClass = '',
    unpressedClass = '',
    contextKey,
    busy = false,
    disabled = false,
    buttonEl = $bindable<HTMLButtonElement | null>(null),
    icon,
    class: className = '',
    onclick,
    onkeydown,
    'aria-busy': ariaBusyAttr,
    'aria-disabled': ariaDisabledAttr,
    ...restProps
  }: Props = $props();

  const checkLabelInvariant = createToggleLabelInvariant();

  const isBusy = $derived(
    Boolean(busy) || ariaBusyAttr === true || ariaBusyAttr === 'true',
  );

  const isInactive = $derived(
    isBusy ||
      Boolean(disabled) ||
      ariaDisabledAttr === true ||
      ariaDisabledAttr === 'true',
  );

  const contract = $derived(
    resolveToggleButtonContract({
      pressed,
      label,
      accessibleLabel,
      iconOnly,
    }),
  );

  $effect.pre(() => {
    checkLabelInvariant({
      pressed: Boolean(pressed),
      ariaLabel: contract.ariaLabel,
      visibleText: contract.visibleText,
      contextKey,
    });
  });

  const resolvedClass = $derived(
    [className, pressed ? pressedClass : unpressedClass]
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
</script>

<button
  bind:this={buttonEl}
  {...restProps}
  type="button"
  class={resolvedClass || undefined}
  aria-pressed={contract.ariaPressed}
  aria-label={contract.ariaLabel}
  aria-disabled={isInactive}
  aria-busy={isBusy}
  onclick={handleClick}
  onkeydown={handleKeydown}
>
  {#if icon}
    {@render icon()}
  {/if}
  {#if contract.visibleText !== null}
    <span class={labelClass || undefined}>{contract.visibleText}</span>
  {/if}
</button>
