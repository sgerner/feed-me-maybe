<script lang="ts">
  import { guardAriaDisabled } from '#lib/utils/focus.ts';

  interface Props {
    id: string;
    title: string;
    onClose: () => void;
    spacingClass?: 'mb-4' | 'mb-6';
    closeDisabled?: boolean;
  }

  let {
    id,
    title,
    onClose,
    spacingClass = 'mb-4',
    closeDisabled = false,
  }: Props = $props();
</script>

<div class="{spacingClass} flex items-center justify-between">
  <h3 {id} class="text-lg font-bold">{title}</h3>
  <button
    type="button"
    class="btn-icon"
    aria-disabled={closeDisabled ? 'true' : undefined}
    onclick={(event) => {
      if (guardAriaDisabled(event, closeDisabled)) return;
      onClose();
    }}
    aria-label="Close"
  >
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"><path d="M18 6 6 18M6 6l12 12" /></svg
    >
  </button>
</div>
