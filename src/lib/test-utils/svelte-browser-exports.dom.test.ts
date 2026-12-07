import { describe, expect, it } from 'vitest';

describe('Vitest dom project public Svelte 5 browser export resolution', () => {
  it('resolves all 6 Svelte 5 browser subpaths via public export conditions', async () => {
    const svelteMod = await import('svelte');
    const customRendererFlagSpecifier = [
      'svelte',
      'internal',
      'flags',
      'custom-renderer',
    ].join('/');
    const customRendererFlagMod: unknown = await import(
      /* @vite-ignore */ customRendererFlagSpecifier
    );
    const legacyMod = await import('svelte/legacy');
    const reactivityMod = await import('svelte/reactivity');
    const rendererMod = await import('svelte/renderer');
    const storeMod = await import('svelte/store');

    expect(typeof svelteMod.mount).toBe('function');
    expect(typeof svelteMod.unmount).toBe('function');
    expect(typeof svelteMod.flushSync).toBe('function');
    expect(customRendererFlagMod).toBeDefined();
    expect(typeof legacyMod.createBubbler).toBe('function');
    expect(typeof reactivityMod.SvelteSet).toBe('function');
    expect(typeof reactivityMod.SvelteMap).toBe('function');
    expect(typeof rendererMod.createRenderer).toBe('function');
    expect(typeof storeMod.writable).toBe('function');
    expect(typeof storeMod.readable).toBe('function');
  });
});
