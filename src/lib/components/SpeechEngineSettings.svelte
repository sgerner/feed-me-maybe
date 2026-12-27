<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import {
    detectBrowserVoiceBackend,
    downloadBrowserVoice,
    isBrowserVoiceCached,
    isBrowserVoiceReady,
    removeBrowserVoice,
  } from '#lib/client/browser-voice.ts';
  import { fetchWithCsrf } from '#lib/client/csrf.ts';
  import {
    cancelReaderSpeech,
    loadVoiceSample,
    readStoredEnhancedVoice,
    readStoredSpeechEngine,
    writeStoredEnhancedVoice,
    writeStoredSpeechEngine,
  } from '#lib/client/reader-speech.ts';
  import {
    findSpeechVoice,
    getSpeechVoices,
    isSpeechEngine,
    type SpeechEngine,
  } from '#lib/speech-engine.ts';

  type Config = {
    defaultEngine: 'device' | 'server';
    baseUrl: string;
    model: string;
    voice: string;
    hasApiKey: boolean;
    managedBaseUrl: string;
  };

  let { config }: { config: Config } = $props();

  const OPENAI_BASE_URL = 'https://api.openai.com/v1';

  let engine = $state<SpeechEngine | ''>('');
  let enhancedVoice = $state('');
  let sampleStatus = $state('');
  let sampleAudio: HTMLAudioElement | null = null;
  let sampleAudioUrl = '';
  let sampleRequestId = 0;
  let testAudio: HTMLAudioElement | null = null;
  let testAudioUrl = '';
  let destroyed = false;
  let backend = $state<'webgpu' | 'wasm' | null>(null);
  let downloaded = $state(false);
  let progress = $state<number | null>(null);
  let voiceStatus = $state('');

  // The form starts from the saved values and is edited locally from there.
  // svelte-ignore state_referenced_locally
  let form = $state({ ...config, apiKey: '' });
  let busy = $state(false);
  let serverStatus = $state('');
  let serverFailed = $state(false);

  const downloadSize = $derived(backend === 'webgpu' ? '330 MB' : '100 MB');

  const activeEngine = $derived(engine || config.defaultEngine);
  const voiceModel = $derived(
    activeEngine === 'browser' ? 'kokoro' : config.model,
  );
  const voiceGroups = $derived(
    activeEngine === 'device' ? [] : getSpeechVoices(voiceModel),
  );
  const defaultVoice = $derived(
    activeEngine === 'browser' ? 'af_heart' : config.voice,
  );

  function stopSampleAudio(): void {
    sampleAudio?.pause();
    sampleAudio = null;
    if (sampleAudioUrl) {
      URL.revokeObjectURL(sampleAudioUrl);
      sampleAudioUrl = '';
    }
  }

  function stopTestAudio(): void {
    testAudio?.pause();
    testAudio = null;
    if (testAudioUrl) {
      URL.revokeObjectURL(testAudioUrl);
      testAudioUrl = '';
    }
  }

  function getSelectedKokoroVoice(voice = enhancedVoice): string {
    return findSpeechVoice('kokoro', voice)?.id ?? '';
  }

  async function syncBrowserVoiceCacheStatus(
    warmIfOnline: boolean,
  ): Promise<void> {
    if (activeEngine !== 'browser' || !downloaded) return;
    const voice = enhancedVoice;
    const selectedVoice = getSelectedKokoroVoice(voice);
    const cached = await isBrowserVoiceCached(selectedVoice);
    if (destroyed || activeEngine !== 'browser' || voice !== enhancedVoice) {
      return;
    }
    if (cached) {
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      sampleStatus =
        'This voice is not downloaded for offline use yet. Connect to the internet to download it.';
      return;
    }
    if (warmIfOnline) {
      try {
        await loadVoiceSample('browser');
      } catch {
        // Warming is best-effort; Play sample will report errors.
      }
    }
  }

  onMount(() => {
    engine = readStoredSpeechEngine();
    enhancedVoice = readStoredEnhancedVoice();
    downloaded = isBrowserVoiceReady();
    void detectBrowserVoiceBackend().then((detected) => {
      backend = detected;
    });
    void syncBrowserVoiceCacheStatus(false);
  });

  onDestroy(() => {
    destroyed = true;
    sampleRequestId += 1;
    stopSampleAudio();
    stopTestAudio();
  });

  function selectEngine(event: Event): void {
    const { value } = event.currentTarget as HTMLSelectElement;
    engine = isSpeechEngine(value) ? value : '';
    cancelReaderSpeech();
    stopSampleAudio();
    sampleStatus = '';
    writeStoredSpeechEngine(engine);
    void syncBrowserVoiceCacheStatus(true);
  }

  function selectVoice(event: Event): void {
    enhancedVoice = (event.currentTarget as HTMLSelectElement).value;
    writeStoredEnhancedVoice(enhancedVoice);
    void playSample();
  }

  async function playSample(): Promise<void> {
    const currentEngine = activeEngine;
    if (currentEngine === 'device') return;
    const voice = enhancedVoice;
    const requestId = ++sampleRequestId;
    cancelReaderSpeech();
    stopSampleAudio();
    if (currentEngine === 'browser') {
      const selectedVoice = getSelectedKokoroVoice(voice);
      const cached = await isBrowserVoiceCached(selectedVoice);
      if (
        destroyed ||
        requestId !== sampleRequestId ||
        voice !== enhancedVoice
      ) {
        return;
      }
      if (
        !cached &&
        typeof navigator !== 'undefined' &&
        navigator.onLine === false
      ) {
        sampleStatus =
          'This voice is not downloaded for offline use yet. Connect to the internet to download it.';
        return;
      }
    }
    sampleStatus = 'Loading sample…';
    try {
      const blob = await loadVoiceSample(currentEngine);
      // A newer choice or unmount supersedes this sample.
      if (
        destroyed ||
        requestId !== sampleRequestId ||
        voice !== enhancedVoice
      ) {
        return;
      }
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      let cleanedUp = false;
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        URL.revokeObjectURL(url);
        if (sampleAudioUrl === url) sampleAudioUrl = '';
        if (sampleAudio === audio) sampleAudio = null;
      };
      sampleAudio = audio;
      sampleAudioUrl = url;
      audio.addEventListener('ended', cleanup);
      audio.addEventListener('error', cleanup);
      sampleStatus = '';
      await audio.play();
    } catch (error) {
      if (destroyed || requestId !== sampleRequestId) return;
      stopSampleAudio();
      // Some browsers only allow sound directly after a tap.
      sampleStatus =
        error instanceof Error && error.name === 'NotAllowedError'
          ? 'Tap Play sample to listen.'
          : 'Could not play the sample.';
    }
  }

  async function download(): Promise<void> {
    if (!backend || progress !== null) return;
    progress = 0;
    voiceStatus = '';
    try {
      const speed = await downloadBrowserVoice(
        backend,
        (fraction) => {
          progress = fraction;
        },
        getSelectedKokoroVoice(),
      );
      downloaded = true;
      if (speed >= 1.2) {
        engine = 'browser';
        writeStoredSpeechEngine(engine);
        voiceStatus = `Ready. This device generates speech at ${speed.toFixed(1)}× listening speed.`;
      } else {
        voiceStatus = `Downloaded, but this device is too slow for smooth playback (${speed.toFixed(1)}× listening speed). Expect pauses if you choose it.`;
      }
    } catch (error) {
      voiceStatus = `Could not set up the voice: ${error instanceof Error ? error.message : 'unknown error'}`;
    } finally {
      progress = null;
    }
  }

  async function remove(): Promise<void> {
    stopSampleAudio();
    await removeBrowserVoice();
    downloaded = false;
    voiceStatus = '';
    sampleStatus = '';
    if (engine === 'browser') {
      engine = '';
      writeStoredSpeechEngine(engine);
    }
  }

  function applyPreset(event: Event): void {
    const { value } = event.currentTarget as HTMLSelectElement;
    if (value === 'openai') {
      form.baseUrl = OPENAI_BASE_URL;
      form.model = 'gpt-4o-mini-tts';
      form.voice = 'alloy';
    } else if (value === 'kokoro') {
      form.baseUrl = config.managedBaseUrl;
      form.model = 'kokoro';
      form.voice = 'af_heart';
    }
  }

  async function readError(response: Response): Promise<string> {
    const body = (await response.json().catch(() => null)) as {
      error?: string;
    } | null;
    return body?.error ?? `Request failed (HTTP ${response.status}).`;
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    busy = true;
    serverFailed = false;
    serverStatus = 'Saving…';
    try {
      const { defaultEngine, baseUrl, model, voice, apiKey } = form;
      const response = await fetchWithCsrf('/api/speech/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultEngine, baseUrl, model, voice, apiKey }),
      });
      if (!response.ok) throw new Error(await readError(response));
      form = { ...((await response.json()) as Config), apiKey: '' };
      await invalidateAll();
      serverStatus = 'Saved.';
      if (form.baseUrl) await testVoice();
    } catch (error) {
      serverFailed = true;
      serverStatus = error instanceof Error ? error.message : 'Could not save.';
    } finally {
      busy = false;
    }
  }

  async function testVoice(): Promise<void> {
    stopTestAudio();
    serverStatus = 'Saved. Testing the voice…';
    const startedAt = performance.now();
    const response = await fetchWithCsrf('/api/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // A unique sentence avoids timing a cached result.
      body: JSON.stringify({
        text: `This is how your articles will sound. The time is ${new Date().toLocaleTimeString('en')}.`,
      }),
      timeoutMs: 95_000,
    });
    if (!response.ok) {
      throw new Error(
        `Saved, but the test failed. ${await readError(response)}`,
      );
    }
    const blob = await response.blob();
    if (destroyed) return;
    const url = URL.createObjectURL(blob);
    const elapsed = (performance.now() - startedAt) / 1000;
    const audio = new Audio(url);
    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      URL.revokeObjectURL(url);
      if (testAudioUrl === url) testAudioUrl = '';
      if (testAudio === audio) testAudio = null;
    };
    testAudio = audio;
    testAudioUrl = url;
    audio.addEventListener('ended', cleanup);
    audio.addEventListener('error', cleanup);
    try {
      await new Promise<void>((resolve, reject) => {
        audio.addEventListener('loadedmetadata', () => resolve());
        audio.addEventListener('error', () =>
          reject(new Error('Saved, but the server sent audio we cannot play.')),
        );
      });
    } catch (error) {
      cleanup();
      throw error;
    }
    if (destroyed) {
      cleanup();
      return;
    }
    serverStatus =
      elapsed > audio.duration
        ? `Saved. The voice works, but the server took ${elapsed.toFixed(1)}s to make ${audio.duration.toFixed(1)}s of speech, so playback will pause between passages.`
        : `Saved. The voice works (${elapsed.toFixed(1)}s to make ${audio.duration.toFixed(1)}s of speech).`;
    await audio.play().catch(() => {
      cleanup();
    });
  }
