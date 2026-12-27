<script lang="ts">
  import { onMount } from 'svelte';
  import {
    ENCLOSURE_PLAYBACK_RATES,
    type EnclosurePlaybackRate,
  } from '#lib/client/enclosure-playback.ts';
  import {
    attachAudioElement,
    clearAudioQueue,
    detachAudioElement,
    flushAudioResume,
    formatAudioTime,
    getAudioPlayerState,
    handleAudioCanPlayEvent,
    handleAudioEndedEvent,
    handleAudioErrorEvent,
    handleAudioLoadedMetadata,
    handleAudioPauseEvent,
    handleAudioPlayEvent,
    handleAudioSeekedEvent,
    handleAudioTimeUpdateEvent,
    loadAndPlayAudio,
    pauseAudio,
    playNextQueuedAudio,
    removeQueuedAudioTrack,
    reorderAudioQueue,
    seekAudioBy,
    seekAudioTo,
    setAudioPlaybackRate,
    stopAndDismissAudio,
    toggleAudioPlayPause,
    type AudioTrack,
  } from '#lib/stores/audio-player.svelte.ts';
  import { isModalTargetOrOpen } from '#lib/utils/keyboard-shortcuts.ts';
  import { syncSelectElementValue } from '#lib/utils/reader-tts.ts';

  let {
    inert = false,
    offline = false,
  }: {
    inert?: boolean;
    offline?: boolean;
  } = $props();

  const audioState = getAudioPlayerState();
  let audioEl = $state<HTMLAudioElement | null>(null);
  let queueOpen = $state(false);
  let queueWrapEl = $state<HTMLDivElement | null>(null);
  let queueToggleBtn = $state<HTMLButtonElement | null>(null);

  const effectiveDuration = $derived(
    audioState.duration !== null &&
      Number.isFinite(audioState.duration) &&
      audioState.duration > 0
      ? audioState.duration
      : 0,
  );
  const clampedCurrentTime = $derived(
    effectiveDuration > 0
      ? Math.min(effectiveDuration, Math.max(0, audioState.currentTime))
      : Math.max(0, audioState.currentTime),
  );
  const canSeek = $derived(!offline && audioState.metadataReady);
  const queueCount = $derived(audioState.queue.length);
  // The server renders an empty queue, so wait for mount before showing a restored one.
  let mounted = $state(false);
  const showPlayer = $derived(
    mounted && (audioState.track !== null || queueCount > 0),
  );

  $effect(() => {
    if (!showPlayer && queueOpen) {
      queueOpen = false;
    }
  });

  $effect(() => {
    if (!queueOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // A modal opened above the popover owns Escape.
      if (isModalTargetOrOpen(event.target, document)) return;
      event.preventDefault();
      queueOpen = false;
      queueToggleBtn?.focus();
    };
    const handlePointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (queueWrapEl && target && !queueWrapEl.contains(target)) {
        queueOpen = false;
      }
    };
    document.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  });

  $effect(() => {
    const el = audioEl;
    if (!el) return;
    attachAudioElement(el);
    return () => {
      detachAudioElement(el);
    };
  });

  onMount(() => {
    mounted = true;
    const handlePageHide = () => {
      flushAudioResume(true);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushAudioResume(true);
      }
    };
    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (audioState.isPlaying) {
        pauseAudio();
      } else {
        flushAudioResume(true);
      }
    };
  });

  function handleSpeedChange(event: Event) {
    const target = event.currentTarget as HTMLSelectElement | null;
    if (!target) return;
    const parsed = Number(target.value);
    const matched = ENCLOSURE_PLAYBACK_RATES.find(
      (rate): rate is EnclosurePlaybackRate => rate === parsed,
    );
    if (matched !== undefined) {
      setAudioPlaybackRate(matched);
    }
  }

  function handleSeekInput(event: Event) {
    const target = event.currentTarget as HTMLInputElement | null;
    if (!target) return;
    const nextTime = Number(target.value);
    if (Number.isFinite(nextTime)) {
      seekAudioTo(nextTime);
    }
  }

  function handlePlayQueuedNow(item: AudioTrack) {
    removeQueuedAudioTrack(item.articleId, item.enclosureUrl);
    void loadAndPlayAudio(item);
  }
</script>

