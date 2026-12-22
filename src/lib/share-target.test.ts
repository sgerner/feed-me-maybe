import { describe, expect, it } from 'vitest';
import { buildSubscribeBookmarkletHref } from './share-target.ts';

describe('buildSubscribeBookmarkletHref', () => {
  it('builds a safe javascript bookmarklet for valid https origins', () => {
    expect(buildSubscribeBookmarkletHref('https://feeds.example.com')).toBe(
      `javascript:void(window.open("https://feeds.example.com/feeds?subscribe="+encodeURIComponent(location.href),'_blank','noopener'))`,
    );
  });

  it('builds a safe javascript bookmarklet for valid http origins with ports', () => {
    expect(buildSubscribeBookmarkletHref('http://localhost:5373')).toBe(
      `javascript:void(window.open("http://localhost:5373/feeds?subscribe="+encodeURIComponent(location.href),'_blank','noopener'))`,
    );
  });

  it('strips paths, query strings, hashes, and credentials to the canonical origin', () => {
    expect(
      buildSubscribeBookmarkletHref(
        '  https://user:pass@feeds.example.com:8443/feeds/settings?tab=1#top  ',
      ),
    ).toBe(
      `javascript:void(window.open("https://feeds.example.com:8443/feeds?subscribe="+encodeURIComponent(location.href),'_blank','noopener'))`,
    );
  });

  it('rejects non-http(s) schemes, empty strings, control characters, and malformed URLs', () => {
    const invalidInputs = [
      '',
      '   ',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://feeds.example.com',
      'mailto:user@example.com',
      'null',
      'not a url',
      'https://feeds.example.com\n',
      'https://feeds.example.com\u0000',
    ];

    for (const input of invalidInputs) {
      expect(buildSubscribeBookmarkletHref(input)).toBe('');
    }
  });
});
