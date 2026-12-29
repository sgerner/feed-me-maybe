import { describe, expect, it } from 'vitest';
import { load } from './+page.server';

async function getRedirectTarget(urlString: string) {
  try {
    await load({
      url: new URL(urlString),
    } as Parameters<typeof load>[0]);
  } catch (err) {
    return err as { status: number; location: string };
  }
  throw new Error(`Expected redirect for ${urlString}`);
}

describe('/inbox compatibility redirect', () => {
  it('redirects bare /inbox to / with status 302', async () => {
    await expect(getRedirectTarget('http://localhost/inbox')).resolves.toEqual({
      status: 302,
      location: '/',
    });
  });

  it('preserves valid category and sort query parameters and normalizes latest to newest', async () => {
    await expect(
      getRedirectTarget('http://localhost/inbox?category=Tech&sort=newest'),
    ).resolves.toEqual({
      status: 302,
      location: '/?category=Tech&sort=newest',
    });

    await expect(
      getRedirectTarget(
        'http://localhost/inbox?category=%20Tech%20&sort=latest',
      ),
    ).resolves.toEqual({
      status: 302,
      location: '/?category=Tech&sort=newest',
    });

    await expect(
      getRedirectTarget('http://localhost/inbox?sort=oldest'),
    ).resolves.toEqual({
      status: 302,
      location: '/?sort=oldest',
    });

    await expect(
      getRedirectTarget('http://localhost/inbox?sort=ranked'),
    ).resolves.toEqual({
      status: 302,
      location: '/?sort=ranked',
    });

    await expect(
      getRedirectTarget(
        'http://localhost/inbox?category=Tech&sort=newest&page=3',
      ),
    ).resolves.toEqual({
      status: 302,
      location: '/?category=Tech&sort=newest&page=3',
    });

    await expect(
      getRedirectTarget('http://localhost/inbox?page=0002'),
    ).resolves.toEqual({
      status: 302,
      location: '/?page=2',
    });
  });

  it('omits empty, invalid, and unknown query parameters', async () => {
    await expect(
      getRedirectTarget(
        'http://localhost/inbox?category=%20%20&sort=invalid&foo=bar&next=https://evil.example',
      ),
    ).resolves.toEqual({
      status: 302,
      location: '/',
    });

    await expect(
      getRedirectTarget(
        'http://localhost/inbox?category=News&sort=&unknown=1&redirect=//evil.example',
      ),
    ).resolves.toEqual({
      status: 302,
      location: '/?category=News',
    });

    for (const page of ['0', '-1', '1.5', '2x', '', '9007199254740992']) {
      await expect(
        getRedirectTarget(`http://localhost/inbox?category=News&page=${page}`),
      ).resolves.toEqual({
        status: 302,
        location: '/?category=News',
      });
    }
  });
});
