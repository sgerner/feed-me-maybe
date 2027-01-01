import { describe, expect, it } from 'vitest';
import {
  clearPodcastTranscriptCacheForTests,
  findActiveTranscriptCueIndex,
  getCachedPodcastTranscript,
  getTranscriptMimePriority,
  parseHtmlTranscript,
  parseJsonTranscript,
  parsePlainTextTranscript,
  parseSrtTranscript,
  parseWebVttTranscript,
  inferTranscriptMimeFromUrl,
  isSupportedTranscriptMimeType,
  parsePodcastTranscript,
  parsePodcastTranscriptApiPayload,
  setCachedPodcastTranscript,
} from './podcast-transcript.ts';

describe('podcast-transcript utilities', () => {
  it('validates and prioritizes timed transcript MIME types over untimed types', () => {
    expect(isSupportedTranscriptMimeType('text/vtt')).toBe(true);
    expect(isSupportedTranscriptMimeType('text/vtt; charset=utf-8')).toBe(true);
    expect(isSupportedTranscriptMimeType('application/x-subrip')).toBe(true);
    expect(isSupportedTranscriptMimeType('application/srt')).toBe(true);
    expect(isSupportedTranscriptMimeType('application/json')).toBe(true);
    expect(isSupportedTranscriptMimeType('text/plain')).toBe(true);
    expect(isSupportedTranscriptMimeType('text/html')).toBe(true);
    expect(isSupportedTranscriptMimeType('application/pdf')).toBe(false);
    expect(isSupportedTranscriptMimeType('')).toBe(false);
    expect(isSupportedTranscriptMimeType(null)).toBe(false);

    expect(getTranscriptMimePriority('text/vtt')).toBeLessThan(
      getTranscriptMimePriority('application/x-subrip'),
    );
    expect(getTranscriptMimePriority('application/x-subrip')).toBe(
      getTranscriptMimePriority('application/srt'),
    );
    expect(getTranscriptMimePriority('application/srt')).toBeLessThan(
      getTranscriptMimePriority('application/json'),
    );
    expect(getTranscriptMimePriority('application/json')).toBeLessThan(
      getTranscriptMimePriority('text/plain'),
    );
    expect(getTranscriptMimePriority('text/plain')).toBeLessThan(
      getTranscriptMimePriority('text/html'),
    );

    expect(inferTranscriptMimeFromUrl('https://cdn.example/ep.vtt')).toBe(
      'text/vtt',
    );
    expect(inferTranscriptMimeFromUrl('https://cdn.example/ep.srt')).toBe(
      'application/x-subrip',
    );
    expect(inferTranscriptMimeFromUrl('https://cdn.example/ep.json')).toBe(
      'application/json',
    );
    expect(inferTranscriptMimeFromUrl('https://cdn.example/ep.txt')).toBe(
      'text/plain',
    );
    expect(inferTranscriptMimeFromUrl('https://cdn.example/ep.html')).toBe(
      'text/html',
    );
  });

  it('parses WebVTT transcripts with speaker voice tags, notes, and strips HTML', () => {
    const vtt = `\uFEFFWEBVTT - Episode 12

NOTE This is a comment block
and should be skipped

STYLE
::cue { color: red; }

00:14:18.500 --> 00:14:30.000 align:start
<v Maya Patel>Exactly &amp; <b>deterministic</b> tie-breakers.</v>

cue-1
14:05.000 --> 14:17.250
<v.host Alex Chen>When a client reconnects,
<script>alert(1)</script>we avoid wall-clock timestamps.</v>
`;

    const parsed = parsePodcastTranscript(vtt, 'text/vtt');
    expect(parsed).toEqual({
      format: 'vtt',
      timed: true,
      cues: [
        {
          startTime: 845,
          endTime: 857.25,
          speaker: 'Alex Chen',
          text: 'When a client reconnects, alert(1)we avoid wall-clock timestamps.',
        },
        {
          startTime: 858.5,
          endTime: 870,
          speaker: 'Maya Patel',
          text: 'Exactly & deterministic tie-breakers.',
        },
      ],
    });
  });

  it('parses SRT transcripts with comma milliseconds and strips markup', () => {
    const srt = `1
00:00:01,500 --> 00:00:04,250
<i>Welcome</i> to Systems Weekly.

2
00:01:02,000 --> 00:01:05,500
Today we discuss <b>sync engines</b> &quot;in depth&quot;.
`;

    const parsed = parsePodcastTranscript(srt, 'application/x-subrip');
    expect(parsed).toEqual({
      format: 'srt',
      timed: true,
      cues: [
        {
          startTime: 1.5,
          endTime: 4.25,
          text: 'Welcome to Systems Weekly.',
        },
        {
          startTime: 62,
          endTime: 65.5,
          text: 'Today we discuss sync engines "in depth".',
        },
      ],
    });
  });

  it('parses Podcasting 2.0 JSON transcripts and sorts timed segments', () => {
    const json = JSON.stringify({
      version: '1.0.0',
      segments: [
        {
          startTime: 120.5,
          endTime: 135,
          speaker: 'Maya',
          body: '<p>Second segment</p>',
        },
        {
          startTime: 0,
          endTime: 12,
          speaker: 'Alex',
          body: 'First segment',
        },
        {
          startTime: 30,
          body: '   ',
        },
      ],
    });

    const parsed = parsePodcastTranscript(json, 'application/json');
    expect(parsed).toEqual({
      format: 'json',
      timed: true,
      cues: [
        {
          startTime: 0,
          endTime: 12,
          speaker: 'Alex',
          text: 'First segment',
        },
        {
          startTime: 120.5,
          endTime: 135,
          speaker: 'Maya',
          text: 'Second segment',
        },
      ],
    });
  });

  it('parses HTML transcripts into sanitized plain-text untimed cues without script content', () => {
    const html = `<!doctype html>
<html>
  <head><style>.hidden{display:none}</style><script>evil()</script></head>
  <body>
    <p><strong>Alex:</strong> Hello &amp; welcome.</p>
    <p>Let&apos;s dive into <em>local-first</em> sync.<br/>Second line.</p>
  </body>
</html>`;

    const parsed = parsePodcastTranscript(html, 'text/html');
    expect(parsed).toEqual({
      format: 'html',
      timed: false,
      cues: [
        { startTime: null, text: 'Alex: Hello & welcome.' },
        { startTime: null, text: "Let's dive into local-first sync." },
        { startTime: null, text: 'Second line.' },
      ],
    });
  });

  it('parses plain text transcripts into untimed cues', () => {
    const txt = `First paragraph of the episode.\n\nSecond paragraph with more details.`;
    const parsed = parsePodcastTranscript(txt, 'text/plain');
    expect(parsed).toEqual({
      format: 'text',
      timed: false,
      cues: [
        { startTime: null, text: 'First paragraph of the episode.' },
        { startTime: null, text: 'Second paragraph with more details.' },
      ],
    });
  });

  it('finds active timed cue index via binary search and returns -1 for untimed cues', () => {
    const cues = [
      { startTime: 5, text: 'A' },
      { startTime: 15, text: 'B' },
      { startTime: 30, text: 'C' },
    ];
    expect(findActiveTranscriptCueIndex(cues, 0)).toBe(-1);
    expect(findActiveTranscriptCueIndex(cues, 5)).toBe(0);
    expect(findActiveTranscriptCueIndex(cues, 14.9)).toBe(0);
    expect(findActiveTranscriptCueIndex(cues, 15)).toBe(1);
    expect(findActiveTranscriptCueIndex(cues, 100)).toBe(2);
    expect(
      findActiveTranscriptCueIndex([{ startTime: null, text: 'Untimed' }], 10),
    ).toBe(-1);
  });

  it('validates API payload and caches transcripts with eviction', () => {
    clearPodcastTranscriptCacheForTests();
    const valid = parsePodcastTranscriptApiPayload({
      format: 'vtt',
      timed: true,
      cues: [{ startTime: 10, endTime: 20, speaker: 'Host', text: 'Hello' }],
    });
    expect(valid).toEqual({
      format: 'vtt',
      timed: true,
      cues: [{ startTime: 10, endTime: 20, speaker: 'Host', text: 'Hello' }],
    });
    expect(
      parsePodcastTranscriptApiPayload({ format: 'bogus', cues: [] }),
    ).toBeNull();

    setCachedPodcastTranscript('art-1:url', valid!);
    expect(getCachedPodcastTranscript('art-1:url')).toEqual(valid);
    clearPodcastTranscriptCacheForTests();
    expect(getCachedPodcastTranscript('art-1:url')).toBeUndefined();
  });
});

