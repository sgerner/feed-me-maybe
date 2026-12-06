import { describe, expect, it } from 'vitest';
import {
  extractRedirectTargetUrlFromError,
  formatUrlOriginHost,
  sanitizeDisplayHttpUrl,
} from './redirect-banner';

describe('redirect-banner URL helpers', () => {
  it('strips embedded credentials and rejects non-HTTP schemes in sanitizeDisplayHttpUrl', () => {
    expect(
      sanitizeDisplayHttpUrl(
        'https://reader:s3cr3t@old.publisher.example:8443/feed.xml?token=1',
      ),
    ).toBe('https://old.publisher.example:8443/feed.xml?token=1');
    expect(sanitizeDisplayHttpUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeDisplayHttpUrl('file:///etc/passwd')).toBeNull();
    expect(sanitizeDisplayHttpUrl('')).toBeNull();
  });

  it('extracts and sanitizes redirect target URLs from ingester suspension errors', () => {
    expect(
      extractRedirectTargetUrlFromError(
        'Cross-origin permanent redirect to https://user:pass@cdn.publisher-new.example/feed.xml paused to protect stored credentials.',
      ),
    ).toBe('https://cdn.publisher-new.example/feed.xml');
    expect(
      extractRedirectTargetUrlFromError(
        'Permanent redirect target https://merged.example.org/rss.xml. Already subscribed.',
      ),
    ).toBe('https://merged.example.org/rss.xml');
    expect(extractRedirectTargetUrlFromError('HTTP 410 Gone')).toBeNull();
  });

  it('formats origin hosts without credentials', () => {
    expect(
      formatUrlOriginHost(
        'https://alice:secret@old.publisher.example/feed.xml',
      ),
    ).toBe('old.publisher.example');
    expect(
      formatUrlOriginHost('https://cdn.publisher.example:8443/feed.xml'),
    ).toBe('cdn.publisher.example:8443');
    expect(formatUrlOriginHost('not-a-url')).toBeNull();
  });
});
