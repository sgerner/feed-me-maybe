import { describe, expect, it } from 'vitest';
import {
  classifyEnclosureKind,
  formatEnclosureSize,
  normalizeEnclosureKind,
  normalizeEnclosureType,
  parseEnclosureLength,
  resolveReaderEnclosure,
  safeEnclosureHttpUrl,
} from './enclosure.ts';

describe('enclosure helpers', () => {
  it('normalizes MIME types and strips parameters', () => {
    expect(normalizeEnclosureType('Audio/MPEG; charset=utf-8')).toBe(
      'audio/mpeg',
    );
    expect(normalizeEnclosureType('  video/mp4  ')).toBe('video/mp4');
    expect(normalizeEnclosureType('not-a-mime')).toBeNull();
    expect(normalizeEnclosureType('')).toBeNull();
    expect(normalizeEnclosureType(null)).toBeNull();
  });

  it('parses positive safe integer byte lengths only', () => {
    expect(parseEnclosureLength(123456)).toBe(123456);
    expect(parseEnclosureLength('9876543')).toBe(9876543);
    expect(parseEnclosureLength(' 42 ')).toBe(42);
    expect(parseEnclosureLength(0)).toBeNull();
    expect(parseEnclosureLength(-10)).toBeNull();
    expect(parseEnclosureLength('12.5')).toBeNull();
    expect(parseEnclosureLength('abc')).toBeNull();
  });

  it('accepts only http/https enclosure URLs without credentials', () => {
    const credentialed = [
      'https://',
      'listener',
      ':',
      'demo',
      '@cdn.example.com/ep1.mp3',
    ].join('');
    expect(
      safeEnclosureHttpUrl('https://cdn.example.com/ep1.mp3?sig=abc123'),
    ).toBe('https://cdn.example.com/ep1.mp3?sig=abc123');
    expect(safeEnclosureHttpUrl('http://cdn.example.com/ep1.mp3')).toBe(
      'http://cdn.example.com/ep1.mp3',
    );
    expect(safeEnclosureHttpUrl('javascript:alert(1)')).toBeNull();
    expect(safeEnclosureHttpUrl('data:audio/mpeg;base64,AAAA')).toBeNull();
    expect(safeEnclosureHttpUrl(credentialed)).toBeNull();
  });

  it('classifies audio and video enclosures and ignores non-media types', () => {
    expect(
      classifyEnclosureKind('audio/mpeg', 'https://cdn.example.com/stream'),
    ).toBe('audio');
    expect(
      classifyEnclosureKind('video/webm', 'https://cdn.example.com/watch'),
    ).toBe('video');
    expect(
      classifyEnclosureKind(
        'application/octet-stream',
        'https://cdn.example.com/ep1.m4a?download=1',
      ),
    ).toBe('audio');
    expect(
      classifyEnclosureKind('', 'https://cdn.example.com/clip.mp4#t=10'),
    ).toBe('video');
    expect(
      classifyEnclosureKind('', 'https://cdn.example.com/media', 'audio'),
    ).toBe('audio');
    expect(
      classifyEnclosureKind(
        'image/jpeg',
        'https://cdn.example.com/cover.jpg',
        'image',
      ),
    ).toBeNull();
    expect(
      classifyEnclosureKind(
        'application/pdf',
        'https://cdn.example.com/transcript.pdf',
      ),
    ).toBeNull();
  });

  it('normalizes enclosure kinds', () => {
    expect(normalizeEnclosureKind('audio')).toBe('audio');
    expect(normalizeEnclosureKind(' VIDEO ')).toBe('video');
    expect(normalizeEnclosureKind('image')).toBeNull();
    expect(normalizeEnclosureKind('')).toBeNull();
    expect(normalizeEnclosureKind(null)).toBeNull();
  });

  it('resolves valid reader enclosures and rejects invalid ones', () => {
    expect(
      resolveReaderEnclosure({
        enclosure_url: 'https://cdn.example.com/ep1.mp3',
        enclosure_type: 'audio/mpeg',
        enclosure_length: 1048576,
      }),
    ).toEqual({
      url: 'https://cdn.example.com/ep1.mp3',
      kind: 'audio',
      type: 'audio/mpeg',
      length: 1048576,
    });
    expect(
      resolveReaderEnclosure({
        enclosure_url: 'https://example.org/stream/42',
        enclosure_type: null,
        enclosure_kind: 'audio',
        enclosure_length: null,
      }),
    ).toEqual({
      url: 'https://example.org/stream/42',
      kind: 'audio',
      type: null,
      length: null,
    });
    expect(
      resolveReaderEnclosure({
        enclosure_url: 'https://example.org/watch/99',
        enclosure_type: 'application/octet-stream',
        enclosure_kind: 'video',
        enclosure_length: 4096,
      }),
    ).toEqual({
      url: 'https://example.org/watch/99',
      kind: 'video',
      type: 'application/octet-stream',
      length: 4096,
    });
    expect(
      resolveReaderEnclosure({
        enclosure_url: 'https://cdn.example.com/photo.jpg',
        enclosure_type: 'image/jpeg',
        enclosure_kind: 'audio',
        enclosure_length: 1024,
      }),
    ).toBeNull();
    expect(
      resolveReaderEnclosure({
        enclosure_url: 'javascript:alert(1)',
        enclosure_type: 'audio/mpeg',
        enclosure_length: 1024,
      }),
    ).toBeNull();
    expect(
      resolveReaderEnclosure({
        enclosure_url: 'https://cdn.example.com/photo.jpg',
        enclosure_type: 'image/jpeg',
        enclosure_length: 1024,
      }),
    ).toBeNull();
  });

  it('formats byte sizes cleanly', () => {
    expect(formatEnclosureSize(null)).toBe('');
    expect(formatEnclosureSize(0)).toBe('');
    expect(formatEnclosureSize(512)).toBe('512 B');
    expect(formatEnclosureSize(1536)).toBe('1.5 KB');
    expect(formatEnclosureSize(15 * 1024 * 1024)).toBe('15 MB');
    expect(formatEnclosureSize(Math.round(12.4 * 1024 * 1024))).toBe('12.4 MB');
  });
});
