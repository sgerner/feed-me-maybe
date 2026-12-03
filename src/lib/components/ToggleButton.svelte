<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import {
    createToggleLabelInvariant,
    resolveToggleButtonContract,
  } from '#lib/utils/toggle-button.ts';

  type BaseButtonAttributes = Omit<
    HTMLButtonAttributes,
    'type' | 'aria-pressed' | 'aria-label' | 'aria-labelledby' | 'children'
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
    icon,
    class: className = '',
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
</script>

<button
  {...restProps}
  type="button"
  class={resolvedClass || undefined}
  aria-pressed={contract.ariaPressed}
  aria-label={contract.ariaLabel}
>
  {#if icon}
    {@render icon()}
  {/if}
  {#if contract.visibleText !== null}
    <span class={labelClass || undefined}>{contract.visibleText}</span>
  {/if}
</button>
