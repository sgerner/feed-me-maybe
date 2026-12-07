import { describe, expect, it } from 'vitest';
import { createTestDb } from '#lib/server/db/test-db.ts';
import { recordAppError, sanitizeErrorDetails } from '#lib/server/logging.ts';
import { redactSecrets, sanitizeOutboundUrl } from './redact.js';

describe('sanitizeOutboundUrl', () => {
  it('strips embedded userinfo, query parameters, and fragments from HTTP and feed URLs', () => {
    const basicAuth = ['subscriber', 'privPass99'].join(':');
    const complexAuth = ['member@site.test', 'p@ss:w0rd'].join(':');
    const feedAuth = ['reader', 'feedSecret42'].join(':');

    expect(
      sanitizeOutboundUrl(
        `https://${basicAuth}@feeds.example.com/private/rss.xml?auth=tok_live_1&sig=hmac_99#latest`,
      ),
    ).toBe('https://feeds.example.com/private/rss.xml');

    expect(
      sanitizeOutboundUrl(
        `http://${complexAuth}@vault.example.com:8080/atom.xml?access_token=at_99&refresh_token=rt_88#top`,
      ),
    ).toBe('http://vault.example.com:8080/atom.xml');

    expect(
      sanitizeOutboundUrl(
        `feed:https://${feedAuth}@private.example.org/stream.rss?client_secret=cs_77#item-1`,
      ),
    ).toBe('feed:https://private.example.org/stream.rss');

    expect(
      sanitizeOutboundUrl(
        `feed://${feedAuth}@private.example.org/atom.xml?signature=sig_55#frag`,
      ),
    ).toBe('feed://private.example.org/atom.xml');

    expect(
      sanitizeOutboundUrl(
        'https://mastodon.example/@alice.rss?auth=secret_tok#feed',
      ),
    ).toBe('https://mastodon.example/@alice.rss');
  });

  it('preserves clean URLs and non-URL human-readable feed titles unchanged', () => {
    expect(sanitizeOutboundUrl('https://example.com/feed.xml')).toBe(
      'https://example.com/feed.xml',
    );
    expect(sanitizeOutboundUrl('https://example.com')).toBe(
      'https://example.com',
    );
    expect(sanitizeOutboundUrl('Systems Weekly')).toBe('Systems Weekly');
    expect(
      sanitizeOutboundUrl('What Changed? Issue #42 (editor@example.com)'),
    ).toBe('What Changed? Issue #42 (editor@example.com)');
    expect(sanitizeOutboundUrl('')).toBe('');
    expect(sanitizeOutboundUrl('   ')).toBe('');
  });
});

