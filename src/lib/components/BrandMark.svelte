<script lang="ts">
  let {
    size = 36,
    class: className = '',
    loading = undefined,
    decoding = undefined,
  }: {
    size?: number;
    class?: string;
    loading?: 'eager' | 'lazy';
    decoding?: 'sync' | 'async' | 'auto';
  } = $props();
</script>

<img
  src="/brand-mark.svg"
  width={size}
  height={size}
  alt=""
  aria-hidden="true"
  draggable="false"
  {loading}
  {decoding}
  class={className}
/>
