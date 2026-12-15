import dns from 'node:dns/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiRefusalError,
  AiTruncationError,
  createAiClient,
  parseLlmJsonObject,
  resetAiCapabilityFallbackCache,
} from './client';
import { ARTICLE_ANALYSIS_SYSTEM_PROMPT } from './prompts';
import {
  DEFAULT_MAX_RETRY_DELAY_MS,
  extractInlineErrorDetail,
  parseRetryValue,
  ProviderHttpError,
  retryAtFromHeader,
} from './provider-error';

const validAnalysis = {
  summary: 'A concise article summary.',
  topics: ['testing'],
  entities: ['Example'],
  contentType: 'news',
  relevanceScore: 0.7,
  noveltyScore: 0.5,
  qualityScore: 0.8,
  likelyUserInterest: 'medium',
  signals: ['specific_details'],
  explanation: 'It contains concrete details.',
};

describe('AI provider network restrictions', () => {
  afterEach(() => {
    resetAiCapabilityFallbackCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('rejects private AI base URLs before making a request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const client = createAiClient({
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'secret',
      model: 'test-model',
    });

    await expect(
      client.completeChat('System.', 'article text'),
    ).rejects.toMatchObject({ code: 'private_network' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows keyed and keyless loopback endpoints only when allowLoopback is enabled and all DNS answers are loopback', async () => {
    const observedHeaders: Headers[] = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      observedHeaders.push(new Headers(init?.headers));
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'Local ok.' } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const keylessClient = createAiClient({
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: '   ',
      model: 'llama3.2',
      allowLoopback: true,
    });
    await expect(
      keylessClient.completeChat('System.', 'article text'),
    ).resolves.toBe('Local ok.');
    expect(observedHeaders[0]?.has('authorization')).toBe(false);

    vi.spyOn(dns, 'lookup').mockResolvedValueOnce([
      { address: '127.0.0.1', family: 4 },
    ] as never);
    const keylessHttpsClient = createAiClient({
      baseUrl: 'https://localhost:8443/v1',
      apiKey: '',
      model: 'qwen2.5:7b',
      allowLoopback: true,
    });
    await expect(
      keylessHttpsClient.completeChat('System.', 'article text'),
    ).resolves.toBe('Local ok.');
    expect(observedHeaders[1]?.has('authorization')).toBe(false);

    vi.spyOn(dns, 'lookup').mockResolvedValueOnce([
      { address: '::1', family: 6 },
    ] as never);
    const keyedHttpsClient = createAiClient({
      baseUrl: 'https://localhost:8443/v1',
      apiKey: 'local-token',
      model: 'llama3.2',
      allowLoopback: true,
    });
    await expect(
      keyedHttpsClient.completeChat('System.', 'article text'),
    ).resolves.toBe('Local ok.');
    expect(observedHeaders[2]?.get('authorization')).toBe('Bearer local-token');

    // Rejects non-loopback private LAN IPs even when allowLoopback is true
    const lanClient = createAiClient({
      baseUrl: 'http://192.168.1.50:11434/v1',
      apiKey: '',
      model: 'llama3.2',
      allowLoopback: true,
    });
    await expect(
      lanClient.completeChat('System.', 'article text'),
    ).rejects.toMatchObject({ code: 'private_network' });

    // Rejects mixed loopback + public DNS answers for localhost
    vi.spyOn(dns, 'lookup').mockResolvedValueOnce([
      { address: '127.0.0.1', family: 4 },
      { address: '93.184.216.34', family: 4 },
    ] as never);
    await expect(
      keyedHttpsClient.completeChat('System.', 'article text'),
    ).rejects.toMatchObject({ code: 'private_network' });
  });

  it('does not follow provider redirects with API credentials', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://other.example/chat/completions' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'test-model',
    });

    await expect(
      client.completeChat('System.', 'article text'),
    ).rejects.toMatchObject({ code: 'too_many_redirects' });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'manual' });
  });

  it('preserves the retry time for a rate limited response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('Slow down', {
          status: 429,
          headers: { 'retry-after': '90' },
        }),
      ),
    );
    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'test',
    });
    const before = Date.now();
    const error = await client
      .completeChat('System.', 'article text')
      .catch((error) => error);
    expect(error.retryAt).toBeGreaterThanOrEqual(before + 90_000);
    expect(error.retryAt).toBeLessThanOrEqual(Date.now() + 90_000);
  });

  it('normalizes decimal, padded, duplicate, HTTP-date, and large Retry-After headers with a 1-hour cap', async () => {
    const now = Date.parse('2026-11-22T19:27:49.000Z'); // 1795375669000

    expect(retryAtFromHeader('120.5', now)).toBe(now + 120_500);
    expect(retryAtFromHeader('  90  ', now)).toBe(now + 90_000);
    expect(retryAtFromHeader('0', now)).toBe(now);
    expect(retryAtFromHeader('0.0', now)).toBe(now);
    expect(retryAtFromHeader('60, 120.5', now)).toBe(now + 120_500);
    expect(retryAtFromHeader('120, 60', now)).toBe(now + 120_000);

    // IMF-fixdate HTTP-dates (including commas and duplicate headers)
    expect(retryAtFromHeader('Sun, 22 Nov 2026 19:28:49 GMT', now)).toBe(
      now + 60_000,
    );
    expect(
      retryAtFromHeader(
        'Sun, 22 Nov 2026 19:28:49 GMT, Sun, 22 Nov 2026 19:30:00 GMT',
        now,
      ),
    ).toBe(Date.parse('2026-11-22T19:30:00.000Z'));

    // Numeric Retry-After values are delays. Provider reset values can be epochs.
    expect(retryAtFromHeader('1795375729', now)).toBe(
      now + DEFAULT_MAX_RETRY_DELAY_MS,
    );
    expect(parseRetryValue('1795375729', now)).toBe(now + 60_000);
    expect(parseRetryValue(String(now + 60_000), now)).toBe(now + 60_000);

    // Clamp large delays and distant HTTP dates.
    expect(retryAtFromHeader('86400', now)).toBe(
      now + DEFAULT_MAX_RETRY_DELAY_MS,
    );
    expect(retryAtFromHeader('Mon, 23 Nov 2026 19:27:49 GMT', now)).toBe(
      now + DEFAULT_MAX_RETRY_DELAY_MS,
    );
    expect(retryAtFromHeader('2500000000', now)).toBe(
      now + DEFAULT_MAX_RETRY_DELAY_MS,
    );
    expect(retryAtFromHeader('3590751278000', now)).toBe(
      now + DEFAULT_MAX_RETRY_DELAY_MS,
    );

    // parseRetryValue shares the same 1-hour cap for numbers, durations, and headers
    expect(parseRetryValue(60, now)).toBe(now + 60_000);
    expect(parseRetryValue(86_400, now)).toBe(now + DEFAULT_MAX_RETRY_DELAY_MS);
    expect(parseRetryValue('90s', now)).toBe(now + 90_000);
    expect(parseRetryValue('24h', now)).toBe(now + DEFAULT_MAX_RETRY_DELAY_MS);
    expect(parseRetryValue(3_590_751_278_000, now)).toBe(
      now + DEFAULT_MAX_RETRY_DELAY_MS,
    );
    expect(parseRetryValue('0', now)).toBeUndefined();
    expect(parseRetryValue(0, now)).toBeUndefined();

    // Rejects negative, past, or malformed Retry-After headers
    expect(retryAtFromHeader(null, now)).toBeUndefined();
    expect(retryAtFromHeader('   ', now)).toBeUndefined();
    expect(retryAtFromHeader('-5', now)).toBeUndefined();
    expect(retryAtFromHeader('+10', now)).toBeUndefined();
    expect(retryAtFromHeader('120.5.1', now)).toBeUndefined();
    expect(retryAtFromHeader('invalid', now)).toBeUndefined();
    expect(retryAtFromHeader('HTTP 2099', now)).toBeUndefined();
    expect(
      retryAtFromHeader('Sun, 22 Nov 2026 19:26:49 GMT', now),
    ).toBeUndefined();
    expect(retryAtFromHeader('1795375600', now)).toBe(
      now + DEFAULT_MAX_RETRY_DELAY_MS,
    );
    expect(parseRetryValue('1795375600', now)).toBeUndefined();

    // End-to-end through createAiClient: decimal and oversized delay headers
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('Rate limited', {
          status: 429,
          headers: { 'retry-after': '120.5' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('Rate limited', {
          status: 429,
          headers: { 'retry-after': '2500000000' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'test',
    });

    const beforeDecimal = Date.now();
    const decimalErr = await client
      .completeChat('System.', 'article text')
      .catch((err) => err);
    expect(decimalErr.retryAt).toBeGreaterThanOrEqual(beforeDecimal + 120_500);
    expect(decimalErr.retryAt).toBeLessThanOrEqual(Date.now() + 120_500);

    const beforeLargeDelay = Date.now();
    const largeDelayErr = await client
      .completeChat('System.', 'article text')
      .catch((err) => err);
    expect(largeDelayErr.retryAt).toBeGreaterThanOrEqual(
      beforeLargeDelay + DEFAULT_MAX_RETRY_DELAY_MS,
    );
    expect(largeDelayErr.retryAt).toBeLessThanOrEqual(
      Date.now() + DEFAULT_MAX_RETRY_DELAY_MS,
    );
  });

  it('repairs trailing commas without changing quoted content', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          choices: [
            {
              message: {
                content:
                  '{"summary":"Text with ,}", "topics":["test",], "entities":[], "contentType":"news", "relevanceScore":0.7, "noveltyScore":0.5, "qualityScore":0.8, "likelyUserInterest":"medium", "signals":["specific_details"], "explanation":"Concrete details",}',
              },
            },
          ],
        }),
      ),
    );
    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'test',
    });
    const response = await client.analyzeArticle({ title: 'Test' });
    expect(response).toMatchObject({
      summary: 'Text with ,}',
      topics: ['test'],
    });
  });

  it('rejects article analysis scores outside the supported range', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({ ...validAnalysis, qualityScore: 8 }),
              },
            },
          ],
        }),
      ),
    );
    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'test',
    });

    await expect(client.analyzeArticle({ title: 'Test' })).rejects.toThrow(
      'AI provider returned invalid article analysis',
    );
  });

  it('rejects unexpected article analysis labels', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  ...validAnalysis,
                  signals: ['buy_now'],
                }),
              },
            },
          ],
        }),
      ),
    );
    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'test',
    });

    await expect(client.analyzeArticle({ title: 'Test' })).rejects.toThrow(
      'AI provider returned invalid article analysis',
    );
  });

  it('requires grounded plain-text summaries and rejects empty, whitespace, or HTML-only summaries', async () => {
    expect(ARTICLE_ANALYSIS_SYSTEM_PROMPT).toMatch(
      /non-empty plain-text summary/i,
    );
    expect(ARTICLE_ANALYSIS_SYSTEM_PROMPT).toMatch(/never invent facts/i);

    for (const badSummary of [
      '',
      '   \n\t  ',
      '<p>   </p>',
      '<div>&nbsp;</div>',
    ]) {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    ...validAnalysis,
                    summary: badSummary,
                  }),
                },
              },
            ],
          }),
        ),
      );
      const client = createAiClient({
        baseUrl: 'https://1.1.1.1/v1',
        apiKey: 'secret',
        model: 'test',
      });

      await expect(client.analyzeArticle({ title: 'Test' })).rejects.toThrow(
        'AI provider returned invalid article analysis',
      );
    }
  });

  it('omits temperature for models that do not support it', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        Response.json({ choices: [{ message: { content: 'Summary.' } }] }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'test',
      supportsTemperature: false,
    });

    await client.completeChat('System.', 'article text');
    const request = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(request).not.toHaveProperty('temperature');
  });

  it('redacts secrets in HTTP errors, parses fenced JSON with newlines, and avoids retrying truncations', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response('Invalid token secret-api-key-123 and sk-abcdefgh123', {
            status: 401,
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            model: 'resolved-test-model',
            usage: { prompt_tokens: 10, completion_tokens: 5 },
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content:
                    'Here is the {note} output:\n```json\n{"summary":"Line 1\nLine 2","topics":["ai"],"entities":[],"contentType":"news","relevanceScore":0.8,"noveltyScore":0.7,"qualityScore":0.9,"signals":["cited_sources"]}\n```',
                },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'length',
                message: { content: '{"summary":"partial' },
              },
            ],
          }),
        ),
    );
    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret-api-key-123',
      model: 'test',
    });

    const authErr = await client
      .completeChat('System.', 'hello')
      .catch((e) => e);
    expect(authErr.message).not.toContain('secret-api-key-123');
    expect(authErr.message).not.toContain('sk-abcdefgh123');
    expect(authErr.message).toContain('[REDACTED]');

    const analyzed = await client.analyzeArticleWithMeta({ title: 'Test' });
    expect(analyzed.model).toBe('resolved-test-model');
    expect(analyzed.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5 });
    expect(analyzed.analysis.summary).toBe('Line 1 Line 2');

    const truncatedErr = await client
      .analyzeArticle({ title: 'Truncated' })
      .catch((e) => e);
    expect(truncatedErr.permanent).toBe(true);
  });

  it('parses fenced and unfenced JSON containing <think> braces, draft fences, prose braces, and inner triple backticks', () => {
    const fencedWithInnerCode = [
      '<think>',
      'Drafting {invalid} and an earlier draft fence:',
      '```json',
      '{"summary":"Draft that must be ignored","topics":["wrong"]}',
      '```',
      'Unclosed brace in thought: {',
      '</think>',
      'Preface {note} and smiley :{ before fence:',
      '```json',
      '{',
      '  "summary": "Example snippet:\\n```ts\\nexport function run() { return { ok: true, label: \\"hi\\" }; }\\n```\\nEnd.",',
      '  "topics": ["typescript",],',
      '  "path": "C:\\\\work\\\\repo"',
      '}',
      '```',
      'Trailing {ignored} } text.',
    ].join('\n');

    expect(parseLlmJsonObject(fencedWithInnerCode)).toEqual({
      summary:
        'Example snippet:\n```ts\nexport function run() { return { ok: true, label: "hi" }; }\n```\nEnd.',
      topics: ['typescript'],
      path: 'C:\\work\\repo',
    });

    const unfencedWithInnerFence = [
      '<think>{"draft":1} and ```json\n{"draft":2}\n```</think>',
      'Intro {prose} note:',
      '{"headline":"Calm Digest","summary":"Inline fence:\\n```json\\n{\\"nested\\": 1}\\n```","takeaways":["Keep `{a: 1}` intact"]}',
      'Outro {more prose}',
    ].join('\n');

    expect(parseLlmJsonObject(unfencedWithInnerFence)).toEqual({
      headline: 'Calm Digest',
      summary: 'Inline fence:\n```json\n{"nested": 1}\n```',
      takeaways: ['Keep `{a: 1}` intact'],
    });

    expect(
      parseLlmJsonObject(
        '{"summary":"The literal <think>article text</think> stays unchanged."}',
      ),
    ).toEqual({
      summary: 'The literal <think>article text</think> stays unchanged.',
    });
  });

  it('bounds candidate scans when malformed output has too many object starts', () => {
    const malformed = `${'{'.repeat(33)}{"summary":"candidate after the scan limit"}`;

    expect(() => parseLlmJsonObject(malformed)).toThrow(
      'AI provider returned invalid JSON',
    );
  });

  it('filters typed thinking/reasoning parts and strips <think> blocks in analyzeArticleWithMeta and completeChat', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            model: 'magistral-medium',
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: [
                    {
                      type: 'thinking',
                      thinking: [
                        {
                          type: 'text',
                          text: 'Internal draft {"summary":"wrong"}',
                        },
                      ],
                    },
                    {
                      type: 'reasoning',
                      text: 'More hidden chain-of-thought',
                    },
                    {
                      type: 'text',
                      text: '<think>Final check {draft}</think>\n```json\n{"summary":"Snippet:\\n```js\\nconst x = { a: 1 };\\n```","topics":["code"],"entities":[],"contentType":"news","relevanceScore":0.85,"noveltyScore":0.6,"qualityScore":0.9,"likelyUserInterest":"high","signals":["specific_details"],"explanation":"Clear technical takeaways."}\n```',
                    },
                  ],
                },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: [
                    { type: 'thinking', text: 'Let me think step by step.' },
                    { type: 'reasoning', content: 'Drafting two sentences.' },
                    {
                      type: 'text',
                      text: '<think>Scratchpad notes.</think>\n\nClean two-sentence summary without reasoning traces.',
                    },
                  ],
                },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content:
                    '{"summary":"Literal <think>article text</think> stays unchanged."}',
                },
              },
            ],
          }),
        ),
    );

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'qwen/qwen3-32b',
    });

    const analyzed = await client.analyzeArticleWithMeta({ title: 'Code' });
    expect(analyzed.model).toBe('magistral-medium');
    expect(analyzed.analysis.summary).toContain('const x = { a: 1 };');
    expect(analyzed.analysis.summary).not.toContain('Internal draft');

    const summary = await client.completeChat('System.', 'Long article text');
    expect(summary).toBe(
      'Clean two-sentence summary without reasoning traces.',
    );
    expect(summary).not.toContain('<think>');
    expect(summary).not.toContain('step by step');

    expect(
      await client.completeChat('System.', 'Literal think tag content'),
    ).toBe(
      '{"summary":"Literal <think>article text</think> stays unchanged."}',
    );
  });

  it('throws permanent AiTruncationError when unclosed <think> or stripped reasoning consumes finish_reason length', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'length',
                message: {
                  content:
                    '<think>Reasoning through {"summary":"draft"} before running out of tokens',
                },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'length',
                message: {
                  content:
                    '<think>Completed thought but zero budget left</think>   ',
                },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'length',
                message: {
                  content: [
                    {
                      type: 'thinking',
                      thinking: [{ type: 'text', text: 'Used all tokens' }],
                    },
                  ],
                },
              },
            ],
          }),
        ),
    );

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'qwen/qwen3-32b',
    });

    for (let i = 0; i < 3; i += 1) {
      const err = await client
        .analyzeArticleWithMeta({ title: `Truncated ${i}` })
        .catch((e) => e);
      expect(err).toBeInstanceOf(AiTruncationError);
      expect(err.permanent).toBe(true);
    }
  });

  it('strips orphan </think> prefixes with draft JSON while preserving literal </think> inside JSON strings', async () => {
    const withOrphanDraft = [
      'Pre-filled reasoning drafting {"summary":"draft"} and unclosed {',
      '</think >',
      '{"summary":"Final summary with literal </think> tag","topics":["ai"],"entities":[],"contentType":"news","relevanceScore":0.8,"noveltyScore":0.7,"qualityScore":0.9,"likelyUserInterest":"high","signals":["specific_details"],"explanation":"Clear analysis."}',
    ].join('\n');

    expect(parseLlmJsonObject(withOrphanDraft)).toEqual({
      summary: 'Final summary with literal </think> tag',
      topics: ['ai'],
      entities: [],
      contentType: 'news',
      relevanceScore: 0.8,
      noveltyScore: 0.7,
      qualityScore: 0.9,
      likelyUserInterest: 'high',
      signals: ['specific_details'],
      explanation: 'Clear analysis.',
    });

    expect(
      parseLlmJsonObject(
        '{"summary":"The literal </think> closing tag stays unchanged."}',
      ),
    ).toEqual({
      summary: 'The literal </think> closing tag stays unchanged.',
    });

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content:
                    'Pre-filled scratchpad {draft}\n</think>\n\nClean summary after orphan tag.',
                },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content:
                    '{"summary":"Literal </think> stays intact inside JSON."}',
                },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'length',
                message: {
                  content:
                    'Pre-filled reasoning used the entire budget</think>  ',
                },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'length',
                message: {
                  content:
                    'Pre-filled reasoning {draft}</think>\n<think>Second thought cut off before finishing',
                },
              },
            ],
          }),
        ),
    );

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'qwen/qwen3-32b',
    });

    expect(await client.completeChat('System.', 'Article text')).toBe(
      'Clean summary after orphan tag.',
    );

    expect(
      await client.completeChat('System.', 'Literal orphan closing tag'),
    ).toBe('{"summary":"Literal </think> stays intact inside JSON."}');

    for (let i = 0; i < 2; i += 1) {
      const err = await client
        .completeChatWithMeta('System.', `Truncated orphan ${i}`)
        .catch((e) => e);
      expect(err).toBeInstanceOf(AiTruncationError);
      expect(err.permanent).toBe(true);
      expect(err.message).toContain('reasoning consumed the output limit');
    }
  });

  it('throws permanent AiTruncationError when truncated nested JSON fails normalizeAnalysis at finish_reason length', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'length',
                message: {
                  content:
                    '{"summary":"Started summary","nested":{"ok":true},"topics":["tech',
                },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: '{"nested":{"ok":true}}',
                },
              },
            ],
          }),
        ),
    );

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'qwen/qwen3-32b',
    });

    const truncatedErr = await client
      .analyzeArticleWithMeta({ title: 'Truncated nested JSON' })
      .catch((e) => e);
    expect(truncatedErr).toBeInstanceOf(AiTruncationError);
    expect(truncatedErr.permanent).toBe(true);
    expect(truncatedErr.message).toBe(
      'AI provider returned truncated JSON at output token limit',
    );

    const invalidErr = await client
      .analyzeArticleWithMeta({ title: 'Invalid non-truncated JSON' })
      .catch((e) => e);
    expect(invalidErr).toBeInstanceOf(Error);
    expect(invalidErr).not.toBeInstanceOf(AiTruncationError);
    expect(invalidErr.permanent).toBeUndefined();
    expect(invalidErr.message).toBe(
      'AI provider returned invalid article analysis',
    );
  });

  it('throws redacted ProviderHttpError on HTTP 200 data.error and choices[0].error even with partial content', async () => {
    const resetLargeDelayMs = Date.now() + 120_000;
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            error: {
              code: 402,
              message:
                'Insufficient credits for my-custom-secret, Bearer tok_live_987654, sk-or-v1-abcdef123456, and https://gw.example/v1?api_key=querysecret1',
            },
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'error',
                error: {
                  code: 429,
                  message: 'Upstream rate limit for my-custom-secret',
                  metadata: {
                    headers: {
                      'X-RateLimit-Reset': String(resetLargeDelayMs),
                    },
                  },
                },
                message: {
                  content: JSON.stringify(validAnalysis),
                },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            error: null,
            choices: [{ message: { content: 'Normal summary.' } }],
          }),
        ),
    );

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'my-custom-secret',
      model: 'openrouter/auto',
    });

    const billingErr = await client
      .analyzeArticle({ title: 'Billing' })
      .catch((e) => e);
    expect(billingErr).toBeInstanceOf(ProviderHttpError);
    expect(billingErr.status).toBe(402);
    expect(billingErr.permanent).toBe(true);
    expect(billingErr.message).not.toContain('my-custom-secret');
    expect(billingErr.message).not.toContain('tok_live_987654');
    expect(billingErr.message).not.toContain('sk-or-v1-abcdef123456');
    expect(billingErr.message).not.toContain('querysecret1');
    expect(billingErr.message).toContain('[REDACTED]');

    const rateErr = await client
      .analyzeArticle({ title: 'Partial error' })
      .catch((e) => e);
    expect(rateErr).toBeInstanceOf(ProviderHttpError);
    expect(rateErr.status).toBe(429);
    expect(rateErr.permanent).toBe(false);
    expect(rateErr.retryAt).toBe(resetLargeDelayMs);
    expect(rateErr.message).not.toContain('my-custom-secret');

    await expect(client.completeChat('System.', 'ok')).resolves.toBe(
      'Normal summary.',
    );
  });

  it('throws permanent AiRefusalError with redacted text on message.refusal and content_filter', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: null,
                  refusal:
                    'Cannot process request authenticated with my-custom-secret or sk-proj-1234567890',
                },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'content_filter',
                message: {
                  content: '{"summary":"partial filtered text"}',
                },
              },
            ],
          }),
        ),
    );

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'my-custom-secret',
      model: 'gpt-4o-mini',
    });

    const refusalErr = await client
      .analyzeArticle({ title: 'Refused' })
      .catch((e) => e);
    expect(refusalErr).toBeInstanceOf(AiRefusalError);
    expect(refusalErr).not.toBeInstanceOf(ProviderHttpError);
    expect(refusalErr.permanent).toBe(true);
    expect(refusalErr.message).not.toContain('my-custom-secret');
    expect(refusalErr.message).not.toContain('sk-proj-1234567890');
    expect(refusalErr.message).toContain('[REDACTED]');

    const filterErr = await client
      .completeChat('System.', 'Filtered content')
      .catch((e) => e);
    expect(filterErr).toBeInstanceOf(AiRefusalError);
    expect(filterErr).not.toBeInstanceOf(ProviderHttpError);
    expect(filterErr.permanent).toBe(true);
  });

  it('redacts secrets crossing the 300-character truncation boundary in invalid JSON and refusal errors', async () => {
    const apiKey = 'boundary-secret-token-9876543210';
    const leakedPrefix = apiKey.slice(0, 8);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(`   \n${'x'.repeat(285)}${apiKey} trailing`, {
            status: 200,
            headers: { 'Content-Type': 'text/plain' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(`${'y'.repeat(295)}${apiKey}`, {
            status: 200,
            headers: { 'Content-Type': 'text/plain' },
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: null,
                  refusal: `  \n${'r'.repeat(285)}${apiKey} refused`,
                },
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: null,
                  refusal: `${'q'.repeat(295)}${apiKey}`,
                },
              },
            ],
          }),
        ),
    );

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey,
      model: 'gpt-4o-mini',
    });

    const invalidJsonErr = await client
      .completeChat('System.', 'Hello')
      .catch((e: unknown) => e);
    expect(invalidJsonErr).toBeInstanceOf(Error);
    const invalidJsonMessage = (invalidJsonErr as Error).message;
    const invalidJsonPrefix = 'AI provider returned invalid JSON response: ';
    expect(invalidJsonMessage.startsWith(invalidJsonPrefix)).toBe(true);
    expect(invalidJsonMessage).toContain('[REDACTED]');
    expect(invalidJsonMessage).not.toContain(apiKey);
    expect(invalidJsonMessage).not.toContain(leakedPrefix);
    expect(
      invalidJsonMessage.slice(invalidJsonPrefix.length).length,
    ).toBeLessThanOrEqual(300);

    const tightInvalidJsonErr = await client
      .completeChat('System.', 'Hello')
      .catch((e: unknown) => e);
    expect(tightInvalidJsonErr).toBeInstanceOf(Error);
    const tightInvalidJsonMessage = (tightInvalidJsonErr as Error).message;
    expect(tightInvalidJsonMessage).not.toContain(apiKey);
    expect(tightInvalidJsonMessage).not.toContain(apiKey.slice(0, 5));
    expect(
      tightInvalidJsonMessage.slice(invalidJsonPrefix.length).length,
    ).toBeLessThanOrEqual(300);

    const refusalErr = await client
      .completeChat('System.', 'Hello')
      .catch((e: unknown) => e);
    expect(refusalErr).toBeInstanceOf(AiRefusalError);
    const refusalMessage = (refusalErr as Error).message;
    const refusalPrefix = 'AI provider refused request: ';
    expect(refusalMessage.startsWith(refusalPrefix)).toBe(true);
    expect(refusalMessage).toContain('[REDACTED]');
    expect(refusalMessage).not.toContain(apiKey);
    expect(refusalMessage).not.toContain(leakedPrefix);
    expect(
      refusalMessage.slice(refusalPrefix.length).length,
    ).toBeLessThanOrEqual(300);

    const tightRefusalErr = await client
      .completeChat('System.', 'Hello')
      .catch((e: unknown) => e);
    expect(tightRefusalErr).toBeInstanceOf(AiRefusalError);
    const tightRefusalMessage = (tightRefusalErr as Error).message;
    expect(tightRefusalMessage).not.toContain(apiKey);
    expect(tightRefusalMessage).not.toContain(apiKey.slice(0, 5));
    expect(
      tightRefusalMessage.slice(refusalPrefix.length).length,
    ).toBeLessThanOrEqual(300);
  });

  it('caps HTTP 200 inline error X-RateLimit-Reset and retryAfter durations at DEFAULT_MAX_RETRY_DELAY_MS', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            error: {
              code: 429,
              message: 'Rate limited until 2083',
              metadata: {
                headers: {
                  'X-RateLimit-Reset': '3590751278000',
                },
              },
            },
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                finish_reason: 'error',
                error: {
                  code: 503,
                  message: 'Upstream overloaded',
                  retryAfter: '24h',
                },
              },
            ],
          }),
        ),
    );

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'openrouter/auto',
    });

    const beforeReset = Date.now();
    const resetErr = await client
      .analyzeArticle({ title: 'Oversized reset' })
      .catch((e) => e);
    expect(resetErr).toBeInstanceOf(ProviderHttpError);
    expect(resetErr.status).toBe(429);
    expect(resetErr.retryAt).toBeGreaterThanOrEqual(
      beforeReset + DEFAULT_MAX_RETRY_DELAY_MS,
    );
    expect(resetErr.retryAt).toBeLessThanOrEqual(
      Date.now() + DEFAULT_MAX_RETRY_DELAY_MS,
    );

    const beforeDuration = Date.now();
    const durationErr = await client
      .completeChat('System.', 'Oversized duration')
      .catch((e) => e);
    expect(durationErr).toBeInstanceOf(ProviderHttpError);
    expect(durationErr.status).toBe(503);
    expect(durationErr.retryAt).toBeGreaterThanOrEqual(
      beforeDuration + DEFAULT_MAX_RETRY_DELAY_MS,
    );
    expect(durationErr.retryAt).toBeLessThanOrEqual(
      Date.now() + DEFAULT_MAX_RETRY_DELAY_MS,
    );
  });

  it('treats a large numeric Retry-After header as delay-seconds and caps it at 1 hour', async () => {
    const fixedNow = 1_795_375_669_000;
    const sameNumericInput = '1795375759'; // +90s if interpreted as epoch, ~56.9y if delay-seconds
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response('Too many requests', {
            status: 429,
            headers: { 'retry-after': sameNumericInput },
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            error: {
              code: 429,
              message: 'Inline Retry-After delay',
              metadata: {
                headers: {
                  'Retry-After': sameNumericInput,
                },
              },
            },
          }),
        ),
    );

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'openrouter/auto',
    });

    const httpErr = await client
      .completeChat('System.', 'HTTP Retry-After')
      .catch((e) => e);
    expect(httpErr).toBeInstanceOf(ProviderHttpError);
    expect(httpErr.retryAt).toBe(fixedNow + DEFAULT_MAX_RETRY_DELAY_MS);

    const inlineErr = await client
      .analyzeArticle({ title: 'Inline Retry-After' })
      .catch((e) => e);
    expect(inlineErr).toBeInstanceOf(ProviderHttpError);
    expect(inlineErr.retryAt).toBe(fixedNow + DEFAULT_MAX_RETRY_DELAY_MS);
  });

  it('treats the same numeric input in X-RateLimit-Reset as a Unix epoch timestamp', async () => {
    const fixedNow = 1_795_375_669_000;
    const sameNumericInput = '1795375759'; // fixedNow + 90_000 ms
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response('Too many requests', {
            status: 429,
            headers: { 'x-ratelimit-reset': sameNumericInput },
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            error: {
              code: 429,
              message: 'Inline X-RateLimit-Reset epoch',
              metadata: {
                headers: {
                  'X-RateLimit-Reset': sameNumericInput,
                },
              },
            },
          }),
        ),
    );

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'openrouter/auto',
    });

    const httpErr = await client
      .completeChat('System.', 'http x-ratelimit-reset')
      .catch((caught) => caught);
    expect(httpErr).toBeInstanceOf(ProviderHttpError);
    expect(httpErr.retryAt).toBe(fixedNow + 90_000);

    const inlineErr = await client
      .completeChat('System.', 'inline x-ratelimit-reset')
      .catch((caught) => caught);
    expect(inlineErr).toBeInstanceOf(ProviderHttpError);
    expect(inlineErr.retryAt).toBe(fixedNow + 90_000);
  });

  it('treats the same numeric input in RateLimit-Reset as a Unix epoch timestamp', async () => {
    const fixedNow = 1_795_375_669_000;
    const sameNumericInput = '1795375759'; // fixedNow + 90_000 ms
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response('Too many requests', {
            status: 429,
            headers: { 'ratelimit-reset': sameNumericInput },
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            error: {
              code: 429,
              message: 'Inline RateLimit-Reset epoch',
              metadata: {
                headers: {
                  'RateLimit-Reset': sameNumericInput,
                },
              },
            },
          }),
        ),
    );

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'openrouter/auto',
    });

    const httpErr = await client
      .completeChat('System.', 'http ratelimit-reset')
      .catch((caught) => caught);
    expect(httpErr).toBeInstanceOf(ProviderHttpError);
    expect(httpErr.retryAt).toBe(fixedNow + 90_000);

    const inlineErr = await client
      .completeChat('System.', 'inline ratelimit-reset')
      .catch((caught) => caught);
    expect(inlineErr).toBeInstanceOf(ProviderHttpError);
    expect(inlineErr.retryAt).toBe(fixedNow + 90_000);
  });

  it('treats the same numeric input in typed provider fields as a Unix epoch timestamp', async () => {
    const fixedNow = 1_795_375_669_000;
    const sameNumericInput = '1795375759'; // fixedNow + 90_000 ms
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            error: {
              code: 429,
              message: 'Typed provider reset_at epoch',
              reset_at: Number(sameNumericInput),
            },
          }),
        )
        .mockResolvedValueOnce(
          Response.json({
            error: {
              code: 429,
              message: 'Typed provider metadata.retryAfter epoch',
              metadata: {
                retryAfter: sameNumericInput,
              },
            },
          }),
        ),
    );

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'openrouter/auto',
    });

    const resetAtErr = await client
      .completeChat('System.', 'typed reset_at')
      .catch((caught) => caught);
    expect(resetAtErr).toBeInstanceOf(ProviderHttpError);
    expect(resetAtErr.retryAt).toBe(fixedNow + 90_000);

    const retryAfterFieldErr = await client
      .completeChat('System.', 'typed metadata.retryAfter')
      .catch((caught) => caught);
    expect(retryAfterFieldErr).toBeInstanceOf(ProviderHttpError);
    expect(retryAfterFieldErr.retryAt).toBe(fixedNow + 90_000);
  });

  it('parses compound Go-style durations, clamps to maxDelayMs, and rejects zero or malformed inputs', () => {
    const now = Date.parse('2026-11-22T19:27:49.000Z');
    const twoHoursMs = 2 * 60 * 60 * 1000;

    expect(parseRetryValue('1m30s', now)).toBe(now + 90_000);
    expect(parseRetryValue('6m0s', now)).toBe(now + 360_000);
    expect(parseRetryValue('1m 30s', now)).toBe(now + 90_000);
    expect(parseRetryValue('500ms', now)).toBe(now + 500);
    expect(parseRetryValue('1m500ms', now)).toBe(now + 60_500);
    expect(parseRetryValue('1h2m3s', now, twoHoursMs)).toBe(now + 3_723_000);
    expect(parseRetryValue('1h2m3s', now)).toBe(
      now + DEFAULT_MAX_RETRY_DELAY_MS,
    );
    expect(parseRetryValue('2m30s', now, 60_000)).toBe(now + 60_000);
    expect(parseRetryValue('1m30s, 2m15s', now)).toBe(now + 135_000);

    // Reject zero-sum, signed, and mixed invalid duration strings
    expect(parseRetryValue('0m0s', now)).toBeUndefined();
    expect(parseRetryValue('0s', now)).toBeUndefined();
    expect(parseRetryValue('0ms', now)).toBeUndefined();
    expect(parseRetryValue('1m30x', now)).toBeUndefined();
    expect(parseRetryValue('-1m30s', now)).toBeUndefined();
    expect(parseRetryValue('+1m30s', now)).toBeUndefined();
    expect(parseRetryValue('1m 30', now)).toBeUndefined();
  });

  it('uses the maximum of request/token reset headers while keeping Retry-After precedence', async () => {
    const fixedNow = 1_795_375_669_000;
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        // Both HTTP request and token reset headers: pick maximum (6m0s > 1m30s)
        .mockResolvedValueOnce(
          new Response('Rate limit exceeded', {
            status: 429,
            headers: {
              'x-ratelimit-reset-requests': '1m30s',
              'x-ratelimit-reset-tokens': '6m0s',
            },
          }),
        )
        // Reversed ordering + clamping: pick maximum (2h clamped to 1h > 500ms)
        .mockResolvedValueOnce(
          new Response('Rate limit exceeded', {
            status: 429,
            headers: {
              'x-ratelimit-reset-requests': '2h',
              'x-ratelimit-reset-tokens': '500ms',
            },
          }),
        )
        // Inline metadata.headers with both request and token reset headers: pick maximum
        .mockResolvedValueOnce(
          Response.json({
            error: {
              code: 429,
              message: 'Inline quota bucket resets',
              metadata: {
                headers: {
                  'X-RateLimit-Reset-Requests': '6m0s',
                  'X-RateLimit-Reset-Tokens': '1m30s',
                },
              },
            },
          }),
        )
        // HTTP Retry-After takes precedence over reset headers
        .mockResolvedValueOnce(
          new Response('Rate limit exceeded', {
            status: 429,
            headers: {
              'retry-after': '45',
              'x-ratelimit-reset-requests': '6m0s',
              'x-ratelimit-reset-tokens': '10m0s',
            },
          }),
        )
        // Inline metadata.headers Retry-After takes precedence over reset headers
        .mockResolvedValueOnce(
          Response.json({
            error: {
              code: 429,
              message: 'Inline Retry-After precedence',
              metadata: {
                headers: {
                  'Retry-After': '30',
                  'X-RateLimit-Reset-Requests': '6m0s',
                  'X-RateLimit-Reset-Tokens': '10m0s',
                },
              },
            },
          }),
        ),
    );

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'gpt-4o-mini',
    });

    const httpMaxErr = await client
      .completeChat('System.', 'both reset headers')
      .catch((caught) => caught);
    expect(httpMaxErr).toBeInstanceOf(ProviderHttpError);
    expect(httpMaxErr.status).toBe(429);
    expect(httpMaxErr.retryAt).toBe(fixedNow + 360_000);

    const httpClampedErr = await client
      .completeChat('System.', 'clamped reset headers')
      .catch((caught) => caught);
    expect(httpClampedErr).toBeInstanceOf(ProviderHttpError);
    expect(httpClampedErr.retryAt).toBe(fixedNow + DEFAULT_MAX_RETRY_DELAY_MS);

    const inlineMaxErr = await client
      .completeChat('System.', 'inline reset headers')
      .catch((caught) => caught);
    expect(inlineMaxErr).toBeInstanceOf(ProviderHttpError);
    expect(inlineMaxErr.retryAt).toBe(fixedNow + 360_000);

    const httpRetryAfterErr = await client
      .completeChat('System.', 'http retry-after precedence')
      .catch((caught) => caught);
    expect(httpRetryAfterErr).toBeInstanceOf(ProviderHttpError);
    expect(httpRetryAfterErr.retryAt).toBe(fixedNow + 45_000);

    const inlineRetryAfterErr = await client
      .completeChat('System.', 'inline retry-after precedence')
      .catch((caught) => caught);
    expect(inlineRetryAfterErr).toBeInstanceOf(ProviderHttpError);
    expect(inlineRetryAfterErr.retryAt).toBe(fixedNow + 30_000);
  });

  it('requires a nonempty all-loopback DNS answer set for localhost AI endpoints while keeping ordinary public endpoint policy unchanged', async () => {
    const lookupSpy = vi.spyOn(dns, 'lookup');
    const fetchMock = vi.fn(async () =>
      Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'AI ok.' } }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const localhostAi = createAiClient({
      baseUrl: 'http://localhost:11434/v1',
      apiKey: '',
      model: 'llama3.2:3b',
      allowLoopback: true,
    });

    // Empty, public-only, and mixed [loopback, public] / [public, loopback] DNS answers must reject before fetch runs.
    for (const rejectedAnswers of [
      [],
      [{ address: '93.184.216.34', family: 4 }],
      [
        { address: '127.0.0.1', family: 4 },
        { address: '93.184.216.34', family: 4 },
      ],
      [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
      [
        { address: '::1', family: 6 },
        { address: '2606:4700:4700::1111', family: 6 },
      ],
    ]) {
      lookupSpy.mockResolvedValueOnce(rejectedAnswers as never);
      await expect(
        localhostAi.completeChat('Sys', 'Hello'),
      ).rejects.toMatchObject({
        code: 'private_network',
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // Nonempty dual-stack all-loopback DNS answer set succeeds.
    lookupSpy.mockResolvedValueOnce([
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 },
    ] as never);
    await expect(localhostAi.completeChat('Sys', 'Hello')).resolves.toBe(
      'AI ok.',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Ordinary public AI endpoints (default allowLoopback omitted) keep standard public policy:
    // multi-A public DNS succeeds, while localhost, empty, loopback, and mixed [public, loopback] DNS answers reject.
    const defaultClientOnLocalhost = createAiClient({
      baseUrl: 'http://localhost:11434/v1',
      apiKey: 'sk-public',
      model: 'gpt-4o-mini',
    });
    await expect(
      defaultClientOnLocalhost.completeChat('Sys', 'Hello'),
    ).rejects.toMatchObject({
      code: 'private_network',
    });

    const publicAi = createAiClient({
      baseUrl: 'https://api.public-ai.example/v1',
      apiKey: 'sk-public',
      model: 'gpt-4o-mini',
    });
    lookupSpy.mockResolvedValueOnce([
      { address: '93.184.216.34', family: 4 },
      { address: '1.1.1.1', family: 4 },
    ] as never);
    await expect(publicAi.completeChat('Sys', 'Hello')).resolves.toBe('AI ok.');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    for (const badPublicAnswers of [
      [],
      [{ address: '127.0.0.1', family: 4 }],
      [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
    ]) {
      lookupSpy.mockResolvedValueOnce(badPublicAnswers as never);
      await expect(publicAi.completeChat('Sys', 'Hello')).rejects.toMatchObject(
        {
          code: 'private_network',
        },
      );
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sends response_format json_object for non-DeepSeek structured-output models and omits it when supportsStructuredOutput is false', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      observedBodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: JSON.stringify(validAnalysis) },
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const openAiClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'gpt-4o-mini',
      providerId: 'openai',
      supportsTemperature: true,
      supportsStructuredOutput: true,
      isReasoning: false,
    });
    await openAiClient.completeChat('System.', 'User.', 512, {
      jsonMode: true,
    });

    const openRouterClient = createAiClient({
      baseUrl: 'https://1.1.1.1/api/v1',
      apiKey: 'secret',
      model: 'openai/gpt-4o-mini',
      providerId: 'openrouter',
      supportsTemperature: true,
      supportsStructuredOutput: true,
      isReasoning: false,
    });
    await openRouterClient.completeChat('System.', 'User.', 512, {
      jsonMode: true,
    });

    const noJsonModeClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'legacy-model',
      providerId: 'openai',
      supportsStructuredOutput: false,
    });
    await noJsonModeClient.completeChat('System.', 'User.', 512, {
      jsonMode: true,
    });

    expect(observedBodies[0]).toMatchObject({
      model: 'gpt-4o-mini',
      max_tokens: 512,
      temperature: 0.1,
      response_format: { type: 'json_object' },
    });
    expect(observedBodies[0]).not.toHaveProperty('max_completion_tokens');

    expect(observedBodies[1]).toMatchObject({
      model: 'openai/gpt-4o-mini',
      max_tokens: 512,
      temperature: 0.1,
      response_format: { type: 'json_object' },
    });

    expect(observedBodies[2]).not.toHaveProperty('response_format');
  });

  it('shapes reasoning requests for OpenAI o3-mini and preserves DeepSeek thinking/json_object behavior', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      observedBodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: JSON.stringify(validAnalysis) },
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const o3MiniClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'o3-mini',
      providerId: 'openai',
      supportsTemperature: false,
      supportsStructuredOutput: true,
      isReasoning: true,
    });
    await o3MiniClient.analyzeArticleWithMeta({ title: 'Reasoning test' });

    const deepSeekClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'deepseek-chat',
      providerId: 'deepseek',
    });
    await deepSeekClient.analyzeArticleWithMeta({ title: 'DeepSeek test' });

    expect(observedBodies[0]).toMatchObject({
      model: 'o3-mini',
      max_completion_tokens: 2048,
      reasoning_effort: 'low',
      response_format: { type: 'json_object' },
    });
    expect(observedBodies[0]).not.toHaveProperty('max_tokens');
    expect(observedBodies[0]).not.toHaveProperty('temperature');
    expect(observedBodies[0]).not.toHaveProperty('thinking');

    expect(observedBodies[1]).toMatchObject({
      model: 'deepseek-chat',
      max_tokens: 1024,
      thinking: { type: 'disabled' },
      response_format: { type: 'json_object' },
    });
    expect(observedBodies[1]).not.toHaveProperty('max_completion_tokens');
    expect(observedBodies[1]).not.toHaveProperty('temperature');
  });

  it('retries once on HTTP 400 rejecting response_format or max_completion_tokens and caches the working fallback', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);

      if ('response_format' in parsed) {
        return new Response(
          JSON.stringify({
            error: {
              message:
                "Unsupported parameter: 'response_format' is not allowed",
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if ('max_completion_tokens' in parsed) {
        return new Response(
          JSON.stringify({
            error: {
              message: "Unknown field 'max_completion_tokens'",
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: JSON.stringify(validAnalysis) },
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1. Custom endpoint rejecting response_format
    const customClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'local-no-json-mode',
      providerId: 'custom',
    });
    const firstResult = await customClient.analyzeArticle({
      title: 'Fallback 1',
    });
    expect(firstResult.summary).toBe(validAnalysis.summary);
    expect(observedBodies).toHaveLength(2);
    expect(observedBodies[0]).toHaveProperty('response_format');
    expect(observedBodies[1]).not.toHaveProperty('response_format');

    // Second call reuses cached fallback directly (only 1 fetch)
    await customClient.analyzeArticle({ title: 'Fallback 2' });
    expect(observedBodies).toHaveLength(3);
    expect(observedBodies[2]).not.toHaveProperty('response_format');

    // 2. OpenAI-compatible proxy rejecting max_completion_tokens
    const proxyReasoningClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'o3-mini-proxy',
      providerId: 'openai',
      supportsTemperature: false,
      supportsStructuredOutput: false,
      isReasoning: true,
    });
    await proxyReasoningClient.completeChat('Sys', 'Ping', 256);
    expect(observedBodies).toHaveLength(5);
    expect(observedBodies[3]).toMatchObject({ max_completion_tokens: 256 });
    expect(observedBodies[3]).not.toHaveProperty('max_tokens');
    expect(observedBodies[4]).toMatchObject({ max_tokens: 256 });
    expect(observedBodies[4]).not.toHaveProperty('max_completion_tokens');

    // Next call reuses cached max_tokens fallback directly (only 1 fetch)
    await proxyReasoningClient.completeChat('Sys', 'Ping again', 256);
    expect(observedBodies).toHaveLength(6);
    expect(observedBodies[5]).toMatchObject({ max_tokens: 256 });
    expect(observedBodies[5]).not.toHaveProperty('max_completion_tokens');
  });

  it('never retries non-400 errors or unrelated 400 errors during parameter fallback and bounds fallback cache size', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { message: 'Invalid API key for response_format' },
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { message: 'Rate limited on response_format' },
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { message: 'Context length exceeded maximum limit' },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'strict-model',
      providerId: 'openai',
      supportsStructuredOutput: true,
    });

    await expect(
      client.completeChat('Sys', 'Hello', 128, { jsonMode: true }),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      client.completeChat('Sys', 'Hello', 128, { jsonMode: true }),
    ).rejects.toMatchObject({ status: 429 });
    await expect(
      client.completeChat('Sys', 'Hello', 128, { jsonMode: true }),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Verify bounded LRU eviction (> 256 unique models evicts the oldest entry)
    let firstModelAttempts = 0;
    const cacheBoundFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (parsed.model === 'evict-model-0') firstModelAttempts += 1;
      if ('response_format' in parsed) {
        return new Response(
          JSON.stringify({
            error: { message: "Unsupported parameter: 'response_format'" },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      });
    });
    vi.stubGlobal('fetch', cacheBoundFetch);

    for (let i = 0; i <= 260; i += 1) {
      const c = createAiClient({
        baseUrl: 'https://1.1.1.1/v1',
        apiKey: 'secret',
        model: `evict-model-${i}`,
      });
      await c.completeChat('Sys', 'Hi', 64, { jsonMode: true });
    }
    expect(firstModelAttempts).toBe(2);

    // Because 260 newer entries were added, evict-model-0 was evicted and triggers fallback again
    const evictedClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'evict-model-0',
    });
    await evictedClient.completeChat('Sys', 'Hi', 64, { jsonMode: true });
    expect(firstModelAttempts).toBe(4);
  });

  it('exposes a read-only isReasoning boolean property on the client object', () => {
    const reasoningClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'o4-mini',
      isReasoning: true,
    });
    const standardClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'gpt-4o-mini',
      isReasoning: false,
    });
    const defaultClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'gpt-4o-mini',
    });

    expect(reasoningClient.isReasoning).toBe(true);
    expect(standardClient.isReasoning).toBe(false);
    expect(defaultClient.isReasoning).toBe(false);
    expect(() => {
      (reasoningClient as { isReasoning: boolean }).isReasoning = false;
    }).toThrow(TypeError);
  });

  it('recovers from sequential multi-parameter 400 chains and max_tokens rejections in one call', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);
      if ('temperature' in parsed) {
        return new Response(
          JSON.stringify({
            error: {
              message: "Unsupported parameter: 'temperature' is not supported",
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if ('response_format' in parsed) {
        return new Response(
          JSON.stringify({
            error: {
              message: "Unsupported parameter: 'response_format'",
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if ('max_tokens' in parsed) {
        return new Response(
          JSON.stringify({
            error: {
              message:
                "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: JSON.stringify(validAnalysis) },
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'gpt-5-unlisted-reasoning',
      providerId: 'openai',
      isReasoning: false,
    });

    const result = await client.analyzeArticle({ title: 'Multi-step chain' });
    expect(result.summary).toBe(validAnalysis.summary);
    expect(observedBodies).toHaveLength(4);
    expect(observedBodies[0]).toHaveProperty('temperature');
    expect(observedBodies[0]).toHaveProperty('response_format');
    expect(observedBodies[0]).toHaveProperty('max_tokens');

    expect(observedBodies[1]).not.toHaveProperty('temperature');
    expect(observedBodies[1]).toHaveProperty('response_format');
    expect(observedBodies[1]).toHaveProperty('max_tokens');

    expect(observedBodies[2]).not.toHaveProperty('temperature');
    expect(observedBodies[2]).not.toHaveProperty('response_format');
    expect(observedBodies[2]).toHaveProperty('max_tokens');

    expect(observedBodies[3]).not.toHaveProperty('temperature');
    expect(observedBodies[3]).not.toHaveProperty('response_format');
    expect(observedBodies[3]).not.toHaveProperty('max_tokens');
    expect(observedBodies[3]).toHaveProperty('max_completion_tokens');

    // Subsequent call reuses all cached overrides in a single fetch
    await client.analyzeArticle({ title: 'Cached chain reuse' });
    expect(observedBodies).toHaveLength(5);
    expect(observedBodies[4]).not.toHaveProperty('temperature');
    expect(observedBodies[4]).not.toHaveProperty('response_format');
    expect(observedBodies[4]).not.toHaveProperty('max_tokens');
    expect(observedBodies[4]).toHaveProperty('max_completion_tokens');
  });

  it('prevents oscillation when a provider rejects both max_tokens and max_completion_tokens', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);
      if ('max_tokens' in parsed) {
        return new Response(
          JSON.stringify({
            error: { message: "Unsupported parameter: 'max_tokens'" },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          error: {
            message: "Unsupported parameter: 'max_completion_tokens'",
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    // 1. Starts with max_tokens -> flips once to max_completion_tokens -> stops
    const defaultClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'oscillate-from-max-tokens',
      providerId: 'custom',
    });
    await expect(
      defaultClient.completeChat('Sys', 'Hi', 128),
    ).rejects.toMatchObject({ status: 400 });
    expect(observedBodies).toHaveLength(2);
    expect(observedBodies[0]).toHaveProperty('max_tokens', 128);
    expect(observedBodies[1]).toHaveProperty('max_completion_tokens', 128);

    // Subsequent call starts from uncached default (since prior retry failed) and still does not oscillate
    await expect(
      defaultClient.completeChat('Sys', 'Hi again', 128),
    ).rejects.toMatchObject({ status: 400 });
    expect(observedBodies).toHaveLength(4);
    expect(observedBodies[2]).toHaveProperty('max_tokens', 128);
    expect(observedBodies[3]).toHaveProperty('max_completion_tokens', 128);

    // 2. Starts with max_completion_tokens -> flips once to max_tokens -> stops
    const reasoningClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'oscillate-from-max-completion-tokens',
      providerId: 'openai',
      supportsTemperature: false,
      isReasoning: true,
    });
    await expect(
      reasoningClient.completeChat('Sys', 'Hi', 128),
    ).rejects.toMatchObject({ status: 400 });
    expect(observedBodies).toHaveLength(6);
    expect(observedBodies[4]).toHaveProperty('max_completion_tokens', 128);
    expect(observedBodies[5]).toHaveProperty('max_tokens', 128);
  });

  it('recovers from inline gateway 400 errors returned in HTTP 200 envelopes', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);
      if ('response_format' in parsed) {
        return Response.json({
          error: {
            code: 400,
            message: "Provider error: 'response_format' is not supported",
          },
        });
      }
      if ('reasoning' in parsed) {
        return Response.json({
          choices: [
            {
              error: {
                code: 400,
                message: "Unsupported parameter: 'reasoning'",
              },
            },
          ],
        });
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'gateway-inline-model',
      providerId: 'openrouter',
      isReasoning: true,
    });

    const text = await client.completeChat('Sys', 'Hello', 128, {
      jsonMode: true,
    });
    expect(text).toBe('ok');
    expect(observedBodies).toHaveLength(3);
    expect(observedBodies[0]).toHaveProperty('response_format');
    expect(observedBodies[0]).toHaveProperty('reasoning');
    expect(observedBodies[1]).not.toHaveProperty('response_format');
    expect(observedBodies[1]).toHaveProperty('reasoning');
    expect(observedBodies[2]).not.toHaveProperty('response_format');
    expect(observedBodies[2]).not.toHaveProperty('reasoning');
  });

  it('does not cache fallback overrides when a retry fails and caches them once a retry succeeds', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    let failSecondAttempt = true;
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);
      if ('temperature' in parsed) {
        return new Response(
          JSON.stringify({
            error: { message: "Unsupported parameter: 'temperature'" },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (failSecondAttempt) {
        failSecondAttempt = false;
        return new Response(
          JSON.stringify({ error: { message: 'Temporary upstream failure' } }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'recovered' } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'partial-cache-model',
      providerId: 'custom',
    });

    await expect(
      client.completeChat('Sys', 'First try', 128),
    ).rejects.toMatchObject({ status: 500 });
    expect(observedBodies).toHaveLength(2);
    expect(observedBodies[0]).toHaveProperty('temperature');
    expect(observedBodies[1]).not.toHaveProperty('temperature');

    // Next call repeats discovery because the failed retry was not cached, then caches on success
    const text = await client.completeChat('Sys', 'Second try', 128);
    expect(text).toBe('recovered');
    expect(observedBodies).toHaveLength(4);
    expect(observedBodies[2]).toHaveProperty('temperature');
    expect(observedBodies[3]).not.toHaveProperty('temperature');

    // Third call reuses the verified cached override directly in a single fetch
    const cachedText = await client.completeChat('Sys', 'Third try', 128);
    expect(cachedText).toBe('recovered');
    expect(observedBodies).toHaveLength(5);
    expect(observedBodies[4]).not.toHaveProperty('temperature');
  });

  it('ignores context-length HTTP 400 errors mentioning max_tokens or max_completion_tokens without poisoning the cache', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    let failFirstStandard = true;
    let failFirstReasoning = true;
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);

      if (parsed.model === 'standard-context-model') {
        if ('max_completion_tokens' in parsed) {
          return new Response(
            JSON.stringify({
              error: { message: "Unknown field 'max_completion_tokens'" },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (failFirstStandard) {
          failFirstStandard = false;
          return new Response(
            JSON.stringify({
              error: {
                message:
                  "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens (8232 in the messages, 768 in the completion). Please reduce the length of the messages or max_tokens.",
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }

      if (parsed.model === 'o3-context-model') {
        if ('max_tokens' in parsed) {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (failFirstReasoning) {
          failFirstReasoning = false;
          return new Response(
            JSON.stringify({
              error: {
                message:
                  "'max_tokens' or 'max_completion_tokens' is too large: 2048. This model's maximum context length is 4096 tokens and your request has 3500 input tokens.",
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }

      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const standardClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'standard-context-model',
      providerId: 'custom',
    });
    await expect(
      standardClient.completeChat('Sys', 'Oversized prompt', 768),
    ).rejects.toMatchObject({ status: 400 });
    expect(observedBodies).toHaveLength(1);
    expect(observedBodies[0]).toHaveProperty('max_tokens', 768);
    expect(observedBodies[0]).not.toHaveProperty('max_completion_tokens');

    // Subsequent normal request still sends max_tokens and succeeds in 1 fetch
    await expect(
      standardClient.completeChat('Sys', 'Short prompt', 768),
    ).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(2);
    expect(observedBodies[1]).toHaveProperty('max_tokens', 768);
    expect(observedBodies[1]).not.toHaveProperty('max_completion_tokens');

    const reasoningClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'o3-context-model',
      providerId: 'openai',
      supportsTemperature: false,
      isReasoning: true,
    });
    await expect(
      reasoningClient.completeChat('Sys', 'Oversized reasoning prompt', 2048),
    ).rejects.toMatchObject({ status: 400 });
    expect(observedBodies).toHaveLength(3);
    expect(observedBodies[2]).toHaveProperty('max_completion_tokens', 2048);
    expect(observedBodies[2]).not.toHaveProperty('max_tokens');

    // Subsequent normal request still sends max_completion_tokens and succeeds in 1 fetch
    await expect(
      reasoningClient.completeChat('Sys', 'Short reasoning prompt', 2048),
    ).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(4);
    expect(observedBodies[3]).toHaveProperty('max_completion_tokens', 2048);
    expect(observedBodies[3]).not.toHaveProperty('max_tokens');
  });

  it('ignores value-range HTTP 400 errors on lenient endpoints without swapping token-limit parameters', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);

      if (typeof parsed.max_tokens === 'number' && parsed.max_tokens > 1024) {
        return new Response(
          JSON.stringify({
            error: {
              message:
                "Invalid value for 'max_tokens': must be <= 1024 (value 4096 is not supported)",
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (
        typeof parsed.max_completion_tokens === 'number' &&
        parsed.max_completion_tokens > 1024
      ) {
        return new Response(
          JSON.stringify({
            error: {
              message:
                "max_completion_tokens exceeds the model's maximum output tokens (1024)",
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      // Lenient endpoint would silently accept the alternate parameter if swapped
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const lenientStandard = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'lenient-range-standard',
      providerId: 'custom',
    });
    await expect(
      lenientStandard.completeChat('Sys', 'Hi', 4096),
    ).rejects.toMatchObject({ status: 400 });
    expect(observedBodies).toHaveLength(1);
    expect(observedBodies[0]).toHaveProperty('max_tokens', 4096);

    await expect(lenientStandard.completeChat('Sys', 'Hi', 512)).resolves.toBe(
      'ok',
    );
    expect(observedBodies).toHaveLength(2);
    expect(observedBodies[1]).toHaveProperty('max_tokens', 512);
    expect(observedBodies[1]).not.toHaveProperty('max_completion_tokens');

    const lenientReasoning = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'lenient-range-reasoning',
      providerId: 'openai',
      supportsTemperature: false,
      isReasoning: true,
    });
    await expect(
      lenientReasoning.completeChat('Sys', 'Hi', 4096),
    ).rejects.toMatchObject({ status: 400 });
    expect(observedBodies).toHaveLength(3);
    expect(observedBodies[2]).toHaveProperty('max_completion_tokens', 4096);

    await expect(lenientReasoning.completeChat('Sys', 'Hi', 512)).resolves.toBe(
      'ok',
    );
    expect(observedBodies).toHaveLength(4);
    expect(observedBodies[3]).toHaveProperty('max_completion_tokens', 512);
    expect(observedBodies[3]).not.toHaveProperty('max_tokens');
  });

  it('still swaps token-limit parameters on non-standard unsupported-parameter phrasing and leaves cache clean on failed retries', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);

      if (parsed.model === 'unrecognized-arg-model') {
        if ('max_completion_tokens' in parsed) {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  'Unrecognized request argument supplied: max_completion_tokens',
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }

      if (parsed.model === 'use-alternate-model') {
        if ('max_tokens' in parsed) {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  "Parameter 'max_tokens' is deprecated for this model; please use 'max_completion_tokens' instead.",
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }

      if (parsed.model === 'failed-swap-retry-model') {
        if ('max_tokens' in parsed) {
          return new Response(
            JSON.stringify({
              error: {
                message: "Extra inputs are not permitted: 'max_tokens'",
              },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ error: { message: 'Upstream unavailable' } }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const unrecognizedClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'unrecognized-arg-model',
      providerId: 'openai',
      supportsTemperature: false,
      isReasoning: true,
    });
    await expect(
      unrecognizedClient.completeChat('Sys', 'Hi', 256),
    ).resolves.toBe('ok');
    expect(observedBodies[0]).toHaveProperty('max_completion_tokens', 256);
    expect(observedBodies[1]).toHaveProperty('max_tokens', 256);

    const useAlternateClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'use-alternate-model',
      providerId: 'custom',
    });
    await expect(
      useAlternateClient.completeChat('Sys', 'Hi', 256),
    ).resolves.toBe('ok');
    expect(observedBodies[2]).toHaveProperty('max_tokens', 256);
    expect(observedBodies[3]).toHaveProperty('max_completion_tokens', 256);

    const failedRetryClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'failed-swap-retry-model',
      providerId: 'custom',
    });
    await expect(
      failedRetryClient.completeChat('Sys', 'Hi', 256),
    ).rejects.toMatchObject({ status: 500 });
    expect(observedBodies[4]).toHaveProperty('max_tokens', 256);
    expect(observedBodies[5]).toHaveProperty('max_completion_tokens', 256);

    // Next call starts with max_tokens again because the failed retry did not poison the cache
    await expect(
      failedRetryClient.completeChat('Sys', 'Hi again', 256),
    ).rejects.toMatchObject({ status: 500 });
    expect(observedBodies[6]).toHaveProperty('max_tokens', 256);
    expect(observedBodies[7]).toHaveProperty('max_completion_tokens', 256);
  });

  it('falls back and caches capability overrides on HTTP 422 Pydantic extra_forbidden errors', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);

      if (parsed.model === 'deepseek-422-gateway') {
        if ('thinking' in parsed) {
          return new Response(
            JSON.stringify({
              detail: [
                {
                  type: 'extra_forbidden',
                  loc: ['body', 'thinking'],
                  msg: 'Extra inputs are not permitted',
                  input: parsed.thinking,
                },
              ],
            }),
            { status: 422, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if ('response_format' in parsed) {
          return new Response(
            JSON.stringify({
              detail: [
                {
                  type: 'extra_forbidden',
                  loc: ['body', 'response_format'],
                  msg: 'Extra inputs are not permitted',
                  input: parsed.response_format,
                },
              ],
            }),
            { status: 422, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }

      if (parsed.model === 'o3-422-gateway') {
        if ('max_completion_tokens' in parsed) {
          return new Response(
            JSON.stringify({
              detail: [
                {
                  type: 'extra_forbidden',
                  loc: ['body', 'max_completion_tokens'],
                  msg: 'Extra inputs are not permitted',
                  input: parsed.max_completion_tokens,
                },
              ],
            }),
            { status: 422, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if ('reasoning_effort' in parsed) {
          return new Response(
            JSON.stringify({
              detail: [
                {
                  type: 'extra_forbidden',
                  loc: ['body', 'reasoning_effort'],
                  msg: 'Extra inputs are not permitted',
                  input: parsed.reasoning_effort,
                },
              ],
            }),
            { status: 422, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }

      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const deepseekClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'deepseek-422-gateway',
      providerId: 'deepseek',
    });
    await expect(
      deepseekClient.completeChat('Sys', 'First deepseek call', 256, {
        jsonMode: true,
      }),
    ).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(3);
    expect(observedBodies[0]).toHaveProperty('thinking');
    expect(observedBodies[0]).toHaveProperty('response_format');
    expect(observedBodies[1]).not.toHaveProperty('thinking');
    expect(observedBodies[1]).toHaveProperty('response_format');
    expect(observedBodies[2]).not.toHaveProperty('thinking');
    expect(observedBodies[2]).not.toHaveProperty('response_format');

    // Second call reuses cached override in 1 fetch
    await expect(
      deepseekClient.completeChat('Sys', 'Second deepseek call', 256, {
        jsonMode: true,
      }),
    ).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(4);
    expect(observedBodies[3]).not.toHaveProperty('thinking');
    expect(observedBodies[3]).not.toHaveProperty('response_format');

    const reasoningClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'o3-422-gateway',
      providerId: 'openai',
      supportsTemperature: false,
      isReasoning: true,
    });
    await expect(
      reasoningClient.completeChat('Sys', 'First reasoning call', 512),
    ).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(7);
    expect(observedBodies[4]).toHaveProperty('max_completion_tokens', 512);
    expect(observedBodies[4]).toHaveProperty('reasoning_effort', 'low');
    expect(observedBodies[5]).toHaveProperty('max_tokens', 512);
    expect(observedBodies[5]).not.toHaveProperty('max_completion_tokens');
    expect(observedBodies[5]).toHaveProperty('reasoning_effort', 'low');
    expect(observedBodies[6]).toHaveProperty('max_tokens', 512);
    expect(observedBodies[6]).not.toHaveProperty('reasoning_effort');

    // Second reasoning call reuses cached override in 1 fetch
    await expect(
      reasoningClient.completeChat('Sys', 'Second reasoning call', 512),
    ).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(8);
    expect(observedBodies[7]).toHaveProperty('max_tokens', 512);
    expect(observedBodies[7]).not.toHaveProperty('max_completion_tokens');
    expect(observedBodies[7]).not.toHaveProperty('reasoning_effort');
  });

  it('extracts concise Pydantic detail arrays with large input echoes and falls back to raw body when detail is unreadable', async () => {
    const hugeEcho = 'x'.repeat(500);
    expect(
      extractInlineErrorDetail({
        detail: [
          {
            type: 'extra_forbidden',
            loc: ['body', 'thinking'],
            msg: 'Extra inputs are not permitted',
            input: { payload: hugeEcho },
          },
          {
            type: 'extra_forbidden',
            loc: ['body', 'response_format'],
            message: 'Extra inputs are not permitted',
            input: { payload: hugeEcho },
          },
        ],
      }),
    ).toBe(
      'body.thinking: Extra inputs are not permitted; body.response_format: Extra inputs are not permitted',
    );
    expect(extractInlineErrorDetail({ detail: [] })).toBe('');
    expect(
      extractInlineErrorDetail({ detail: [{ input: hugeEcho }, null, 42] }),
    ).toBe('');

    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);

      if (parsed.model === 'deepseek-multi-422') {
        if ('thinking' in parsed || 'response_format' in parsed) {
          return new Response(
            JSON.stringify({
              detail: [
                {
                  type: 'extra_forbidden',
                  loc: ['body', 'thinking'],
                  msg: 'Extra inputs are not permitted',
                  input: { type: 'disabled', echoed: hugeEcho },
                },
                {
                  type: 'extra_forbidden',
                  loc: ['body', 'response_format'],
                  msg: 'Extra inputs are not permitted',
                  input: { type: 'json_object', echoed: hugeEcho },
                },
              ],
            }),
            { status: 422, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
        });
      }

      return new Response(
        JSON.stringify({ detail: [{ input: 'no-loc-or-msg' }] }),
        { status: 422, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const multiClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'deepseek-multi-422',
      providerId: 'deepseek',
    });
    await expect(
      multiClient.completeChat('Sys', 'Hello', 256, { jsonMode: true }),
    ).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(2);
    expect(observedBodies[0]).toHaveProperty('thinking');
    expect(observedBodies[0]).toHaveProperty('response_format');
    expect(observedBodies[1]).not.toHaveProperty('thinking');
    expect(observedBodies[1]).not.toHaveProperty('response_format');

    const emptyDetailClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'unreadable-detail-422',
      providerId: 'custom',
    });
    await expect(
      emptyDetailClient.completeChat('Sys', 'Hello', 256),
    ).rejects.toThrow(
      'AI provider returned HTTP 422: {"detail":[{"input":"no-loc-or-msg"}]}',
    );
  });

  it('retries parameter fallbacks on inline HTTP 422 errors in HTTP 200 envelopes', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);

      if ('response_format' in parsed) {
        return Response.json({
          error: {
            code: 422,
            detail: [
              {
                type: 'extra_forbidden',
                loc: ['body', 'response_format'],
                msg: 'Extra inputs are not permitted',
                input: parsed.response_format,
              },
            ],
          },
        });
      }
      if ('reasoning' in parsed) {
        return Response.json({
          choices: [
            {
              error: {
                type: 'unprocessable_entity',
                detail: [
                  {
                    type: 'extra_forbidden',
                    loc: ['body', 'reasoning'],
                    msg: 'Extra inputs are not permitted',
                    input: parsed.reasoning,
                  },
                ],
              },
            },
          ],
        });
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'gateway-inline-422-model',
      providerId: 'openrouter',
      isReasoning: true,
    });

    await expect(
      client.completeChat('Sys', 'Hello', 128, { jsonMode: true }),
    ).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(3);
    expect(observedBodies[0]).toHaveProperty('response_format');
    expect(observedBodies[0]).toHaveProperty('reasoning');
    expect(observedBodies[1]).not.toHaveProperty('response_format');
    expect(observedBodies[1]).toHaveProperty('reasoning');
    expect(observedBodies[2]).not.toHaveProperty('response_format');
    expect(observedBodies[2]).not.toHaveProperty('reasoning');
  });

  it('falls back on HTTP 422 envelope errors carrying both message and Pydantic detail', async () => {
    expect(
      extractInlineErrorDetail({
        message: 'Unprocessable Entity',
        code: 422,
        detail: [
          {
            type: 'extra_forbidden',
            loc: ['body', 'thinking'],
            msg: 'Extra inputs are not permitted',
          },
        ],
      }),
    ).toBe(
      'Unprocessable Entity: body.thinking: Extra inputs are not permitted',
    );

    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);
      if ('thinking' in parsed) {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Unprocessable Entity',
              code: 422,
              detail: [
                {
                  type: 'extra_forbidden',
                  loc: ['body', 'thinking'],
                  msg: 'Extra inputs are not permitted',
                  input: parsed.thinking,
                },
              ],
            },
          }),
          { status: 422, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'deepseek-msg-detail-envelope-422',
      providerId: 'deepseek',
    });
    await expect(client.completeChat('Sys', 'Hello', 256)).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(2);
    expect(observedBodies[0]).toHaveProperty('thinking');
    expect(observedBodies[1]).not.toHaveProperty('thinking');

    // Cached override: follow-up call sends no thinking in a single fetch.
    await expect(client.completeChat('Sys', 'Again', 256)).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(3);
    expect(observedBodies[2]).not.toHaveProperty('thinking');
  });

  it('falls back on inline HTTP 200 envelope errors carrying both message and Pydantic detail', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);
      if ('thinking' in parsed) {
        return Response.json({
          error: {
            message: 'Unprocessable Entity',
            code: 422,
            detail: [
              {
                type: 'extra_forbidden',
                loc: ['body', 'thinking'],
                msg: 'Extra inputs are not permitted',
                input: parsed.thinking,
              },
            ],
          },
        });
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'deepseek-msg-detail-inline200-envelope',
      providerId: 'deepseek',
    });
    await expect(client.completeChat('Sys', 'Hello', 256)).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(2);
    expect(observedBodies[0]).toHaveProperty('thinking');
    expect(observedBodies[1]).not.toHaveProperty('thinking');

    // Cached override: follow-up call sends no thinking in a single fetch.
    await expect(client.completeChat('Sys', 'Again', 256)).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(3);
    expect(observedBodies[2]).not.toHaveProperty('thinking');
  });

  it('falls back on inline HTTP 200 choice errors carrying both message and Pydantic detail', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);
      if ('thinking' in parsed) {
        return Response.json({
          choices: [
            {
              error: {
                message: 'Unprocessable Entity',
                code: 422,
                detail: [
                  {
                    type: 'extra_forbidden',
                    loc: ['body', 'thinking'],
                    msg: 'Extra inputs are not permitted',
                    input: parsed.thinking,
                  },
                ],
              },
            },
          ],
        });
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'deepseek-msg-detail-inline200-choice',
      providerId: 'deepseek',
    });
    await expect(client.completeChat('Sys', 'Hello', 256)).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(2);
    expect(observedBodies[0]).toHaveProperty('thinking');
    expect(observedBodies[1]).not.toHaveProperty('thinking');

    // Cached override: follow-up call sends no thinking in a single fetch.
    await expect(client.completeChat('Sys', 'Again', 256)).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(3);
    expect(observedBodies[2]).not.toHaveProperty('thinking');
  });

  it('falls back on top-level HTTP 422 errors carrying both message and Pydantic detail', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);
      if ('thinking' in parsed) {
        return new Response(
          JSON.stringify({
            message: 'Unprocessable Entity',
            code: 422,
            detail: [
              {
                type: 'extra_forbidden',
                loc: ['body', 'thinking'],
                msg: 'Extra inputs are not permitted',
                input: parsed.thinking,
              },
            ],
          }),
          { status: 422, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'deepseek-msg-detail-top-422',
      providerId: 'deepseek',
    });
    await expect(client.completeChat('Sys', 'Hello', 256)).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(2);
    expect(observedBodies[0]).toHaveProperty('thinking');
    expect(observedBodies[1]).not.toHaveProperty('thinking');

    // Cached override: follow-up call sends no thinking in a single fetch.
    await expect(client.completeChat('Sys', 'Again', 256)).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(3);
    expect(observedBodies[2]).not.toHaveProperty('thinking');
  });

  it('does not fall back or cache overrides on unrelated or value-range HTTP 422 validation errors', async () => {
    const observedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      observedBodies.push(parsed);

      if (parsed.model === 'invalid-messages-422') {
        return new Response(
          JSON.stringify({
            detail: [
              {
                type: 'list_type',
                loc: ['body', 'messages'],
                msg: 'Input should be a valid list',
                input: parsed.messages,
              },
            ],
          }),
          { status: 422, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (
        parsed.model === 'range-standard-422' &&
        typeof parsed.max_tokens === 'number' &&
        parsed.max_tokens > 4096
      ) {
        return new Response(
          JSON.stringify({
            detail: [
              {
                type: 'less_than_equal',
                loc: ['body', 'max_tokens'],
                msg: 'Input should be less than or equal to 4096',
                input: parsed.max_tokens,
              },
            ],
          }),
          { status: 422, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (
        parsed.model === 'range-reasoning-422' &&
        typeof parsed.max_completion_tokens === 'number' &&
        parsed.max_completion_tokens > 4096
      ) {
        return new Response(
          JSON.stringify({
            detail: [
              {
                type: 'less_than_equal',
                loc: ['body', 'max_completion_tokens'],
                msg: 'Input should be less than or equal to 4096',
                input: parsed.max_completion_tokens,
              },
            ],
          }),
          { status: 422, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const invalidMessagesClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'invalid-messages-422',
      providerId: 'custom',
    });
    let thrownError: unknown;
    try {
      await invalidMessagesClient.completeChat('Sys', 'Hi', 256, {
        jsonMode: true,
      });
    } catch (error) {
      thrownError = error;
    }
    expect(thrownError).toBeInstanceOf(ProviderHttpError);
    expect((thrownError as ProviderHttpError).status).toBe(422);
    expect((thrownError as ProviderHttpError).permanent).toBe(true);
    expect(observedBodies).toHaveLength(1);
    expect(observedBodies[0]).toHaveProperty('response_format');
    expect(observedBodies[0]).toHaveProperty('max_tokens', 256);

    const rangeStandardClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'range-standard-422',
      providerId: 'custom',
    });
    await expect(
      rangeStandardClient.completeChat('Sys', 'Hi', 8192),
    ).rejects.toMatchObject({ status: 422, permanent: true });
    expect(observedBodies).toHaveLength(2);
    expect(observedBodies[1]).toHaveProperty('max_tokens', 8192);
    expect(observedBodies[1]).not.toHaveProperty('max_completion_tokens');

    // Follow-up valid call still sends max_tokens (no cache poisoning)
    await expect(
      rangeStandardClient.completeChat('Sys', 'Hi', 512),
    ).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(3);
    expect(observedBodies[2]).toHaveProperty('max_tokens', 512);
    expect(observedBodies[2]).not.toHaveProperty('max_completion_tokens');

    const rangeReasoningClient = createAiClient({
      baseUrl: 'https://1.1.1.1/v1',
      apiKey: 'secret',
      model: 'range-reasoning-422',
      providerId: 'openai',
      supportsTemperature: false,
      isReasoning: true,
    });
    await expect(
      rangeReasoningClient.completeChat('Sys', 'Hi', 8192),
    ).rejects.toMatchObject({ status: 422, permanent: true });
    expect(observedBodies).toHaveLength(4);
    expect(observedBodies[3]).toHaveProperty('max_completion_tokens', 8192);
    expect(observedBodies[3]).not.toHaveProperty('max_tokens');

    // Follow-up valid call still sends max_completion_tokens (no cache poisoning)
    await expect(
      rangeReasoningClient.completeChat('Sys', 'Hi', 512),
    ).resolves.toBe('ok');
    expect(observedBodies).toHaveLength(5);
    expect(observedBodies[4]).toHaveProperty('max_completion_tokens', 512);
    expect(observedBodies[4]).not.toHaveProperty('max_tokens');
  });
});