describe('redactSecrets', () => {
  it('redacts embedded URL userinfo and Basic or Bearer auth headers', () => {
    const authToken = Buffer.from('alice:s3cr3t').toString('base64');
    const credentialedUrl = [
      'https://',
      'alice',
      ':',
      's3cr3t',
      '@feeds.example.com/private.xml',
    ].join('');
    const bearerHeader = ['Bearer', 'tok_live_12345'].join(' ');
    const basicHeader = ['Basic', authToken].join(' ');
    const message = `Failed fetching ${credentialedUrl} with Authorization: ${basicHeader} and ${bearerHeader}`;
    const redacted = redactSecrets(message);
    expect(redacted).toBe(
      'Failed fetching https://[REDACTED]@feeds.example.com/private.xml with Authorization: Basic [REDACTED] and Bearer [REDACTED]',
    );
    expect(redacted).not.toContain('alice');
    expect(redacted).not.toContain('s3cr3t');
    expect(redacted).not.toContain(authToken);
    expect(redacted).not.toContain('tok_live_12345');
  });

  it('redacts userinfo containing @ symbols and non-http feed:// URLs', () => {
    const complexCreds = ['member@site.test', 'p@ss:w0rd'].join(':');
    const feedSchemeCreds = ['reader-user', 'reader-secret'].join(':');
    const message = `Import error on https://${complexCreds}@vault.example.com/rss.xml and feed://${feedSchemeCreds}@vault.example.com/atom.xml`;
    const redacted = redactSecrets(message);
    expect(redacted).toBe(
      'Import error on https://[REDACTED]@vault.example.com/rss.xml and feed://[REDACTED]@vault.example.com/atom.xml',
    );
    expect(redacted).not.toContain('member@site.test');
    expect(redacted).not.toContain('p@ss:w0rd');
    expect(redacted).not.toContain('reader-user');
    expect(redacted).not.toContain('reader-secret');
  });

  it('redacts Cookie, Set-Cookie, Authorization, X-API-Key headers, query credentials, and stored feed secrets', () => {
    const raw =
      'HTTP 403 at https://feeds.example.com/private?access_token=tok_abc987&password=pw_xyz123 ' +
      '(Cookie: sid=super_secret_cookie; theme=dark) ' +
      '(Set-Cookie: session=rotate_999; HttpOnly; Secure) ' +
      'Authorization: CustomVault raw_vault_secret_777 ' +
      'X-API-Key: key_live_secret_888 ' +
      'Upstream leaked storedPassValue!';
    const redacted = redactSecrets(raw, ['storedPassValue!']);

    expect(redacted).not.toContain('tok_abc987');
    expect(redacted).not.toContain('pw_xyz123');
    expect(redacted).not.toContain('super_secret_cookie');
    expect(redacted).not.toContain('rotate_999');
    expect(redacted).not.toContain('raw_vault_secret_777');
    expect(redacted).not.toContain('key_live_secret_888');
    expect(redacted).not.toContain('storedPassValue!');
    expect(redacted).toContain('Cookie: [REDACTED]');
    expect(redacted).toContain('Set-Cookie: [REDACTED]');
    expect(redacted).toContain('Authorization: [REDACTED]');
    expect(redacted).toContain('X-API-Key: [REDACTED]');
    expect(redactSecrets(redacted)).toBe(redacted);
  });

  it('redacts auth, refresh_token, client_secret, sig, signature parameters, JSON secret fields, and models.dev prefixes idempotently', () => {
    const groqKey = ['gsk', 'groqSecretKey12345'].join('_');
    const hfKey = ['hf', 'huggingFaceToken67890'].join('_');
    const pplxKey = ['pplx', 'perplexityKeyAbcdef12'].join('-');
    const xaiKey = ['xai', 'grokSecretKey98765432'].join('-');
    const cerebrasKey = ['csk', 'cerebrasSecretKey54321'].join('-');
    const nvidiaKey = ['nvapi', 'nvidiaSecretKey112233'].join('-');
    const fireworksKey = ['fw', 'fireworksSecretKey4455'].join('_');
    const replicateKey = ['r8', 'replicateSecretKey6677'].join('_');

    const jsonPayload = JSON.stringify({
      error: 'gateway_rejected',
      httpStatus: 502,
      api_key: 'json_api_secret_111',
      client_secret: 'json_client_secret_222',
      refresh_token: 'json_refresh_secret_333',
      OPENAI_API_KEY: 'json_env_secret_444',
      auth: 'json_auth_secret_555',
      sig: 'json_sig_secret_666',
    });
    const escapedJson = JSON.stringify(jsonPayload);
    const queryUrl =
      'https://gw.example.com/rss?auth=q_auth_1&access_token=q_at_2&refresh_token=q_rt_3&client_secret=q_cs_4&sig=q_sig_5&signature=q_signature_6#frag';
    const standalone =
      'OAuth failure access_token=bare_at_7 refresh_token=bare_rt_8 client_secret=bare_cs_9';
    const prefixes = [
      groqKey,
      hfKey,
      pplxKey,
      xaiKey,
      cerebrasKey,
      nvidiaKey,
      fireworksKey,
      replicateKey,
    ].join(' ');

    const combined = `${queryUrl} | ${standalone} | ${jsonPayload} | ${escapedJson} | ${prefixes}`;
    const once = redactSecrets(combined);
    const twice = redactSecrets(once);

    expect(twice).toBe(once);
    expect(once).toContain(
      'https://gw.example.com/rss?auth=[REDACTED]&access_token=[REDACTED]&refresh_token=[REDACTED]&client_secret=[REDACTED]&sig=[REDACTED]&signature=[REDACTED]#frag',
    );
    expect(once).toContain('"httpStatus":502');
    expect(once).toContain('"error":"gateway_rejected"');

    for (const leaked of [
      'q_auth_1',
      'q_at_2',
      'q_rt_3',
      'q_cs_4',
      'q_sig_5',
      'q_signature_6',
      'bare_at_7',
      'bare_rt_8',
      'bare_cs_9',
      'json_api_secret_111',
      'json_client_secret_222',
      'json_refresh_secret_333',
      'json_env_secret_444',
      'json_auth_secret_555',
      'json_sig_secret_666',
      groqKey,
      hfKey,
      pplxKey,
      xaiKey,
      cerebrasKey,
      nvidiaKey,
      fireworksKey,
      replicateKey,
    ]) {
      expect(once).not.toContain(leaked);
    }
  });

  it('redacts ?auth=, ?access_token=, JSON secret keys, and gsk_, hf_, pplx-, and xai- prefixes in logging.ts', () => {
    const testDb = createTestDb('feed-me-maybe-logging-redact-');
    try {
      const groqKey = ['gsk', 'logGroqKey99887766'].join('_');
      const hfKey = ['hf', 'logHfToken55443322'].join('_');
      const pplxKey = ['pplx', 'logPplxKey11223344'].join('-');
      const xaiKey = ['xai', 'logXaiKey77665544'].join('-');

      const details = sanitizeErrorDetails({
        httpStatus: 401,
        auth: 'detail_auth_secret',
        client_secret: 'detail_client_secret',
        upstreamUrl:
          'https://feeds.example.com/xml?auth=url_auth_secret&access_token=url_access_secret',
        rawBody: JSON.stringify({
          apiKey: 'nested_json_apikey',
          refresh_token: 'nested_json_refresh',
        }),
        providerTrace: `${groqKey} ${hfKey} ${pplxKey} ${xaiKey}`,
      });

      const serializedDetails = JSON.stringify(details);
      expect(details.httpStatus).toBe(401);
      expect(details.auth).toBe('[REDACTED]');
      expect(details.client_secret).toBe('[REDACTED]');
      for (const secret of [
        'detail_auth_secret',
        'detail_client_secret',
        'url_auth_secret',
        'url_access_secret',
        'nested_json_apikey',
        'nested_json_refresh',
        groqKey,
        hfKey,
        pplxKey,
        xaiKey,
      ]) {
        expect(serializedDetails).not.toContain(secret);
      }

      recordAppError({
        source: 'ranking.gateway',
        error: new Error(
          `Gateway HTTP 502 on https://gw.example/v1?auth=err_auth_tok&access_token=err_access_tok body={"client_secret":"err_json_cs","api_key":"err_json_ak"} keys=${groqKey},${hfKey},${pplxKey},${xaiKey}`,
        ),
        path: '/api/proxy?auth=path_auth_tok&access_token=path_access_tok',
        method: 'GET',
        details: {
          httpStatus: 502,
          clientSecret: 'err_detail_cs',
          sig: 'err_detail_sig',
        },
      });

      const row = testDb.db
        .prepare(
          'SELECT message, details, path, stack FROM app_error_logs ORDER BY created_at DESC LIMIT 1',
        )
        .get() as {
        message: string;
        details: string;
        path: string;
        stack: string;
      };
      const persistedBlob = JSON.stringify(row);
      expect(row.message).toContain('Gateway HTTP 502');
      expect(row.message).toContain('[REDACTED]');
      for (const secret of [
        'err_auth_tok',
        'err_access_tok',
        'err_json_cs',
        'err_json_ak',
        'path_auth_tok',
        'path_access_tok',
        'err_detail_cs',
        'err_detail_sig',
        groqKey,
        hfKey,
        pplxKey,
        xaiKey,
      ]) {
        expect(persistedBlob).not.toContain(secret);
      }
    } finally {
      testDb.cleanup();
    }
  });
});
