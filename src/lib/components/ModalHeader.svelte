<script lang="ts">
  import {
    guardAriaDisabledClick,
    guardAriaDisabledKeydown,
  } from '#lib/utils/focus.ts';

  interface Props {
    id: string;
    title: string;
    onClose: () => void;
    closeDisabled?: boolean;
    spacingClass?: 'mb-4' | 'mb-6';
  }

  let {
    id,
    title,
    onClose,
    closeDisabled = false,
    spacingClass = 'mb-4',
  }: Props = $props();

  function handleCloseClick(
    event: MouseEvent & { currentTarget: HTMLButtonElement },
  ) {
    if (guardAriaDisabledClick(event, closeDisabled)) return;
    onClose();
  }

  function handleCloseKeydown(
    event: KeyboardEvent & { currentTarget: HTMLButtonElement },
  ) {
    guardAriaDisabledKeydown(event, closeDisabled);
  }
</script>

<div class="{spacingClass} flex items-center justify-between">
  <h3 {id} class="text-lg font-bold">{title}</h3>
  <button
    type="button"
    class="btn-icon"
    onclick={handleCloseClick}
    onkeydown={handleCloseKeydown}
    aria-disabled={closeDisabled ? 'true' : undefined}
    aria-label="Close"
  >
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
    >
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  </button>
</div>
