<script lang="ts">
  import type { Snippet } from 'svelte';
  import type {
    HTMLButtonAttributes,
    MouseEventHandler,
  } from 'svelte/elements';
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
    busy?: boolean;
    disabled?: boolean;
    buttonEl?: HTMLButtonElement | null;
    labelClass?: string;
    pressedClass?: string;
    unpressedClass?: string;
    contextKey?: unknown;
    icon?: Snippet;
  }

  let {
    pressed,
    label,
    accessibleLabel,
    iconOnly = false,
    busy = false,
    disabled = false,
    buttonEl = $bindable<HTMLButtonElement | null>(null),
    labelClass,
    pressedClass = '',
    unpressedClass = '',
    contextKey,
    icon,
    class: className = '',
    onclick,
    'aria-busy': ariaBusyProp,
    'aria-disabled': ariaDisabledProp,
    ...restProps
  }: Props = $props();

  const checkLabelInvariant = createToggleLabelInvariant();

  const contract = $derived(
    resolveToggleButtonContract({
      pressed,
      label,
      accessibleLabel,
      iconOnly,
    }),
  );

  const isBusy = $derived(
    Boolean(busy) || ariaBusyProp === true || ariaBusyProp === 'true',
  );
  const isInactive = $derived(
    isBusy ||
      Boolean(disabled) ||
      ariaDisabledProp === true ||
      ariaDisabledProp === 'true',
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

  const handleClick: MouseEventHandler<HTMLButtonElement> = (event) => {
    if (
      isInactive ||
      event.currentTarget.getAttribute('aria-disabled') === 'true'
    ) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    onclick?.(event);
  };
</script>

<button
  {...restProps}
  bind:this={buttonEl}
  type="button"
  class={resolvedClass || undefined}
  aria-pressed={contract.ariaPressed}
  aria-label={contract.ariaLabel}
  aria-disabled={isInactive}
  aria-busy={isBusy}
  onclick={handleClick}
>
  {#if icon}
    {@render icon()}
  {/if}
  {#if contract.visibleText !== null}
    <span class={labelClass || undefined}>{contract.visibleText}</span>
  {/if}
</button>
