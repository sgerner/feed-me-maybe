<script lang="ts">
  let {
    articles = $bindable([]),
    selectMode = $bindable(false),
    liveUpdates = false,
  } = $props();
</script>

<div data-testid="article-list-stub" data-live-updates={String(liveUpdates)}>
  {articles.length}
</div>
<button
  type="button"
  data-testid="append-page-stub"
  onclick={() => {
    articles = [
      ...articles,
      {
        id: 'extra-' + articles.length,
        title: 'Extra',
        url: 'https://alpha.example.com/' + articles.length,
      },
    ];
  }}
>
  Append
</button>
