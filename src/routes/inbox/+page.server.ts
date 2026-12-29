import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { normalizeCategory } from '#lib/category.ts';
import {
  isArticleSort,
  parseArticleSort,
} from '#lib/constants/article-sort.ts';

export const load: PageServerLoad = async ({ url }) => {
  const params = new URLSearchParams();
  const category = normalizeCategory(url.searchParams.get('category'));
  if (category) {
    params.set('category', category);
  }

  const rawSort = url.searchParams.get('sort');
  if (rawSort === 'latest' || isArticleSort(rawSort)) {
    params.set('sort', parseArticleSort(rawSort));
  }

  const rawPage = url.searchParams.get('page');
  if (rawPage !== null && /^\d+$/.test(rawPage)) {
    const page = Number(rawPage);
    if (Number.isSafeInteger(page) && page > 0) {
      params.set('page', String(page));
    }
  }

  const query = params.toString();
  throw redirect(302, query ? `/?${query}` : '/');
};
