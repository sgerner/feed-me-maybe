# Replaying article rankings

The [Informfully IDEA study](https://github.com/Informfully/Datasets) supplies daily news lists and
recorded reading behavior across multiple readers. Use it to compare changes to local ranking without
accessing a live library, using model credentials or sending events to a provider. The dataset is
optional. CI runs synthetic cases that cover the replay protocol.

## Running the comparison

With the repository's development dependencies installed, put the study outside the project.
Use the pinned revision to reproduce the same candidate lists and events.

```bash
study=$(mktemp -d)
git clone https://github.com/Informfully/Datasets.git "$study"
git -C "$study" checkout --detach 9a71a3e439daf3e0efc933b1927907235afa0575
export APP_SECRET="$(openssl rand -hex 32)"
IDEA_DATASET="$study/IDEA/dataset" IDEA_SPLIT=dev \
  npx vitest run --silent=false --reporter=verbose src/lib/server/ranking-replay.test.ts
```

Use `dev` to compare approaches. Reserve `IDEA_SPLIT=test` for a decision on a finished change.
The split is by reader. SHA-256 of the reader ID assigns first bytes below 64 to development
and the rest to the holdout. Within both groups each reader starts with an empty in-memory
SQLite library. A reader's earlier actions can teach the ranker about that reader alone.
The test rolls back the entire library between readers and prints only aggregate results.
Remove the temporary clone after the comparison.

## What the replay measures

- Group `recommendations.json` by reader and day. Use the last creation time in that batch as
  the decision time. Deduplicate article IDs and omit previously offered articles.
- Use the title, lead, author, primary category, outlet and publication time in `articles.json`.
  Treat the outlet as the feed. Clamp future publication dates to the decision time and hash
  article IDs to break ties independently of input order. The model never sees the study's
  display position, prediction, promotion status, demographic data or survey answers.
- Compare newest-first and the application's local heuristic, freshness and per-feed diversity
  SQL on identical candidates. Include days with at least five new candidates and an open on
  an earlier day. This tests personalization given a candidate list. It omits retrieval,
  auto-hiding, canonical URL grouping and remote scores.
- After ranking, replay the first open per story from `interactions.json`, in time order, using
  the application's preference updates. End the observation window at the next list or 24 hours,
  whichever comes first. Unopened articles supply no negative feedback.
- An engaged read requires at least half the article scrolled and 30 seconds to 30 minutes of
  recorded activity. Exclude cumulative engagement updated outside the observation window.
  Engagement is an evaluation outcome only.
- Report binary normalized discounted cumulative gain (nDCG) at the indicated cutoff for opens
  and engaged reads. A value of 1 puts all available positives first, up to the cutoff.
  Skip days with no qualifying positives for that metric. Average days within a reader,
  then readers equally. `sources@5` counts distinct outlets in the first five slots.
  The unpromoted slices remove experimentally promoted articles from each returned list
  before measuring the remaining order.

The original display order influenced what people opened. Removing promoted stories is a
sensitivity check and cannot correct for position bias or unobserved exposure. This is a
short UK news study. Treat improvements as offline evidence and check other signals, languages,
sparse histories, latency and undo behavior separately.

See [Heitz et al., IDEA](https://ceur-ws.org/Vol-3898/paper1.pdf) for the dataset and
[Mattis et al., Nudges for News Recommenders](https://doi.org/10.1093/joc/jqaf019)
for the field experiment.
