import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import {
  clearAudioTimestampLinks,
  findTimestampMatches,
  linkifyAudioTimestamps,
  parseTimestampSeconds,
} from './podcast-timestamps.ts';
import { extractReaderSpeechBlocks } from './reader-tts.ts';

describe('podcast-timestamps utilities', () => {
  it('parses valid MM:SS and HH:MM:SS timestamps and rejects invalid ones', () => {
    expect(parseTimestampSeconds('0:00')).toBe(0);
    expect(parseTimestampSeconds('0:45')).toBe(45);
    expect(parseTimestampSeconds('12:34')).toBe(754);
    expect(parseTimestampSeconds('59:59')).toBe(3599);
    expect(parseTimestampSeconds('1:02:03')).toBe(3723);
    expect(parseTimestampSeconds('01:02:03')).toBe(3723);

    // Invalid minutes or seconds > 59
    expect(parseTimestampSeconds('60:00')).toBeNull();
    expect(parseTimestampSeconds('12:60')).toBeNull();
    expect(parseTimestampSeconds('1:60:00')).toBeNull();
    expect(parseTimestampSeconds('1:00:60')).toBeNull();
    expect(parseTimestampSeconds('1:2:03')).toBeNull();

    // Exceeds known episode duration
    expect(parseTimestampSeconds('10:00', 600)).toBe(600);
    expect(parseTimestampSeconds('10:01', 600)).toBeNull();
  });

  it('finds timestamps while ignoring embedded tokens and extra colon chains', () => {
    const matches = findTimestampMatches(
      'Intro (00:00) and range 01:15-05:30, deep dive at 1:02:03. Ignore 12:34pm, 1:2:3:4, and 99:99.',
    );

    expect(matches.map((m) => [m.text, m.seconds])).toEqual([
      ['00:00', 0],
      ['01:15', 75],
      ['05:30', 330],
      ['1:02:03', 3723],
    ]);
  });

  it('linkifies timestamps in show notes while skipping links and code elements', () => {
    const { document } = parseHTML(`
      <div id="root">
        <p>Start at 00:00 and jump to 12:34 or 1:05:00 (ignore 2:00:00 beyond duration).</p>
        <p><a href="https://example.com">Link 03:45</a></p>
        <p><code>04:56</code> <pre>05:12</pre> <kbd>06:15</kbd> <samp>07:20</samp></p>
        <p>Invalid 61:00 and 10:65 stay plain text.</p>
      </div>
    `);
    const root = document.getElementById('root') as unknown as HTMLElement;

    const count = linkifyAudioTimestamps(root, { maxDurationSeconds: 4000 });
    expect(count).toBe(3);

    const buttons = Array.from(
      root.querySelectorAll('[data-audio-seek-seconds]'),
    );
    expect(
      buttons.map((b) => ({
        text: b.textContent,
        seconds: b.getAttribute('data-audio-seek-seconds'),
        label: b.getAttribute('aria-label'),
        role: b.getAttribute('role'),
        tabindex: b.getAttribute('tabindex'),
      })),
    ).toEqual([
      {
        text: '00:00',
        seconds: '0',
        label: 'Jump to 00:00',
        role: 'button',
        tabindex: '0',
      },
      {
        text: '12:34',
        seconds: '754',
        label: 'Jump to 12:34',
        role: 'button',
        tabindex: '0',
      },
      {
        text: '1:05:00',
        seconds: '3900',
        label: 'Jump to 1:05:00',
        role: 'button',
        tabindex: '0',
      },
    ]);

    expect(root.querySelector('a [role="button"]')).toBeNull();
    expect(root.querySelector('code [role="button"]')).toBeNull();
    expect(root.querySelector('pre [role="button"]')).toBeNull();
    expect(root.querySelector('kbd [role="button"]')).toBeNull();
    expect(root.querySelector('samp [role="button"]')).toBeNull();

    // Clearing restores plain text and re-linkifying is idempotent
    clearAudioTimestampLinks(root);
    expect(root.querySelectorAll('[data-audio-seek-seconds]').length).toBe(0);
    expect(root.querySelector('p')?.textContent).toContain(
      'Start at 00:00 and jump to 12:34 or 1:05:00',
    );
    expect(linkifyAudioTimestamps(root, { maxDurationSeconds: 4000 })).toBe(3);
  });

  it('ignores clock times and Bible references', () => {
    const texts = (value: string) =>
      findTimestampMatches(value).map((match) => match.text);
    expect(
      texts('Live at 3:30 pm, 10:00-11:00 EST, 9:15 a.m. John 3:16.'),
    ).toEqual([]);
    expect(texts('12:34 Ampersands, then 15:00 PTSD stories')).toEqual([
      '12:34',
      '15:00',
    ]);
  });

  it('keeps timestamp text in read-aloud speech', () => {
    const { document } = parseHTML(
      '<div id="root"><p>At 12:34 we start.</p></div>',
    );
    const root = document.getElementById('root') as unknown as HTMLElement;
    expect(linkifyAudioTimestamps(root)).toBe(1);
    expect(extractReaderSpeechBlocks(root).map((block) => block.text)).toEqual([
      'At 12:34 we start.',
    ]);
  });
});
