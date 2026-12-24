<script lang="ts">
  import { onMount } from 'svelte';
  import {
    ENCLOSURE_PLAYBACK_RATES,
    type EnclosurePlaybackRate,
  } from '#lib/client/enclosure-playback.ts';
  import {
    attachAudioElement,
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
    pauseAudio,
    seekAudioBy,
    seekAudioTo,
    setAudioPlaybackRate,
    stopAndDismissAudio,
    toggleAudioPlayPause,
  } from '#lib/stores/audio-player.svelte.ts';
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

  $effect(() => {
    const el = audioEl;
    if (!el) return;
    attachAudioElement(el);
    return () => {
      detachAudioElement(el);
    };
  });

  onMount(() => {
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

{#if audioState.track}
  <aside
    id="audio-mini-player"
    class="audio-mini-player"
    aria-label="Audio player"
    {inert}
  >
    <div class="audio-mini-player-inner">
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

      <div class="audio-mini-player-controls">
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
