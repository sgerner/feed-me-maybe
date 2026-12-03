import dns from 'node:dns/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiRefusalError,
  AiTruncationError,
  createAiClient,
  parseLlmJsonObject,
} from './client';
import { ProviderHttpError } from './provider-error';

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

  it('throws redacted ProviderHttpError on HTTP 200 data.error and choices[0].error even with partial content', async () => {
    const resetEpochMs = Date.now() + 120_000;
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
                      'X-RateLimit-Reset': String(resetEpochMs),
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
    expect(rateErr.retryAt).toBe(resetEpochMs);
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

  it('supports opt-in HTTP and HTTPS loopback requests and omits Authorization when apiKey is blank', async () => {
    vi.spyOn(dns, 'lookup').mockResolvedValue([
      { address: '127.0.0.1', family: 4 },
    ] as never);

    const seenCalls: Array<{ url: string; auth: string | null }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenCalls.push({
          url: String(input),
          auth: headers.get('authorization'),
        });
        return Response.json({
          choices: [
            { finish_reason: 'stop', message: { content: 'Local ok.' } },
          ],
        });
      }),
    );

    const keylessHttp = createAiClient({
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: '   ',
      model: 'llama3.2:3b',
      allowLoopback: true,
    });
    expect(await keylessHttp.completeChat('Sys', 'Hello')).toBe('Local ok.');

    const keylessHttps = createAiClient({
      baseUrl: 'https://localhost:8443/v1',
      apiKey: '',
      model: 'qwen2.5:7b',
      allowLoopback: true,
    });
    expect(await keylessHttps.completeChat('Sys', 'Hello')).toBe('Local ok.');

    const keyedLoopback = createAiClient({
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKey: 'local-token',
      model: 'mistral:7b',
      allowLoopback: true,
    });
    expect(await keyedLoopback.completeChat('Sys', 'Hello')).toBe('Local ok.');

    expect(seenCalls).toEqual([
      {
        url: 'http://127.0.0.1:11434/v1/chat/completions',
        auth: null,
      },
      {
        url: 'https://localhost:8443/v1/chat/completions',
        auth: null,
      },
      {
        url: 'http://127.0.0.1:8000/v1/chat/completions',
        auth: 'Bearer local-token',
      },
    ]);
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
});
