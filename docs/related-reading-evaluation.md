# Evaluating related reading

The reader offers up to three unread stories on request. The selector uses a local
neighborhood, title and lead terms, the distance between publication dates, and a
small adjustment for existing preferences and source variety. It can return fewer
than three results, including none. A relevant article can also fall outside the
bounded database scan.

## What the replays measure

Run `src/lib/server/related-reading-replay.test.ts` against two historical English
collections. Feed IDs and stored scores are constant. The scorer receives only
the article fields, with dates standing in for fetch times. Editorial links and
wire-story group labels are kept in the evaluator. These replays isolate the
selector. They cannot measure live reader satisfaction, personalized ordering,
the effect of publisher variety, or every filter in the database query.

- **Wikinews** tests discovery of background reading. The
  [editorial guide](https://en.wikinews.org/wiki/Wikinews:Style_guide#Related_news_section)
  describes how contributors link earlier articles covering the same event.
  The preparer extracts dated, published pages, up to 480 characters of opening
  prose, and explicit Wikinews citations in related sections. Markup cleanup is
  approximate. Use all pages with at least one resolved citation in the split as
  queries. Search up to 384 different-headline articles in the previous 45 days.
  Exclude same-day candidates because their order is unknown. A source link
  outside this pool still counts as a miss. Use stories before 2013 for
  development and later stories for testing. No links cross the split.
- **HEADLINES** measures recovery of a different headline for the same wire
  story. Generate deterministic IDs from date, state and headline. Sample one
  query per eligible group in ID order, up to 2,500 groups per year. Eligibility
  requires a differently worded headline within seven days. Search up to 384
  neighbors on each side of a query within that window, omitting equivalent
  headlines. Count a miss if the cap removes all correct answers. The selector
  sees distinct story keys because the task is to recognize an unknown copy.
  In a real subscription, known canonical copies are excluded. Use 1983 for
  development and 1980 for testing.

The two controls rank positive word matches by set Jaccard or by BM25 on distinct
terms (`k1 = 1.2`, `b = 0.75`) with a time multiplier of
`0.2 + 0.8 / (1 + days apart)`. The selector also requires headline evidence,
weights the lead less heavily and suppresses weak secondary matches. All three
methods return at most three different headlines.

## Results with selector 038a17f6

These test splits were opened after the selection rules were fixed. There were
249 Wikinews queries and 2,500 HEADLINES queries. At least one labeled candidate
was available for 61.4% and 97.8%, respectively. The table includes all queries.

| Collection | Method     | Coverage | First hit | Hit in top 3 | MRR@3 | Labeled share of returned links |
| ---------- | ---------- | -------: | --------: | -----------: | ----: | ------------------------------: |
| Wikinews   | Jaccard    |   100.0% |     41.8% |        51.8% | 0.463 |                           19.8% |
| Wikinews   | Timed BM25 |   100.0% |     43.0% |        53.0% | 0.475 |                           20.3% |
| Wikinews   | Reader     |    63.9% |     37.8% |        41.4% | 0.395 |                           48.1% |
| HEADLINES  | Jaccard    |    97.5% |     47.5% |        63.1% | 0.544 |                           37.3% |
| HEADLINES  | Timed BM25 |    97.5% |     55.6% |        72.0% | 0.627 |                           44.9% |
| HEADLINES  | Reader     |    85.4% |     51.8% |        61.4% | 0.561 |                           53.3% |

Coverage is the fraction of queries with at least one suggestion. First hit and
hit in top three count empty lists as misses. Mean reciprocal rank (MRR@3) gives
one point for a first-position hit, half for second, one third for third and
zero for a miss. The last column divides labeled matches by the number of links
actually shown. Editorial lists are incomplete, so an unlabeled story can still
be useful.

The reader returned a higher proportion of labeled links but found fewer answers
overall than timed BM25. On the same 159 Wikinews queries where the reader
suggested something, its first-hit rate was 59.1% versus 57.2% for timed BM25.
On the corresponding 2,134 HEADLINES queries the rates were 60.7% and 61.2%.
Those subsets are selected by the reader and should be interpreted alongside
coverage. These are descriptive results from two specific archives.

## Reproduce the comparison

Keep data outside the repository. The tests require no network access and run
only synthetic checks by default. Supply a fresh test-only `APP_SECRET`.
The preparer verifies the original compressed dump before reading XML and
creates a new file without overwriting an existing one.

1. Obtain the [English Wikinews archive from 1 December 2026](https://dumps.wikimedia.org/enwikinews/20261201/enwikinews-20261201-pages-articles.xml.bz2).
   Wikimedia periodically rotates its dumps. Use this exact archive for this run.
   Text and editorial links are credited to Wikinews contributors under the
   [Wikinews publication terms](https://en.wikinews.org/wiki/Wikinews:Copyright)
   for the original dates, including public domain, [CC BY 2.5](https://creativecommons.org/licenses/by/2.5/)
   and [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
2. Obtain `1980_headlines.json` or `1983_headlines.json` from the pinned
   [HEADLINES release](https://huggingface.co/datasets/dell-research-harvard/headlines-semantic-similarity/tree/bbfbc8798150e65da7145653d8e73d33d5ca0a5d)
   by [Emily Silcock, Abhishek Arora and Melissa Dell](https://arxiv.org/abs/2306.17810),
   licensed under [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/).
   The replay verifies each file's SHA-256.

```sh
export APP_SECRET="$(openssl rand -hex 32)"
DATA=/path/to/private/directory
python scripts/prepare_wikinews.py \
  "$DATA/enwikinews-20261201-pages-articles.xml.bz2" \
  "$DATA/wiki-test.json" --split test
WIKINEWS_DATASET="$DATA/wiki-test.json" \
  npx vitest run --silent=false src/lib/server/related-reading-replay.test.ts
HEADLINES_DATASET="$DATA/1980_headlines.json" HEADLINES_SPLIT=test \
  npx vitest run --silent=false src/lib/server/related-reading-replay.test.ts
```

Use `--split dev` with a new output path or `HEADLINES_SPLIT=dev` with the 1983
file to develop alternatives. The output separates all queries, queries with an
available target and queries where the reader returned a result.