</script>

<div class="mt-3 space-y-4">
  <label class="label">
    <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
      Read with
    </span>
    <select
      data-settings-speech-engine
      class="select glass-input min-h-11 text-sm"
      value={engine}
      onchange={selectEngine}
    >
      <option value="">
        Default ({config.defaultEngine === 'server'
          ? 'server voice'
          : 'device voice'})
      </option>
      <option value="device">Device voice</option>
      <option value="server" disabled={!config.baseUrl}>
        Server voice{config.baseUrl ? '' : ' (not set up)'}
      </option>
      <option value="browser" disabled={!downloaded}>
        Downloaded voice{downloaded ? '' : ' (not downloaded)'}
      </option>
    </select>
  </label>

  {#if voiceGroups.length > 0}
    <div>
      <label class="label">
        <span class="mb-1 block text-xs text-[var(--fmm-ink-muted)]">
          Voice
        </span>
        <select
          data-settings-enhanced-voice
          class="select glass-input min-h-11 text-sm"
          value={findSpeechVoice(voiceModel, enhancedVoice)?.id ?? ''}
          onchange={selectVoice}
        >
          <option value="">
            Default ({findSpeechVoice(voiceModel, defaultVoice)?.name ??
              defaultVoice})
          </option>
          {#each voiceGroups as group (group.label)}
            <optgroup label={group.label}>
              {#each group.voices as voice (voice.id)}
                <option value={voice.id}>{voice.name}</option>
              {/each}
            </optgroup>
          {/each}
        </select>
      </label>
      <div class="mt-2 flex flex-wrap items-center gap-3">
        <button
          type="button"
          class="action-btn min-h-11 px-4"
          onclick={() => void playSample()}
        >
          Play sample
        </button>
        <span class="text-xs" role="status">{sampleStatus}</span>
      </div>
    </div>
  {/if}

  <details class="border-t border-[var(--fmm-rule)] pt-3">
    <summary class="min-h-11 cursor-pointer py-2 text-sm">
      Download a voice to this device
    </summary>
    <p class="text-xs leading-5 text-[var(--fmm-ink-muted)]">
      Kokoro reads English articles on this device, even offline. The download
      is about {downloadSize}, from Hugging Face.
      {#if backend === 'wasm'}
        This browser cannot use the graphics chip, so it will probably be too
        slow.
      {/if}
    </p>
    <div class="mt-2 flex flex-wrap items-center gap-3">
      {#if downloaded}
        <button
          type="button"
          class="action-btn min-h-11 px-4"
          onclick={() => void remove()}
        >
          Remove download
        </button>
      {:else}
        <button
          type="button"
          class="action-btn min-h-11 px-4"
          disabled={!backend || progress !== null}
          onclick={() => void download()}
        >
          {progress === null
            ? 'Download voice'
            : progress < 1
              ? `Downloading ${Math.round(progress * 100)}%`
              : 'Testing speed…'}
        </button>
      {/if}
      <span class="text-xs" role="status">{voiceStatus}</span>
    </div>
  </details>

  <details class="border-t border-[var(--fmm-rule)] pt-3">
    <summary class="min-h-11 cursor-pointer py-2 text-sm">
      Server voice setup
    </summary>
    <form class="grid grid-cols-1 gap-4 md:grid-cols-2" onsubmit={save}>
      <p class="text-xs leading-5 text-[var(--fmm-ink-muted)] md:col-span-2">
        Works with OpenAI, a Kokoro server, or any service with an
        OpenAI-compatible speech API. Article text is sent to the address below.
      </p>
      <label class="label">
        <span class="mb-1 block text-xs">Service</span>
        <select
          class="select glass-input min-h-11 text-sm"
          onchange={applyPreset}
        >
          <option value="">Custom</option>
          <option value="kokoro">Kokoro (self-hosted)</option>
          <option value="openai">OpenAI (paid)</option>
        </select>
      </label>
      <label class="label">
        <span class="mb-1 block text-xs">Server address</span>
        <input
          class="input glass-input min-h-11 text-sm"
          type="url"
          placeholder="https://example.com/v1"
          bind:value={form.baseUrl}
        />
      </label>
      <label class="label">
        <span class="mb-1 block text-xs">Model</span>
        <input
          class="input glass-input min-h-11 text-sm"
          bind:value={form.model}
        />
      </label>
      <label class="label">
        <span class="mb-1 block text-xs">Voice</span>
        <input
          class="input glass-input min-h-11 text-sm"
          bind:value={form.voice}
        />
      </label>
      <label class="label">
        <span class="mb-1 block text-xs">
          API key{form.hasApiKey ? ' (saved; leave blank to keep)' : ''}
        </span>
        <input
          class="input glass-input min-h-11 text-sm"
          type="password"
          autocomplete="off"
          bind:value={form.apiKey}
        />
      </label>
      <label class="label">
        <span class="mb-1 block text-xs">Default for all devices</span>
        <select
          class="select glass-input min-h-11 text-sm"
          bind:value={form.defaultEngine}
        >
          <option value="device">Device voice</option>
          <option value="server">Server voice</option>
        </select>
      </label>
      <div class="flex flex-wrap items-center gap-3 md:col-span-2">
        <button type="submit" class="action-btn min-h-11 px-4" disabled={busy}>
          Save and test
        </button>
        <span class="text-xs" role={serverFailed ? 'alert' : 'status'}>
          {serverStatus}
        </span>
      </div>
    </form>
  </details>
</div>