<audio
  id="root-audio-player-element"
  bind:this={audioEl}
  preload="metadata"
  class="sr-only"
  aria-hidden="true"
  onloadedmetadata={handleAudioLoadedMetadata}
  onplay={handleAudioPlayEvent}
  onpause={handleAudioPauseEvent}
  ontimeupdate={handleAudioTimeUpdateEvent}
  onseeked={handleAudioSeekedEvent}
  onended={handleAudioEndedEvent}
  onerror={handleAudioErrorEvent}
  onloadeddata={handleAudioCanPlayEvent}
  oncanplay={handleAudioCanPlayEvent}
></audio>

{#if showPlayer}
  <aside
    id="audio-mini-player"
    class="audio-mini-player"
    class:audio-mini-player-queue-only={!audioState.track}
    aria-label="Audio player"
    {inert}
  >
    <div class="audio-mini-player-inner">
      {#if audioState.track}
        <div class="audio-mini-player-meta">
          <a
            id="audio-mini-player-link"
            href={`/articles/${audioState.track.articleId}`}
            class="audio-mini-player-title"
            title={audioState.track.articleTitle}
          >
            {audioState.track.articleTitle}
          </a>
          {#if audioState.track.feedTitle}
            <span class="audio-mini-player-feed">
              {audioState.track.feedTitle}
            </span>
          {/if}
        </div>
      {/if}

      <div class="audio-mini-player-controls">
        {#if audioState.track}
          <button
            id="audio-mini-player-skip-back"
            type="button"
            disabled={!canSeek}
            class="audio-mini-player-btn audio-mini-player-skip"
            aria-label="Skip back 15 seconds"
            onclick={() => seekAudioBy(-15)}
          >
            -15s
          </button>

          <button
            id="audio-mini-player-toggle"
            type="button"
            class="audio-mini-player-btn audio-mini-player-play"
            aria-label={audioState.isPlaying ? 'Pause audio' : 'Play audio'}
            onclick={() => void toggleAudioPlayPause()}
          >
            {#if audioState.isPlaying}
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <rect x="6" y="4" width="4" height="16" rx="1" />
                <rect x="14" y="4" width="4" height="16" rx="1" />
              </svg>
            {:else}
              <svg
                xmlns="http://www.w3.org/2000/svg"
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <polygon points="6 4 20 12 6 20 6 4" />
              </svg>
            {/if}
          </button>

          <button
            id="audio-mini-player-skip-forward"
            type="button"
            disabled={!canSeek}
            class="audio-mini-player-btn audio-mini-player-skip"
            aria-label="Skip forward 30 seconds"
            onclick={() => seekAudioBy(30)}
          >
            +30s
          </button>
        {/if}

        <button
          id="audio-mini-player-next"
          type="button"
          disabled={queueCount === 0 || offline}
          class="audio-mini-player-btn audio-mini-player-next"
          aria-label="Play next queued episode"
          onclick={() => void playNextQueuedAudio()}
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="currentColor"
            aria-hidden="true"
          >
            <polygon points="5 4 15 12 5 20 5 4" />
            <rect x="17" y="4" width="2.5" height="16" rx="0.5" />
          </svg>
        </button>

        {#if audioState.track}
          <div class="audio-mini-player-progress">
            <span class="audio-mini-player-time">
              {formatAudioTime(clampedCurrentTime)}
            </span>
            <input
              id="audio-mini-player-seek"
              type="range"
              min="0"
              max={effectiveDuration}
              step="1"
              value={clampedCurrentTime}
              disabled={!canSeek || effectiveDuration <= 0}
              aria-label="Seek audio"
              class="audio-mini-player-range"
              oninput={handleSeekInput}
            />
            <span class="audio-mini-player-time">
              {effectiveDuration > 0
                ? formatAudioTime(effectiveDuration)
                : '--:--'}
            </span>
          </div>

          <select
            id="audio-mini-player-speed"
            aria-label="Playback speed"
            use:syncSelectElementValue={{
              value: String(audioState.playbackRate),
              count: ENCLOSURE_PLAYBACK_RATES.length,
            }}
            onchange={handleSpeedChange}
            class="audio-mini-player-speed"
          >
            {#each ENCLOSURE_PLAYBACK_RATES as rate (rate)}
              <option
                value={String(rate)}
                selected={audioState.playbackRate === rate}
              >
                {rate}x
              </option>
            {/each}
          </select>
        {/if}

        <div class="audio-mini-player-queue-wrap" bind:this={queueWrapEl}>
          <button
            id="audio-mini-player-queue-toggle"
            bind:this={queueToggleBtn}
            type="button"
            class="audio-mini-player-btn audio-mini-player-queue-toggle"
            aria-expanded={queueOpen}
            aria-controls="audio-mini-player-queue-popover"
            aria-label={queueCount > 0 ? `Up Next (${queueCount})` : 'Up Next'}
            onclick={() => {
              queueOpen = !queueOpen;
            }}
          >
            <span>Up Next</span>
            <span
              id="audio-mini-player-queue-count"
              class="audio-mini-player-queue-count"
            >
              {queueCount}
            </span>
          </button>

          {#if queueOpen}
            <div
              id="audio-mini-player-queue-popover"
              role="region"
              aria-label="Up Next queue"
              class="audio-mini-player-queue-popover"
            >
              <div class="audio-mini-player-queue-header">
                <span class="audio-mini-player-queue-title">
                  Up Next ({queueCount})
                </span>
                <button
                  id="audio-mini-player-queue-clear"
                  type="button"
                  disabled={queueCount === 0}
                  class="audio-mini-player-queue-clear"
                  aria-label="Clear all queued episodes"
                  onclick={() => clearAudioQueue()}
                >
                  Clear all
                </button>
              </div>

              {#if queueCount === 0}
                <p class="audio-mini-player-queue-empty">No episodes queued.</p>
              {:else}
                <ol class="audio-mini-player-queue-list">
                  {#each audioState.queue as item, index (`${item.articleId}:${item.enclosureUrl}`)}
                    <li
                      class="audio-mini-player-queue-item"
                      data-queue-item-id={item.articleId}
                    >
                      <div class="audio-mini-player-queue-item-meta">
                        <span
                          class="audio-mini-player-queue-item-title"
                          title={item.articleTitle}
                        >
                          {item.articleTitle}
                        </span>
                        {#if item.feedTitle || item.durationSeconds}
                          <span class="audio-mini-player-queue-item-sub">
                            {#if item.feedTitle}{item.feedTitle}{/if}
                            {#if item.feedTitle && item.durationSeconds}
                              ·
                            {/if}
                            {#if item.durationSeconds}
                              {formatAudioTime(item.durationSeconds)}
                            {/if}
                          </span>
                        {/if}
                      </div>

                      <div class="audio-mini-player-queue-item-actions">
                        <button
                          type="button"
                          data-queue-play
                          disabled={offline}
                          class="audio-mini-player-queue-action-btn"
                          aria-label={`Play now: ${item.articleTitle}`}
                          onclick={() => handlePlayQueuedNow(item)}
                        >
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="currentColor"
                            aria-hidden="true"
                          >
                            <polygon points="6 4 20 12 6 20 6 4" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          data-queue-move-up
                          disabled={index === 0}
                          class="audio-mini-player-queue-action-btn"
                          aria-label={`Move up: ${item.articleTitle}`}
                          onclick={() => reorderAudioQueue(index, index - 1)}
                        >
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            aria-hidden="true"
                          >
                            <path d="m18 15-6-6-6 6" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          data-queue-move-down
                          disabled={index === queueCount - 1}
                          class="audio-mini-player-queue-action-btn"
                          aria-label={`Move down: ${item.articleTitle}`}
                          onclick={() => reorderAudioQueue(index, index + 1)}
                        >
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            aria-hidden="true"
                          >
                            <path d="m6 9 6 6 6-6" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          data-queue-remove
                          class="audio-mini-player-queue-action-btn"
                          aria-label={`Remove from Up Next: ${item.articleTitle}`}
                          onclick={() =>
                            removeQueuedAudioTrack(
                              item.articleId,
                              item.enclosureUrl,
                            )}
                        >
                          <svg
                            xmlns="http://www.w3.org/2000/svg"
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            aria-hidden="true"
                          >
                            <path d="M18 6 6 18" />
                            <path d="m6 6 12 12" />
                          </svg>
                        </button>
                      </div>
                    </li>
                  {/each}
                </ol>
              {/if}
            </div>
          {/if}
        </div>

        {#if audioState.track}
          <button
            id="audio-mini-player-close"
            type="button"
            class="audio-mini-player-btn audio-mini-player-close"
            aria-label="Close audio player"
            onclick={stopAndDismissAudio}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        {/if}
      </div>
    </div>

    {#if audioState.error}
      <p
        id="audio-mini-player-error"
        role="alert"
        class="audio-mini-player-error"
      >
        {audioState.error}
      </p>
    {/if}
  </aside>
{/if}
