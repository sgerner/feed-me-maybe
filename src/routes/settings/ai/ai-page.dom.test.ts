import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiModel, AiProvider } from '#lib/server/ai/types.ts';
import { setupDomTestEnv } from '#lib/test-utils/dom.ts';
import Page from './+page.svelte';

function createModel(id: string, name: string): AiModel {
  return {
    id,
    name,
    contextWindow: 128000,
    reasoning: false,
    toolCall: true,
    inputPrice: 2.5,
    outputPrice: 10,
  };
}

function createProvidersFixture(): AiProvider[] {
  const manyOpenAiModels = Array.from({ length: 57 }, (_, i) => {
    const num = String(i + 1).padStart(2, '0');
    return createModel(`gpt-model-${num}`, `GPT Model ${num}`);
  });

  return [
    {
      id: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      requiredEnvVars: [],
      models: manyOpenAiModels,
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      requiredEnvVars: ['ANTHROPIC_API_KEY'],
      models: [
        createModel('claude-3-5-haiku', 'Claude 3.5 Haiku'),
        createModel('claude-3-5-sonnet', 'Claude 3.5 Sonnet'),
        createModel('claude-3-7-sonnet', 'Claude 3.7 Sonnet'),
      ],
    },
  ];
}

describe('AI settings model search combobox and listbox accessibility', () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      await fn?.();
    }
    vi.unstubAllGlobals();
  });

  async function mountAiSettingsPage(
    providers: AiProvider[] = createProvidersFixture(),
    options: {
      configResponse?: Record<string, unknown>;
      configResponseFn?: () => Response | Promise<Response>;
      providersResponse?: () => Response | Promise<Response>;
      onPostConfig?: (
        body: Record<string, unknown>,
      ) =>
        | Response
        | Record<string, unknown>
        | void
        | Promise<Response | Record<string, unknown> | void>;
      onPostTest?: (
        body: Record<string, unknown>,
      ) => Response | Promise<Response> | Record<string, unknown>;
    } = {},
  ) {
    const env = setupDomTestEnv();
    (env.document as unknown as { cookie?: string }).cookie ??= '';
    (
      env.window.Element.prototype as unknown as { scrollIntoView?: () => void }
    ).scrollIntoView ??= () => {};

    const prevRaf = env.window.requestAnimationFrame;
    const prevCancelRaf = env.window.cancelAnimationFrame;
    const timerRaf = (cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0) as unknown as number;
    const timerCancelRaf = (id: number) =>
      clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
    env.window.requestAnimationFrame = timerRaf;
    env.window.cancelAnimationFrame = timerCancelRaf;
    vi.stubGlobal('requestAnimationFrame', timerRaf);
    vi.stubGlobal('cancelAnimationFrame', timerCancelRaf);

    cleanupFns.push(() => {
      env.window.requestAnimationFrame = prevRaf;
      env.window.cancelAnimationFrame = prevCancelRaf;
      env.cleanup();
    });

    let currentConfigResponse: Record<string, unknown> =
      options.configResponse ?? {
        aiEnabled: true,
        aiConfigured: false,
        configs: [],
      };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/ai/providers')) {
          if (options.providersResponse) {
            return await options.providersResponse();
          }
          return Response.json({ providers });
        }
        if (init?.method === 'POST' && url.includes('/api/ai/test')) {
          const parsedBody = init.body
            ? (JSON.parse(String(init.body)) as Record<string, unknown>)
            : {};
          const outcome = await options.onPostTest?.(parsedBody);
          if (outcome instanceof Response) {
            return outcome;
          }
          return Response.json(
            outcome ?? {
              ok: true,
              status: 200,
              durationMs: 42,
              model: String(parsedBody.modelId ?? 'test-model'),
              error: null,
            },
          );
        }
        if (init?.method === 'POST' && url.includes('/api/ai/config')) {
          const parsedBody = init.body
            ? (JSON.parse(String(init.body)) as Record<string, unknown>)
            : {};
          const nextConfig = await options.onPostConfig?.(parsedBody);
          if (nextConfig instanceof Response) {
            return nextConfig;
          }
          if (nextConfig) {
            currentConfigResponse = nextConfig;
          } else if (parsedBody.clear) {
            currentConfigResponse = {
              aiEnabled: true,
              aiConfigured: false,
              configs: [],
            };
          }
          return Response.json({ success: true });
        }
        if (options.configResponseFn) {
          return await options.configResponseFn();
        }
        return Response.json(currentConfigResponse);
      }),
    );

    const instance = mount(Page, { target: env.container });
    cleanupFns.push(() => unmount(instance));
    flushSync();

    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    const input = env.container.querySelector(
      'input[role="combobox"]',
    ) as HTMLInputElement | null;
    expect(input).not.toBeNull();

    function typeQuery(value: string) {
      input!.value = value;
      input!.dispatchEvent(new Event('input', { bubbles: true }));
      flushSync();
    }

    function pressKey(key: string) {
      const event = Object.assign(
        new Event('keydown', { bubbles: true, cancelable: true }),
        { key },
      );
      input!.dispatchEvent(event);
      flushSync();
      return event;
    }

    return {
      document: env.document,
      target: env.container,
      input: input!,
      typeQuery,
      pressKey,
    };
  }

  it('keeps the popup hidden in collapsed state, single-character queries, and Escape dismissal', async () => {
    const { target, input, typeQuery, pressKey } = await mountAiSettingsPage();

    const listbox = target.querySelector('#ai-model-options') as HTMLElement;
    expect(listbox).not.toBeNull();
    expect(listbox.getAttribute('role')).toBe('listbox');
    expect(listbox.getAttribute('aria-label')).toBe('Model suggestions');
    expect(input.getAttribute('aria-controls')).toBe('ai-model-options');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);

    const popupWrapper = listbox.parentElement as HTMLElement;
    expect(popupWrapper.hidden).toBe(true);
    expect(popupWrapper.classList.contains('hidden')).toBe(true);
    expect(popupWrapper.classList.contains('flex')).toBe(false);

    typeQuery('g');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(popupWrapper.hidden).toBe(true);
    expect(popupWrapper.classList.contains('hidden')).toBe(true);

    typeQuery('claude');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(popupWrapper.hidden).toBe(false);
    expect(popupWrapper.classList.contains('hidden')).toBe(false);
    expect(popupWrapper.classList.contains('flex')).toBe(true);

    pressKey('ArrowDown');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'ai-model-option-0',
    );

    const escapeEvent = pressKey('Escape');
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);
    expect(popupWrapper.hidden).toBe(true);
    expect(popupWrapper.classList.contains('hidden')).toBe(true);
  });

  it('keeps the listbox hidden and announces zero matches outside #ai-model-options', async () => {
    const { target, input, typeQuery } = await mountAiSettingsPage();

    typeQuery('zz-no-such-model');

    const listbox = target.querySelector('#ai-model-options') as HTMLElement;
    const popupWrapper = listbox.parentElement as HTMLElement;

    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(popupWrapper.hidden).toBe(true);
    expect(popupWrapper.classList.contains('hidden')).toBe(true);
    expect(listbox.children.length).toBe(0);

    const statuses = Array.from(target.querySelectorAll('[role="status"]'));
    const zeroMatchStatus = statuses.find((el) =>
      el.textContent?.includes('No matching models found.'),
    );
    expect(zeroMatchStatus).toBeDefined();
    expect(listbox.contains(zeroMatchStatus!)).toBe(false);
  });

  it('renders non-truncated option sets with accurate set attributes and omits truncation status', async () => {
    const { target, input, typeQuery, pressKey } = await mountAiSettingsPage();

    typeQuery('claude');

    const listbox = target.querySelector('#ai-model-options') as HTMLElement;
    const popupWrapper = listbox.parentElement as HTMLElement;

    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(popupWrapper.hidden).toBe(false);

    const listboxChildren = Array.from(listbox.children);
    expect(listboxChildren).toHaveLength(3);
    for (const [index, child] of listboxChildren.entries()) {
      expect(child.getAttribute('role')).toBe('option');
      expect(child.getAttribute('aria-setsize')).toBe('3');
      expect(child.getAttribute('aria-posinset')).toBe(String(index + 1));
    }

    expect(popupWrapper.querySelector('[role="status"]')).toBeNull();

    const searchLabel = target.querySelector(
      'label[for="ai-model-search"]',
    ) as HTMLLabelElement | null;
    expect(searchLabel).not.toBeNull();
    expect(input.id).toBe('ai-model-search');

    pressKey('ArrowDown');
    expect(listboxChildren[0].getAttribute('aria-selected')).toBe('true');
    pressKey('Enter');

    expect(input.value).toBe('Claude 3.5 Haiku');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(popupWrapper.hidden).toBe(true);
    expect(target.textContent).toContain('Claude 3.5 Haiku');

    const politeStatus = target.querySelector(
      'p.sr-only[role="status"][aria-live="polite"]',
    );
    expect(politeStatus?.textContent?.trim()).toBe(
      'Selected Claude 3.5 Haiku (Anthropic).',
    );

    // Clearing an unsaved selection resets searchQuery immediately without confirmation.
    const clearTrigger = target.querySelector(
      'button[aria-label="Clear saved model configuration"]',
    ) as HTMLButtonElement | null;
    expect(clearTrigger).not.toBeNull();
    clearTrigger!.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    expect(input.value).toBe('');
  });

  it('keeps > 50 match truncation status outside #ai-model-options with valid option ownership and set counts', async () => {
    const { target, input, typeQuery, pressKey } = await mountAiSettingsPage();

    typeQuery('gpt');

    const listbox = target.querySelector('#ai-model-options') as HTMLElement;
    const popupWrapper = listbox.parentElement as HTMLElement;

    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(popupWrapper.hidden).toBe(false);
    expect(popupWrapper.classList.contains('flex')).toBe(true);

    // Every element inside role="listbox" must be role="option" (WAI-ARIA 1.2 listbox).
    const listboxChildren = Array.from(listbox.children);
    expect(listboxChildren).toHaveLength(50);
    expect(
      listboxChildren.every((el) => el.getAttribute('role') === 'option'),
    ).toBe(true);
    expect(listbox.querySelector('[role="status"]')).toBeNull();

    expect(listboxChildren[0].getAttribute('aria-setsize')).toBe('57');
    expect(listboxChildren[0].getAttribute('aria-posinset')).toBe('1');
    expect(listboxChildren[49].getAttribute('aria-setsize')).toBe('57');
    expect(listboxChildren[49].getAttribute('aria-posinset')).toBe('50');

    // Truncation footer is a sibling after #ai-model-options inside the outer wrapper.
    const statusFooter = listbox.nextElementSibling as HTMLElement | null;
    expect(statusFooter).not.toBeNull();
    expect(statusFooter?.parentElement).toBe(popupWrapper);
    expect(statusFooter?.getAttribute('role')).toBe('status');
    expect(statusFooter?.getAttribute('aria-live')).toBe('polite');
    expect(statusFooter?.getAttribute('aria-atomic')).toBe('true');
    expect(statusFooter?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Showing 50 of 57 matches — type to narrow',
    );

    // Mousedown on the truncation footer is canceled so focus stays on the combobox input.
    const mouseDownEvent = new Event('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    statusFooter!.dispatchEvent(mouseDownEvent);
    expect(mouseDownEvent.defaultPrevented).toBe(true);

    // ArrowUp jumps to the 50th visible option (index 49) and ArrowDown wraps to index 0.
    pressKey('ArrowUp');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'ai-model-option-49',
    );
    expect(listboxChildren[49].getAttribute('aria-selected')).toBe('true');

    pressKey('ArrowDown');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'ai-model-option-0',
    );
    expect(listboxChildren[0].getAttribute('aria-selected')).toBe('true');

    // Narrowing the query below 50 matches removes the truncation status and updates aria-setsize.
    typeQuery('gpt-model-5');
    expect(listbox.children).toHaveLength(8);
    expect(listbox.children[0].getAttribute('aria-setsize')).toBe('8');
    expect(listbox.nextElementSibling).toBeNull();
  });

  it('populates searchQuery from saved models, exposes single aria-selected on configured models, and clears searchQuery when cleared', async () => {
    const { target, input, typeQuery, pressKey } = await mountAiSettingsPage(
      createProvidersFixture(),
      {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-1',
              provider_id: 'anthropic',
              model_id: 'claude-3-5-sonnet',
              custom_base_url: null,
              enabled: 1,
              has_api_key: true,
              model_available: true,
            },
          ],
        },
      },
    );

    const listbox = target.querySelector('#ai-model-options') as HTMLElement;
    const popupWrapper = listbox.parentElement as HTMLElement;

    // Initial load populates the saved model's display name while keeping suggestions dismissed.
    expect(input.value).toBe('Claude 3.5 Sonnet');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(popupWrapper.hidden).toBe(true);

    // Typing a matching query reopens suggestions and marks only the configured model aria-selected="true".
    typeQuery('claude');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    const options = Array.from(listbox.children);
    expect(options).toHaveLength(3);
    expect(options.map((el) => el.getAttribute('aria-selected'))).toEqual([
      'false',
      'true',
      'false',
    ]);

    // Arrow navigation moves single-select aria-selected="true" exclusively to activeModelIndex.
    pressKey('ArrowDown');
    expect(options.map((el) => el.getAttribute('aria-selected'))).toEqual([
      'true',
      'false',
      'false',
    ]);

    // Clearing the saved configuration resets input.value to empty.
    const clearTrigger = target.querySelector(
      'button[aria-label="Clear saved model configuration"]',
    ) as HTMLButtonElement | null;
    expect(clearTrigger).not.toBeNull();
    clearTrigger!.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();

    const confirmButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Confirm clear',
    ) as HTMLButtonElement | undefined;
    expect(confirmButton).toBeDefined();
    confirmButton!.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    expect(input.value).toBe('');
    expect(input.getAttribute('aria-expanded')).toBe('false');
  });

  it('falls back to effectiveModelId for saved custom models without announcing zero matches', async () => {
    const { target, input } = await mountAiSettingsPage(
      createProvidersFixture(),
      {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-custom',
              provider_id: 'openai',
              model_id: 'llama3.1:8b-local',
              custom_base_url: 'http://localhost:11434/v1',
              enabled: 1,
              has_api_key: true,
              model_available: true,
            },
          ],
        },
      },
    );

    expect(input.value).toBe('llama3.1:8b-local');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(target.textContent).not.toContain('No matching models found.');
  });

  it('scopes stored-credential status and placeholders to the saved provider across provider switches', async () => {
    const { target, input, typeQuery, pressKey } = await mountAiSettingsPage(
      createProvidersFixture(),
      {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-openai',
              provider_id: 'openai',
              model_id: 'gpt-model-01',
              custom_base_url: null,
              enabled: 1,
              has_api_key: true,
              model_available: true,
            },
          ],
        },
      },
    );

    const storedNotice =
      'Credentials are stored securely. Leave blank to keep them unchanged.';
    expect(target.textContent).toContain(storedNotice);
    const openAiInput = target.querySelector(
      '#ai-credential-api-key',
    ) as HTMLInputElement | null;
    expect(openAiInput?.getAttribute('placeholder')).toBe(
      'Stored securely — leave blank to keep',
    );

    // Switch to unconfigured Anthropic provider: clears stored-credential notice and uses unconfigured placeholder.
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('Enter');

    expect(input.value).toBe('Claude 3.5 Haiku');
    expect(target.textContent).not.toContain(storedNotice);
    const anthropicInput = target.querySelector(
      '#ai-credential-env-0',
    ) as HTMLInputElement | null;
    expect(anthropicInput).not.toBeNull();
    expect(anthropicInput?.getAttribute('placeholder')).toBe('Enter value...');

    // Switch back to configured OpenAI provider: restores stored-credential notice and placeholder.
    typeQuery('gpt-model-02');
    pressKey('ArrowDown');
    pressKey('Enter');

    expect(input.value).toBe('GPT Model 02');
    expect(target.textContent).toContain(storedNotice);
    const restoredOpenAiInput = target.querySelector(
      '#ai-credential-api-key',
    ) as HTMLInputElement | null;
    expect(restoredOpenAiInput?.getAttribute('placeholder')).toBe(
      'Stored securely — leave blank to keep',
    );
  });

  it('binds aria-describedby for credential help and custom model help outside labels', async () => {
    const { target, typeQuery, pressKey } = await mountAiSettingsPage();

    // Select OpenAI (requiredEnvVars: [])
    typeQuery('gpt-model-01');
    pressKey('ArrowDown');
    pressKey('Enter');

    const apiKeyInput = target.querySelector(
      '#ai-credential-api-key',
    ) as HTMLInputElement | null;
    const credentialHelp = target.querySelector('#ai-credential-help');
    expect(apiKeyInput?.getAttribute('aria-describedby')).toBe(
      'ai-credential-help',
    );
    expect(credentialHelp?.textContent).toContain(
      'Credentials are encrypted on this server.',
    );

    const customModelInput = target.querySelector(
      '#ai-custom-model-id',
    ) as HTMLInputElement | null;
    const customModelLabel = target.querySelector(
      'label[for="ai-custom-model-id"]',
    );
    const customModelHelp = target.querySelector('#ai-custom-model-help');
    expect(customModelInput?.getAttribute('aria-describedby')).toBe(
      'ai-custom-model-help',
    );
    expect(customModelHelp?.tagName.toLowerCase()).toBe('p');
    expect(customModelHelp?.textContent?.replace(/\s+/g, ' ').trim()).toContain(
      'Use this when your compatible endpoint serves a model that is not listed in the registry.',
    );
    expect(customModelLabel?.contains(customModelHelp!)).toBe(false);
    expect(customModelLabel?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Custom model ID (optional)',
    );

    // Switch to Anthropic (requiredEnvVars: ['ANTHROPIC_API_KEY'])
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('Enter');

    const envVarInput = target.querySelector(
      '#ai-credential-env-0',
    ) as HTMLInputElement | null;
    expect(envVarInput?.getAttribute('aria-describedby')).toBe(
      'ai-credential-help',
    );
    expect(target.querySelectorAll('#ai-credential-help')).toHaveLength(1);
  });

  it('isolates customBaseUrl across provider switches, restores savedCustomBaseUrl when returning, and sends confirmCustomBaseUrl when edited', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const { target, typeQuery, pressKey } = await mountAiSettingsPage(
      createProvidersFixture(),
      {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-openai-gw',
              provider_id: 'openai',
              model_id: 'gpt-model-01',
              custom_base_url: 'https://openai-gateway.example/v1',
              enabled: 1,
              has_api_key: true,
              model_available: true,
            },
          ],
        },
        onPostConfig(body) {
          postedBodies.push(body);
          return {
            aiEnabled: true,
            aiConfigured: true,
            configs: [
              {
                id: 'cfg-updated',
                provider_id: body.providerId,
                model_id: body.modelId,
                custom_base_url:
                  typeof body.customBaseUrl === 'string' && body.customBaseUrl
                    ? body.customBaseUrl
                    : null,
                enabled: 1,
                has_api_key: true,
                model_available: true,
              },
            ],
          };
        },
      },
    );

    const getCustomBaseInput = () =>
      Array.from(target.querySelectorAll('input[type="url"]'))[0] as
        HTMLInputElement | undefined;
    expect(getCustomBaseInput()?.value).toBe(
      'https://openai-gateway.example/v1',
    );

    // Switch to Anthropic: clears OpenAI's custom_base_url so it does not bleed across providers
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('Enter');
    expect(getCustomBaseInput()?.value).toBe('');

    // Switch back to OpenAI: restores OpenAI's saved custom_base_url
    typeQuery('gpt-model-02');
    pressKey('ArrowDown');
    pressKey('Enter');
    expect(getCustomBaseInput()?.value).toBe(
      'https://openai-gateway.example/v1',
    );

    // Switch to Anthropic again, enter credential + new custom URL, and save -> sends confirmCustomBaseUrl: true
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('Enter');

    const envInput = target.querySelector(
      '#ai-credential-env-0',
    ) as HTMLInputElement;
    envInput.value = 'sk-ant-123';
    envInput.dispatchEvent(new Event('input', { bubbles: true }));

    const urlInput = getCustomBaseInput()!;
    urlInput.value = 'https://anthropic-proxy.example/v1';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Save Configuration',
    ) as HTMLButtonElement | undefined;
    expect(saveButton).toBeDefined();
    saveButton!.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    expect(postedBodies).toEqual([
      {
        providerId: 'anthropic',
        modelId: 'claude-3-5-haiku',
        config: { ANTHROPIC_API_KEY: 'sk-ant-123' },
        customBaseUrl: 'https://anthropic-proxy.example/v1',
        confirmCustomBaseUrl: true,
      },
    ]);
  });

  it('shows optional credential placeholders for loopback endpoints across API-key and env-var providers without missing-key warnings', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const { target, typeQuery, pressKey } = await mountAiSettingsPage(
      createProvidersFixture(),
      {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-loopback-keyless',
              provider_id: 'openai',
              model_id: 'llama3.2:latest',
              custom_base_url: 'http://127.0.0.1:11434/v1',
              enabled: 1,
              has_api_key: false,
              model_available: true,
            },
          ],
        },
        onPostConfig(body) {
          postedBodies.push(body);
        },
      },
    );

    // Keyless loopback config shows optional placeholder and does NOT warn about missing stored credentials
    expect(target.textContent).not.toContain(
      'Stored credentials could not be read',
    );
    const openAiCredInput = target.querySelector(
      '#ai-credential-api-key',
    ) as HTMLInputElement | null;
    expect(openAiCredInput?.getAttribute('placeholder')).toBe(
      'Optional for loopback endpoints',
    );

    // Switching to Anthropic and typing a loopback URL updates env-var placeholder to Optional for loopback endpoints and saves without a key
    typeQuery('claude');
    pressKey('ArrowDown');
    pressKey('Enter');

    const anthropicCredInput = target.querySelector(
      '#ai-credential-env-0',
    ) as HTMLInputElement;
    expect(anthropicCredInput.getAttribute('placeholder')).toBe(
      'Enter value...',
    );

    const urlInput = target.querySelector(
      'input[type="url"]',
    ) as HTMLInputElement;
    urlInput.value = 'http://localhost:11434/v1';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    expect(anthropicCredInput.getAttribute('placeholder')).toBe(
      'Optional for loopback endpoints',
    );

    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Save Configuration',
    ) as HTMLButtonElement;
    saveButton.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    expect(postedBodies).toEqual([
      {
        providerId: 'anthropic',
        modelId: 'claude-3-5-haiku',
        config: {},
        customBaseUrl: 'http://localhost:11434/v1',
        confirmCustomBaseUrl: true,
      },
    ]);
  });

  it('supports custom model overrides without customBaseUrl and clears custom model input cleanly', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const { target, input } = await mountAiSettingsPage(
      createProvidersFixture(),
      {
        configResponse: {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-custom-no-url',
              provider_id: 'openai',
              model_id: 'ft:gpt-4o-mini:acme:1',
              custom_base_url: null,
              enabled: 1,
              has_api_key: true,
              model_available: true,
            },
          ],
        },
        onPostConfig(body) {
          postedBodies.push(body);
        },
      },
    );

    const customModelInput = target.querySelector(
      '#ai-custom-model-id',
    ) as HTMLInputElement;
    expect(input.value).toBe('ft:gpt-4o-mini:acme:1');
    expect(customModelInput.value).toBe('ft:gpt-4o-mini:acme:1');

    // Editing custom model ID to a different unlisted model while customBaseUrl remains empty submits the new custom model ID
    customModelInput.value = 'ft:gpt-4o-mini:acme:2';
    customModelInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Save Configuration',
    ) as HTMLButtonElement;
    saveButton.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    expect(postedBodies[0]).toEqual({
      providerId: 'openai',
      modelId: 'ft:gpt-4o-mini:acme:2',
      config: {},
      customBaseUrl: '',
    });
  });

  it('opens custom endpoint setup immediately during registry outage, renders neutral branding without cloud logos or docs links, probes Test Connection, and reports paused state on save', async () => {
    const savedBodies: Array<Record<string, unknown>> = [];
    const testedBodies: Array<Record<string, unknown>> = [];
    let testCallCount = 0;

    const { target } = await mountAiSettingsPage([], {
      providersResponse: () =>
        Response.json({
          providers: [
            {
              id: 'custom',
              name: 'Custom OpenAI-Compatible',
              baseUrl: '',
              requiredEnvVars: [],
              models: [],
            },
          ],
          degraded: true,
          error: 'Failed to fetch models.dev',
        }),
      configResponse: {
        aiEnabled: false,
        aiConfigured: false,
        configs: [],
      },
      onPostTest(body) {
        testedBodies.push(body);
        testCallCount += 1;
        if (testCallCount === 1) {
          return {
            ok: false,
            status: 401,
            durationMs: 18,
            model: null,
            error: 'AI provider returned HTTP 401: [REDACTED]',
          };
        }
        return {
          ok: true,
          status: 200,
          durationMs: 37,
          model: 'llama3.2:3b-instruct-q4_K_M',
          error: null,
        };
      },
      onPostConfig(body) {
        savedBodies.push(body);
        return {
          aiEnabled: false,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-custom-saved',
              provider_id: 'custom',
              model_id: body.modelId,
              custom_base_url: body.customBaseUrl,
              enabled: 1,
              has_api_key: false,
              model_available: true,
            },
          ],
        };
      },
    });

    // Registry error alert is displayed while custom endpoint action stays available
    expect(target.textContent).toContain(
      'Could not load the model registry. Try again.',
    );
    const customBtn = target.querySelector(
      '#ai-use-custom-endpoint',
    ) as HTMLButtonElement | null;
    expect(customBtn).not.toBeNull();
    customBtn!.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();

    // Neutral branding: no models.dev logo image and no cloud docs link
    expect(target.querySelector('img[src*="models.dev/logos"]')).toBeNull();
    expect(
      Array.from(target.querySelectorAll('a')).some((a) =>
        a.textContent?.includes('View Documentation'),
      ),
    ).toBe(false);

    const baseUrlInput = target.querySelector(
      '#ai-custom-base-url',
    ) as HTMLInputElement;
    const modelInput = target.querySelector(
      '#ai-custom-model-id',
    ) as HTMLInputElement;
    expect(baseUrlInput).not.toBeNull();
    expect(modelInput).not.toBeNull();

    baseUrlInput.value = 'http://localhost:11434/v1';
    baseUrlInput.dispatchEvent(new Event('input', { bubbles: true }));
    modelInput.value = 'llama3.2:latest';
    modelInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // First Test Connection call -> renders redacted HTTP 401 failure alert
    const testBtn = target.querySelector(
      '#ai-test-connection',
    ) as HTMLButtonElement;
    expect(testBtn).not.toBeNull();
    testBtn.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    const failBanner = target.querySelector('#ai-test-result');
    expect(failBanner?.getAttribute('role')).toBe('alert');
    expect(failBanner?.textContent).toContain('HTTP 401');
    expect(failBanner?.textContent).toContain('[REDACTED]');

    // Second Test Connection call -> renders latency and resolved model status
    testBtn.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    const okBanner = target.querySelector('#ai-test-result');
    expect(okBanner?.getAttribute('role')).toBe('status');
    expect(okBanner?.textContent).toContain('37 ms');
    expect(okBanner?.textContent).toContain('llama3.2:3b-instruct-q4_K_M');
    expect(testedBodies[1]).toEqual({
      providerId: 'custom',
      modelId: 'llama3.2:latest',
      config: {},
      customBaseUrl: 'http://localhost:11434/v1',
      confirmCustomBaseUrl: true,
    });

    // Saving while aiEnabled is false explicitly warns that background AI processing remains paused
    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Save Configuration',
    ) as HTMLButtonElement;
    saveButton.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    expect(savedBodies).toEqual([
      {
        providerId: 'custom',
        modelId: 'llama3.2:latest',
        config: {},
        customBaseUrl: 'http://localhost:11434/v1',
        confirmCustomBaseUrl: true,
      },
    ]);
    expect(target.textContent).toContain(
      'Configuration saved. Background AI processing remains paused until you enable it above.',
    );
    expect(target.querySelector('img[src*="models.dev/logos"]')).toBeNull();
  });

  it('reports active background AI processing when saving with aiEnabled true', async () => {
    const { target } = await mountAiSettingsPage(createProvidersFixture(), {
      configResponse: {
        aiEnabled: true,
        aiConfigured: false,
        configs: [],
      },
      onPostConfig(body) {
        return {
          aiEnabled: true,
          aiConfigured: true,
          configs: [
            {
              id: 'cfg-active',
              provider_id: body.providerId,
              model_id: body.modelId,
              custom_base_url: body.customBaseUrl,
              enabled: 1,
              has_api_key: false,
              model_available: true,
            },
          ],
        };
      },
    });

    const customBtn = target.querySelector(
      '#ai-use-custom-endpoint',
    ) as HTMLButtonElement;
    customBtn.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();

    const baseUrlInput = target.querySelector(
      '#ai-custom-base-url',
    ) as HTMLInputElement;
    const modelInput = target.querySelector(
      '#ai-custom-model-id',
    ) as HTMLInputElement;
    baseUrlInput.value = 'http://127.0.0.1:11434/v1';
    baseUrlInput.dispatchEvent(new Event('input', { bubbles: true }));
    modelInput.value = 'qwen2.5:7b';
    modelInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Save Configuration',
    ) as HTMLButtonElement;
    saveButton.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    expect(target.textContent).toContain(
      'Configuration saved. Background AI processing is active.',
    );
  });

  it('suppresses non-HTTP(S) provider docsUrl links while rendering safe HTTPS documentation links', async () => {
    const providers: AiProvider[] = [
      {
        id: 'unsafe-docs',
        name: 'Unsafe Docs Provider',
        baseUrl: 'https://api.unsafe.example/v1',
        docsUrl: 'javascript:alert(1)',
        requiredEnvVars: ['UNSAFE_API_KEY'],
        models: [createModel('unsafe-chat', 'Unsafe Chat')],
      },
      {
        id: 'safe-docs',
        name: 'Safe Docs Provider',
        baseUrl: 'https://api.safe.example/v1',
        docsUrl: 'https://docs.safe.example/reference',
        requiredEnvVars: ['SAFE_API_KEY'],
        models: [createModel('safe-chat', 'Safe Chat')],
      },
    ];

    const { target } = await mountAiSettingsPage(providers, {
      configResponse: {
        aiEnabled: true,
        aiConfigured: true,
        configs: [
          {
            id: 'cfg-unsafe-docs',
            provider_id: 'unsafe-docs',
            model_id: 'unsafe-chat',
            enabled: 1,
            has_api_key: true,
            model_available: true,
          },
        ],
      },
    });

    const unsafeAnchor = Array.from(target.querySelectorAll('a')).find((link) =>
      link.textContent?.includes('View Documentation'),
    );
    expect(unsafeAnchor).toBeUndefined();

    const safeMount = await mountAiSettingsPage(providers, {
      configResponse: {
        aiEnabled: true,
        aiConfigured: true,
        configs: [
          {
            id: 'cfg-safe-docs',
            provider_id: 'safe-docs',
            model_id: 'safe-chat',
            enabled: 1,
            has_api_key: true,
            model_available: true,
          },
        ],
      },
    });

    const safeAnchor = Array.from(safeMount.target.querySelectorAll('a')).find(
      (link) => link.textContent?.includes('View Documentation'),
    );
    expect(safeAnchor?.getAttribute('href')).toBe(
      'https://docs.safe.example/reference',
    );
  });

  it('shows visible inline status on background AI toggle success and reverts with a visible alert on failure without sr-only duplication', async () => {
    let failNextToggle = false;
    const { target } = await mountAiSettingsPage(createProvidersFixture(), {
      configResponse: {
        aiEnabled: true,
        aiConfigured: true,
        configs: [
          {
            id: 'cfg-1',
            provider_id: 'openai',
            model_id: 'gpt-model-01',
            enabled: 1,
            has_api_key: true,
            model_available: true,
          },
        ],
      },
      onPostConfig(body) {
        if (typeof body.enabled === 'boolean') {
          if (failNextToggle) {
            return Response.json({ error: 'Database locked' }, { status: 500 });
          }
          return Response.json({ success: true });
        }
      },
    });

    const processingSection = target.querySelector(
      'section[aria-labelledby="ai-processing-heading"]',
    ) as HTMLElement;
    const toggle = processingSection.querySelector(
      'input[aria-label="Enable background AI processing"]',
    ) as HTMLInputElement;
    const srOnly = processingSection.querySelector(
      'p.sr-only[role="status"]',
    ) as HTMLElement;
    expect(toggle.checked).toBe(true);

    expect(toggle.getAttribute('aria-describedby')).toBe(
      'ai-processing-description',
    );
    expect(
      processingSection
        .querySelector('#ai-processing-description')
        ?.textContent?.replace(/\s+/g, ' '),
    ).toContain(
      'Jev or SubQ can still receive articles and reading preferences',
    );
    expect(
      processingSection.querySelector(
        'a[href="/settings#ranking-provider-heading"]',
      ),
    ).not.toBeNull();

    // Pause background AI processing -> visible role="status" feedback inside processing card
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    const successFeedback = processingSection.querySelector(
      '#ai-toggle-feedback',
    ) as HTMLElement | null;
    expect(successFeedback).not.toBeNull();
    expect(successFeedback?.classList.contains('sr-only')).toBe(false);
    expect(successFeedback?.getAttribute('role')).toBe('status');
    expect(successFeedback?.getAttribute('aria-live')).toBe('polite');
    expect(successFeedback?.textContent?.trim()).toBe(
      'Background AI processing is paused.',
    );
    expect(toggle.checked).toBe(false);
    expect(srOnly.textContent?.trim()).toBe('');

    // Failing re-enable -> reverts checkbox and renders visible role="alert" feedback
    failNextToggle = true;
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    const errorFeedback = processingSection.querySelector(
      '#ai-toggle-feedback',
    ) as HTMLElement | null;
    expect(errorFeedback).not.toBeNull();
    expect(errorFeedback?.classList.contains('sr-only')).toBe(false);
    expect(errorFeedback?.getAttribute('role')).toBe('alert');
    expect(errorFeedback?.getAttribute('aria-live')).toBe('assertive');
    expect(errorFeedback?.textContent?.trim()).toBe(
      'Could not update AI processing.',
    );
    expect(toggle.checked).toBe(false);
    expect(srOnly.textContent?.trim()).toBe('');
  });

  it('displays visible inline retry counts on HTTP 200 and server error messages on HTTP 409 or network errors', async () => {
    let retryMode: 'queued' | 'none' | 'conflict' | 'network' = 'queued';
    const { target } = await mountAiSettingsPage(createProvidersFixture(), {
      configResponse: {
        aiEnabled: true,
        aiConfigured: true,
        analysisCounts: { pending: 0, ready: 14, failed: 3, skipped: 1 },
        aiJobCounts: { queued: 0, processing: 0, failed: 2 },
        configs: [
          {
            id: 'cfg-retry',
            provider_id: 'openai',
            model_id: 'gpt-model-01',
            enabled: 1,
            has_api_key: true,
            model_available: true,
          },
        ],
      },
      onPostConfig(body) {
        if (body.retryFailed === true) {
          if (retryMode === 'queued') {
            return Response.json({ success: true, queued: 3 });
          }
          if (retryMode === 'none') {
            return Response.json({ success: true, queued: 0 });
          }
          if (retryMode === 'conflict') {
            return Response.json(
              {
                error:
                  'Choose a supported model or add a custom base URL before retrying.',
              },
              { status: 409 },
            );
          }
          return Promise.reject(new Error('Network connection lost.'));
        }
      },
    });

    const processingSection = target.querySelector(
      'section[aria-labelledby="ai-processing-heading"]',
    ) as HTMLElement;
    const srOnly = processingSection.querySelector(
      'p.sr-only[role="status"]',
    ) as HTMLElement;
    const getRetryButton = () =>
      Array.from(processingSection.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('Retry failed or skipped analyses'),
      ) as HTMLButtonElement;

    // HTTP 200 with queued count
    getRetryButton().dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    let feedback = processingSection.querySelector(
      '#ai-retry-feedback',
    ) as HTMLElement | null;
    expect(feedback?.getAttribute('role')).toBe('status');
    expect(feedback?.getAttribute('aria-live')).toBe('polite');
    expect(feedback?.textContent?.trim()).toBe(
      'Queued 3 failed or skipped article analyses for retry.',
    );
    expect(srOnly.textContent?.trim()).toBe('');

    // HTTP 200 with 0 queued
    retryMode = 'none';
    getRetryButton().dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    feedback = processingSection.querySelector(
      '#ai-retry-feedback',
    ) as HTMLElement | null;
    expect(feedback?.getAttribute('role')).toBe('status');
    expect(feedback?.textContent?.trim()).toBe(
      'No failed or skipped analyses are available to retry.',
    );

    // HTTP 409 configuration blocker
    retryMode = 'conflict';
    getRetryButton().dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    feedback = processingSection.querySelector(
      '#ai-retry-feedback',
    ) as HTMLElement | null;
    expect(feedback?.getAttribute('role')).toBe('alert');
    expect(feedback?.getAttribute('aria-live')).toBe('assertive');
    expect(feedback?.textContent?.trim()).toBe(
      'Choose a supported model or add a custom base URL before retrying.',
    );
    expect(srOnly.textContent?.trim()).toBe('');

    // Network failure
    retryMode = 'network';
    getRetryButton().dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    feedback = processingSection.querySelector(
      '#ai-retry-feedback',
    ) as HTMLElement | null;
    expect(feedback?.getAttribute('role')).toBe('alert');
    expect(feedback?.textContent?.trim()).toBe('Network connection lost.');
    expect(srOnly.textContent?.trim()).toBe('');
  });

  it('shows a top recovery banner with a working Retry button when /api/ai/config fails while /api/ai/providers succeeds', async () => {
    let configCalls = 0;
    const { document, target, input } = await mountAiSettingsPage(
      createProvidersFixture(),
      {
        configResponseFn() {
          configCalls += 1;
          if (configCalls === 1) {
            return Response.json(
              { error: 'Temporary failure' },
              { status: 503 },
            );
          }
          return Response.json({
            aiEnabled: true,
            aiConfigured: true,
            configs: [
              {
                id: 'cfg-recovered',
                provider_id: 'anthropic',
                model_id: 'claude-3-5-sonnet',
                custom_base_url: null,
                enabled: 1,
                has_api_key: true,
                model_available: true,
              },
            ],
          });
        },
      },
    );

    const topAlert = target.querySelector(
      '[role="alert"]',
    ) as HTMLElement | null;
    expect(topAlert).not.toBeNull();
    expect(topAlert?.textContent).toContain('Could not load AI settings.');
    expect(topAlert?.textContent).not.toContain('Use custom endpoint');

    const retryButton = Array.from(topAlert!.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Retry',
    ) as HTMLButtonElement | undefined;
    expect(retryButton).toBeDefined();

    retryButton!.focus();
    retryButton!.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    expect(configCalls).toBe(2);
    expect(target.querySelector('[role="alert"]')).toBeNull();
    expect(input.value).toBe('Claude 3.5 Sonnet');
    expect(document.activeElement).toBe(input);
  });

  it('renders recent enrichment failure titles as links to /articles/{article_id} with Untitled article fallback', async () => {
    const { target } = await mountAiSettingsPage(createProvidersFixture(), {
      configResponse: {
        aiEnabled: true,
        aiConfigured: true,
        analysisCounts: { pending: 0, ready: 10, failed: 2, skipped: 1 },
        aiJobCounts: { queued: 0, processing: 0, failed: 2 },
        recentFailures: [
          {
            article_id: 'art-123',
            title: 'SQLite 3.49 release notes',
            feed_title: 'SQLite News',
            analysis_status: 'failed',
            analysis_error: 'Rate limit exceeded (HTTP 429).',
            processed_at: 1700000000000,
          },
          {
            article_id: 'art-456',
            title: '   ',
            feed_title: 'Systems Weekly',
            analysis_status: 'skipped',
            analysis_error: 'No readable body text.',
            processed_at: 1700000001000,
          },
          {
            article_id: '',
            title: 'Orphaned failure entry',
            feed_title: 'Unknown Feed',
            analysis_status: 'failed',
            analysis_error: 'Provider timeout.',
            processed_at: 1700000002000,
          },
        ],
        configs: [],
      },
    });

    const processingSection = target.querySelector(
      'section[aria-labelledby="ai-processing-heading"]',
    ) as HTMLElement;
    const links = Array.from(processingSection.querySelectorAll('ul a'));
    expect(links).toHaveLength(2);

    expect(links[0].getAttribute('href')).toBe('/articles/art-123');
    expect(links[0].textContent?.trim()).toBe('SQLite 3.49 release notes');
    expect(links[0].classList.contains('underline')).toBe(true);

    expect(links[1].getAttribute('href')).toBe('/articles/art-456');
    expect(links[1].textContent?.trim()).toBe('Untitled article');
    expect(links[1].classList.contains('underline')).toBe(true);

    const items = Array.from(processingSection.querySelectorAll('ul li'));
    expect(items).toHaveLength(3);
    expect(items[2].querySelector('a')).toBeNull();
    expect(items[2].textContent).toContain('Orphaned failure entry');
  });

  it('suppresses missing-credentials banners when hasUnreadableCredentials is true and requires inline confirmation before sending replaceUnreadableCredentials: true', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const { target } = await mountAiSettingsPage(createProvidersFixture(), {
      configResponse: {
        aiEnabled: true,
        aiConfigured: false,
        hasUnreadableCredentials: true,
        unreadableProviderIds: ['anthropic'],
        configs: [
          {
            id: 'cfg-anthropic',
            provider_id: 'anthropic',
            model_id: 'claude-3-5-sonnet',
            custom_base_url: null,
            enabled: 1,
            has_api_key: false,
            credentials_unreadable: true,
            model_available: true,
          },
        ],
        savedProviders: [
          {
            id: 'cfg-anthropic',
            provider_id: 'anthropic',
            model_id: 'claude-3-5-sonnet',
            custom_base_url: null,
            enabled: 1,
            has_api_key: false,
            credentials_unreadable: true,
          },
        ],
      },
      onPostConfig: (body) => {
        postedBodies.push(body);
        if (body.replaceUnreadableCredentials === true) {
          return {
            aiEnabled: true,
            aiConfigured: true,
            hasUnreadableCredentials: false,
            unreadableProviderIds: [],
            configs: [
              {
                id: 'cfg-anthropic-new',
                provider_id: 'anthropic',
                model_id: 'claude-3-5-sonnet',
                custom_base_url: null,
                enabled: 1,
                has_api_key: true,
                credentials_unreadable: false,
                model_available: true,
              },
            ],
            savedProviders: [
              {
                id: 'cfg-anthropic-new',
                provider_id: 'anthropic',
                model_id: 'claude-3-5-sonnet',
                custom_base_url: null,
                enabled: 1,
                has_api_key: true,
                credentials_unreadable: false,
              },
            ],
          };
        }
        return undefined;
      },
    });

    const alert = target.querySelector(
      '#ai-unreadable-credentials-alert',
    ) as HTMLElement | null;
    expect(alert).not.toBeNull();
    expect(alert!.getAttribute('role')).toBe('alert');
    expect(alert!.textContent).toContain('Saved AI credentials are unreadable');
    expect(alert!.textContent).toContain('anthropic');
    expect(alert!.textContent).toContain('Clear saved AI settings');
    expect(alert!.textContent).toContain('Replace & save new key');
    expect(target.textContent).not.toContain(
      'The saved provider configuration needs credentials.',
    );
    expect(target.textContent).not.toContain('No AI provider is configured.');

    // Enter a new key
    const keyInput = target.querySelector(
      '#ai-credential-env-0',
    ) as HTMLInputElement | null;
    expect(keyInput).not.toBeNull();
    keyInput!.value = 'sk-ant-new-key';
    keyInput!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    // Primary save button label reflects replace mode and opens inline confirmation without posting
    const saveButton = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Replace & Save Configuration',
    ) as HTMLButtonElement | undefined;
    expect(saveButton).toBeDefined();

    saveButton!.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    expect(postedBodies).toHaveLength(0);

    const confirmRegion = target.querySelector(
      '[role="region"][aria-label="Confirm replacing unreadable AI credentials"]',
    ) as HTMLElement | null;
    expect(confirmRegion).not.toBeNull();

    // Cancel closes the confirmation without posting
    const cancelBtn = Array.from(
      confirmRegion!.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.trim() === 'Cancel') as
      HTMLButtonElement | undefined;
    expect(cancelBtn).toBeDefined();
    cancelBtn!.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    expect(
      target.querySelector(
        '[role="region"][aria-label="Confirm replacing unreadable AI credentials"]',
      ),
    ).toBeNull();
    expect(postedBodies).toHaveLength(0);

    // Re-open and confirm replace & save
    saveButton!.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    const confirmBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Confirm replace & save',
    ) as HTMLButtonElement | undefined;
    expect(confirmBtn).toBeDefined();
    confirmBtn!.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    expect(postedBodies).toHaveLength(1);
    expect(postedBodies[0]).toMatchObject({
      providerId: 'anthropic',
      modelId: 'claude-3-5-sonnet',
      config: { ANTHROPIC_API_KEY: 'sk-ant-new-key' },
      replaceUnreadableCredentials: true,
    });
    expect(target.querySelector('#ai-unreadable-credentials-alert')).toBeNull();
    const restoredSaveButton = Array.from(
      target.querySelectorAll('button'),
    ).find((btn) => btn.textContent?.trim() === 'Save Configuration');
    expect(restoredSaveButton).toBeDefined();
  });

  it('shows the unreadable recovery alert for an inactive unreadable provider even when an active loopback provider is configured and supports both Clear and alert-triggered Replace', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const { target } = await mountAiSettingsPage(createProvidersFixture(), {
      configResponse: {
        aiEnabled: true,
        aiConfigured: true,
        hasUnreadableCredentials: true,
        unreadableProviderIds: ['anthropic'],
        configs: [
          {
            id: 'cfg-custom-loopback',
            provider_id: 'custom',
            model_id: 'llama3.2:latest',
            custom_base_url: 'http://127.0.0.1:11434/v1',
            enabled: 1,
            has_api_key: false,
            credentials_unreadable: false,
            model_available: true,
          },
        ],
        savedProviders: [
          {
            id: 'cfg-custom-loopback',
            provider_id: 'custom',
            model_id: 'llama3.2:latest',
            custom_base_url: 'http://127.0.0.1:11434/v1',
            enabled: 1,
            has_api_key: false,
            credentials_unreadable: false,
          },
          {
            id: 'cfg-anthropic-inactive',
            provider_id: 'anthropic',
            model_id: 'claude-3-5-sonnet',
            custom_base_url: null,
            enabled: 0,
            has_api_key: false,
            credentials_unreadable: true,
          },
        ],
      },
      onPostConfig: (body) => {
        postedBodies.push(body);
        if (body.clear === true) {
          return {
            aiEnabled: true,
            aiConfigured: false,
            hasUnreadableCredentials: false,
            unreadableProviderIds: [],
            configs: [],
            savedProviders: [],
          };
        }
        return undefined;
      },
    });

    const alert = target.querySelector(
      '#ai-unreadable-credentials-alert',
    ) as HTMLElement | null;
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain('anthropic');

    // Clicking Replace & save new key in the alert opens inline confirmation inside the alert
    const alertReplaceBtn = Array.from(alert!.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Replace & save new key',
    ) as HTMLButtonElement | undefined;
    expect(alertReplaceBtn).toBeDefined();
    alertReplaceBtn!.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    expect(
      alert!.querySelector(
        '[role="region"][aria-label="Confirm replacing unreadable AI credentials"]',
      ),
    ).not.toBeNull();

    // Clicking Clear saved AI settings switches to clear confirmation and posts { clear: true } on confirm
    const clearBtn = Array.from(alert!.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Clear saved AI settings',
    ) as HTMLButtonElement | undefined;
    expect(clearBtn).toBeDefined();
    clearBtn!.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    expect(
      alert!.querySelector(
        '[role="region"][aria-label="Confirm replacing unreadable AI credentials"]',
      ),
    ).toBeNull();

    const confirmClearBtn = Array.from(target.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Confirm clear',
    ) as HTMLButtonElement | undefined;
    expect(confirmClearBtn).toBeDefined();
    confirmClearBtn!.dispatchEvent(new Event('click', { bubbles: true }));
    flushSync();
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 25));
    flushSync();

    expect(postedBodies).toEqual([{ clear: true }]);
    expect(target.querySelector('#ai-unreadable-credentials-alert')).toBeNull();
  });
});
