import { describe, expect, it } from 'vitest';
import { redactSecrets } from './redact';

describe('redactSecrets', () => {
  it('redacts embedded URL userinfo and Basic or Bearer auth tokens', () => {
    const userInfo = ['feedreader', 's3cr3t-pass'].join(':');
    const urlWithUserInfo = `https://${userInfo}@private-feeds.example/rss.xml?format=rss`;
    const basicToken = Buffer.from(userInfo).toString('base64');

    const redactedUrl = redactSecrets(
      `Failed fetching ${urlWithUserInfo} during poll`,
    );
    expect(redactedUrl).toBe(
      'Failed fetching https://[REDACTED]@private-feeds.example/rss.xml?format=rss during poll',
    );
    expect(redactedUrl).not.toContain('feedreader');
    expect(redactedUrl).not.toContain('s3cr3t-pass');

    const redactedHeaders = redactSecrets(
      `Authorization: Basic ${basicToken} / Bearer sk-live-secret123456`,
    );
    expect(redactedHeaders).toBe(
      'Authorization: Basic [REDACTED] / Bearer [REDACTED]',
    );
    expect(redactedHeaders).not.toContain(basicToken);
  });
});