describe('real-world transcript input', () => {
  it('stays fast on hostile unclosed markup', { timeout: 2000 }, () => {
    const size = 500_000;
    parsePlainTextTranscript('<'.repeat(size));
    parseHtmlTranscript('<script>'.repeat(size / 8));
    parseWebVttTranscript(
      `WEBVTT\n\n00:01.000 --> 00:02.000\n<v${'.'.repeat(size)}\n`,
    );
  });

  it('keeps the first VTT cue when no blank line follows the header', () => {
    const result = parseWebVttTranscript(
      'WEBVTT\n00:01.000 --> 00:02.000\nfirst\n',
    );
    expect(result?.cues.map((cue) => cue.text)).toEqual(['first']);
  });

  it('separates SRT cues divided by a whitespace-only line', () => {
    const result = parseSrtTranscript(
      '1\n00:00:01,000 --> 00:00:02,000\na\n \n2\n00:00:03,000 --> 00:00:04,000\nb\n',
    );
    expect(result?.cues.map((cue) => cue.text)).toEqual(['a', 'b']);
  });

  it('parses JSON that starts with a BOM', () => {
    const result = parsePodcastTranscript(
      '\uFEFF{"segments":[{"startTime":1,"body":"hi"}]}',
      'application/json',
      'application/json',
    );
    expect(result?.cues).toHaveLength(1);
  });

  it('splits long untimed blocks instead of truncating them', () => {
    const source = 'word '.repeat(2000).trim();
    for (const result of [
      parsePlainTextTranscript(source),
      parseHtmlTranscript(`<p>${source}</p>`),
    ]) {
      expect(result?.cues.map((cue) => cue.text).join(' ')).toBe(source);
    }
  });

  it('joins per-word JSON segments by sentence and speaker', () => {
    const words = [
      ['A', 'I'],
      ['A', 'am'],
      ['A', 'here'],
      ['A', '.'],
      ['A', 'Yes'],
      ['B', 'No'],
    ];
    const result = parseJsonTranscript({
      segments: words.map(([speaker, body], i) => ({
        speaker,
        body,
        startTime: i,
        endTime: i + 1,
      })),
    });
    expect(result?.cues).toEqual([
      { startTime: 0, endTime: 4, speaker: 'A', text: 'I am here.' },
      { startTime: 4, endTime: 5, speaker: 'A', text: 'Yes' },
      { startTime: 5, endTime: 6, speaker: 'B', text: 'No' },
    ]);
  });
});
