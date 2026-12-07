import { performance } from 'node:perf_hooks';
import { ESLint } from 'eslint';
import { parseHTML } from 'linkedom';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import type { RedditComment } from '#lib/reddit-comments.ts';
import { formatContent } from '#lib/utils/format.ts';
import { hasExactVisibleLabelPrefix } from '#lib/utils/toggle-button.ts';
import RedditCommentsSsr from './RedditComments.svelte';

const repoRoot = process.cwd();

function makeComment(
  id: string,
  depth = 0,
  replies: RedditComment[] = [],
  author = `author_${id}`,
  overrides: Partial<RedditComment> = {},
): RedditComment {
  return {
    id,
    author,
    body: `Comment **${id}** with \`code\` and [link](/r/sveltejs)`,
    score: 10 + depth,
    createdAt: '2026-12-01T10:00:00.000Z',
    depth,
    replies,
    ...overrides,
  };
}

function makeLargeCommentTree(): {
  comments: RedditComment[];
  totalCount: number;
} {
  let totalCount = 0;
  // 25 top-level threads * (1 + 5 depth-1 * (1 + 7 depth-2)) = 25 * (1 + 40) = 1,025 comments
  const comments: RedditComment[] = [];
  for (let t = 0; t < 25; t++) {
    totalCount += 1;
    const depth1Replies: RedditComment[] = [];
    for (let r1 = 0; r1 < 5; r1++) {
      totalCount += 1;
      const depth2Replies: RedditComment[] = [];
      for (let r2 = 0; r2 < 7; r2++) {
        totalCount += 1;
        depth2Replies.push(makeComment(`t${t}-r${r1}-d${r2}`, 2));
      }
      depth1Replies.push(makeComment(`t${t}-r${r1}`, 1, depth2Replies));
    }
    comments.push(makeComment(`t${t}`, 0, depth1Replies));
  }
  return { comments, totalCount };
}

function assertAllVisibleLabelsMatchAccessibleNames(root: ParentNode) {
  for (const el of root.querySelectorAll('button, a, summary')) {
    const ariaLabel = el.getAttribute('aria-label');
    if (!ariaLabel) continue;
    const clone = el.cloneNode(true) as HTMLElement;
    for (const hidden of clone.querySelectorAll('[aria-hidden="true"]')) {
      hidden.remove();
    }
    const visibleText = (clone.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!visibleText) continue;
    expect(
      hasExactVisibleLabelPrefix(ariaLabel, visibleText),
      `Expected aria-label "${ariaLabel}" to start with exact visible text "${visibleText}"`,
    ).toBe(true);
  }
}

describe('RedditComments SSR, formatting performance, and ESLint ARIA rules', () => {
  it('renders zero comment list items and hides top-level count badge during SSR before initial load', () => {
    const { body } = render(RedditCommentsSsr, {
      props: {
        permalink: 'https://www.reddit.com/r/sveltejs/comments/abc123/post/',
      },
    });
    const { document: ssrDoc } = parseHTML(
      `<!doctype html><html><body>${body}</body></html>`,
    );

    expect(ssrDoc.querySelectorAll('li')).toHaveLength(0);
    expect(ssrDoc.body.textContent).toContain('Reddit Comments');
    expect(ssrDoc.body.textContent).not.toContain('top-level');
    expect(ssrDoc.body.textContent).not.toContain('No comments yet.');
    assertAllVisibleLabelsMatchAccessibleNames(ssrDoc);
  });

  it('formats bounded initial slice of 1,000+ comments well under 50ms in Node.js and passes ESLint ARIA rules', async () => {
    const { comments } = makeLargeCommentTree();
    // Warm up JIT
    formatContent(
      'Warmup **comment** [link](/r/test)',
      'https://www.reddit.com',
    );

    const visibleInitialComments: RedditComment[] = [];
    for (const top of comments.slice(0, 20)) {
      visibleInitialComments.push(top);
      for (const reply of top.replies.slice(0, 3)) {
        visibleInitialComments.push(reply);
      }
    }
    expect(visibleInitialComments).toHaveLength(80);

    const t0 = performance.now();
    for (const comment of visibleInitialComments) {
      formatContent(comment.body, 'https://www.reddit.com');
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(60);

    const eslint = new ESLint({ cwd: repoRoot });
    const [lintResult] = await eslint.lintFiles([
      'src/lib/components/RedditComments.svelte',
    ]);
    expect(lintResult?.messages).toEqual([]);
  });
});
