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

### Optional reader ratings and bookmarks

Use the same pinned study and split to measure interest after opening. In the same
shell, prepare only the selected readers with Python 3.12 or later. The script
verifies the three CSV files and refuses to overwrite an existing output.

```bash
umask 077
split=dev
labels="$study/feedback-$split.json"
python3 -B scripts/prepare_idea_feedback.py "$study/IDEA/dataset" "$labels" --split "$split"
IDEA_FEEDBACK="$labels" IDEA_DATASET="$study/IDEA/dataset" IDEA_SPLIT="$split" \
  npx vitest run --silent=false --reporter=verbose src/lib/server/ranking-replay.test.ts
```

The output uses hashed identifiers and still groups actions by reader. Keep
it private and delete it with the temporary study. By default these labels
are for evaluation only and the ranker learns from earlier opens.

- `interesting@5` measures nDCG for articles rated interesting **after** a
  recorded open. Use question 1 in the [codebook](https://github.com/Informfully/Datasets/blob/9a71a3e439daf3e0efc933b1927907235afa0575/IDEA/Codebook.pdf#page=7).
  Exclude answers about ease of understanding and conflicting interest ratings.
- `marked@5` uses bookmarks and favourites. A reader can bookmark before opening.
  Both top-five measures reflect what people encountered and chose to act on.
- `ratedConcordance` compares only explicitly rated, opened articles in lists with
  both positive and negative interest answers. Give half credit for equal scores
  and average pairs within a list. Unrated articles supply no negative labels.
  This measure is conditional on reading and rating, so its sample can be small.

Count actions on new candidates during the same observation window as opens.
Drop a label if withdrawn before the window ends. A withdrawal in a later window
cannot alter a past outcome. Ignore actions withdrawn in the same second.

### Testing earlier feedback and reading depth

Keep the same split and candidates while varying the history available before each list.
After preparing the feedback file, run the four histories separately.

```bash
for prior in opens progress feedback all; do
  IDEA_HISTORY="$prior" IDEA_FEEDBACK="$labels" IDEA_DATASET="$study/IDEA/dataset" \
    IDEA_SPLIT="$split" npx vitest run --silent=false --reporter=verbose \
    src/lib/server/ranking-replay.test.ts
done
```

- `opens` is the default. Every history uses the first eligible open per new story.
- `progress` adds a checkpoint only when the cumulative scroll ratio was last updated
  between that open and the end of its observation window. Never backdate later progress.
- `feedback` adds earlier interest answers as likes or dislikes, favourites as likes
  and bookmarks as saves. These mappings approximate the application controls.
  Require a prior open for an interest answer. Use each active action type once.
  Skip opposing active votes. A rejection suspends the open and save for training.
- `all` combines progress and feedback. Both feedback modes require `IDEA_FEEDBACK`.

Only actions on newly offered stories in earlier observation windows can train the next
list. Rebuild the active training history in time order at each cutoff in the feedback
modes. Exclude actions created at the cutoff and remove withdrawals through that time.
This allows a withdrawn rejection to release earlier actions without changing past lists.
The report compares the local rankers within the selected history. Comparing different
history runs is an observational diagnostic. Current list outcomes always stay out of
its ranking.

## What the replay measures

- Group `recommendations.json` by reader and day. Use the last creation time in that batch as
  the decision time. Deduplicate article IDs and omit previously offered articles.
- Use the title, lead, author, primary category, outlet and publication time in `articles.json`.
  Treat the outlet as the feed. Clamp future publication dates to the decision time and hash
  article IDs to break ties independently of input order. The model never sees the study's
  display position, prediction, promotion status, demographic data or survey answers.
- Compare newest-first, the previous local ranker (`baseline`) and the full local ranker
  (`ranked`). Both use the same SQL for freshness and per-feed diversity on identical
  candidates. The baseline disables only the recent reading interest adjustment.
  Include days with at least five new candidates and an open on an earlier day. This tests personalization given a candidate list. It omits retrieval,
  auto-hiding, canonical URL grouping and remote scores.
- After ranking, replay the first open per story from `interactions.json`, in time order, using
  the application's preference updates. End the observation window at the next list or 24 hours,
  whichever comes first. Unopened articles supply no negative feedback.
- An engaged read requires at least half the article scrolled and 30 seconds to 30 minutes of
  recorded activity. Exclude cumulative engagement updated outside the observation window.
  Duration and the composite engagement outcome are never used for training.
- Report binary normalized discounted cumulative gain (nDCG) at the indicated cutoff for opens
  and engaged reads. A value of 1 puts all available positives first, up to the cutoff.
  Skip days with no qualifying positives for that metric. Average days within a reader,
  then readers equally. `sources@5` counts distinct outlets in the first five slots.
  The unpromoted slices remove experimentally promoted articles from each returned list
  before measuring the remaining order.

### Comparing readers

The difference column subtracts each reader's baseline from that reader's full-model
mean. The 95% interval is the percentile range of 2,000 deterministic bootstrap samples
of readers, resampling their days together. Report the distinct outlet count alongside
ranking quality to identify tradeoffs.

A second diagnostic checks whether the model distinguishes two readers faced with the
same choice. Match article pairs on day, both IDs and both original positions, using
the position field described in the [IDEA codebook](https://github.com/Informfully/Datasets/blob/9a71a3e439daf3e0efc933b1927907235afa0575/IDEA/Codebook.pdf).
Omit articles with ambiguous display positions from this diagnostic. Include only
cases with one positive. Require opposite choices across readers.
Average accuracy equally over those two directions, weighted by the smaller direction
count (`matched`). An order identical for all readers gets 50%. Pairs share readers
and articles, so that count is not an independent sample size.

The original display order influenced what people opened. Removing promoted stories is a
sensitivity check and cannot correct for position bias or unobserved exposure. This is a
short UK news study. Treat improvements as offline evidence and check other signals, languages,
sparse histories, latency and undo behavior separately.

See [Heitz et al., IDEA](https://ceur-ws.org/Vol-3898/paper1.pdf) for the dataset and
[Mattis et al., Nudges for News Recommenders](https://doi.org/10.1093/joc/jqaf019)
for the field experiment.

## How feedback transfers to another article

A liked article can share an author, several overlapping phrases and a
category with the next article. Those matches often come from the same
action. Keep the first three positive points of the net preference adjustment.
For an excess of `x` points above three, add `3x / (3 + x)`. Stronger matches
still rank higher, with less than six points in total from this adjustment.
Negative adjustments, direct actions on the article, stored preferences and
the evidence used for automatic hiding keep their existing scales.

## Recent reading interests

For ranking, compare terms in a reader's deliberate choices with their prevalence
in the reader's own subscription catalog. The profile is local to the scoring
operation. It adds at most six points to the heuristic before the existing blend
and diversity penalty. It cannot trigger hiding or create provider-bound
preference entries.

- Score up to 320 active manual events over 90 days. Look through at most 640 recent
  actions to skip inactive evidence and reserve up to 64 slots for saves, likes,
  boosts, hides and dislikes when opens would crowd them out. An event outside this
  scan can still contribute to persistent preferences. Require at least three distinct
  positive stories. Collapse repeat interactions, prefer explicit positive feedback,
  and let active dismissals cancel support. Skip automatic events, bulk read markers,
  undone or reset evidence, and events affected by a forgotten preference.
  Deleting a preference excludes earlier choices on matching stories from this
  profile, including delta-free opens. An opaque exclusion ID supports restore.
  Permanent deletion keeps the exclusion. New choices can teach the term again.
- Use a 45-day half-life. An open starts with weight 1. A save, like, boost
  or qualifying read to at least three quarters of the article gives a story
  weight 1.3. These signals never stack in the recent profile. A checkpoint
  must follow an eligible open. Missing progress has no penalty.
- Estimate term prevalence from a bounded sample of recent articles available
  by the most recent positive choice, including the acted-on articles. Count
  a term once per story. A title match has more weight than a lead match.
- Subtract the support expected from the reader's overall selection rate. Shrink
  rare matches and ignore ubiquitous terms. Only above-expected support can boost
  a candidate. A story cannot boost itself.
- If a publisher changes the URL, withhold this bonus for an exact match to a
  previously chosen headline and the first 600 characters of its lead. Compare
  visible text across sources, ignoring case and spacing. Require a headline
  and at least five distinct terms outside category tags, so short recurring
  headings still qualify for a bonus. A changed number, different wording or
  updated lead can still earn it. This check neither hides nor merges articles.

Local database tests cover reset, withdrawals and score parity alongside the study replay.

## DeskDrop workplace reading

Contains information from Gabriel Moreira's [CI&T DeskDrop dataset][data], available under
the [Open Database License][odbl]. The [dataset metadata][meta] also lists the
[Database Contents License][dbcl]. Keep the archive and generated data outside the
repository. This project provides the transformation code and aggregate results.

Download the [v5 ZIP][zip] as `deskdrop-v5.zip` into a private directory. With Python
3.12 or newer, replace the example directory below with the path to that directory.
The preparation script checks the archive SHA-256 and refuses to replace existing output.

```bash
umask 077
study=/path/to/private/directory
split=dev
python3 -B scripts/prepare_deskdrop.py "$study/deskdrop-v5.zip" "$study/$split.json" --split "$split"
export APP_SECRET="$(openssl rand -hex 32)"
for history in views views+feedback catalog catalog+feedback; do
  DESKDROP_DATASET="$study/$split.json" DESKDROP_HISTORY="$history" \
    npx vitest run --silent=false --reporter=verbose src/lib/server/deskdrop-replay.test.ts
done
```

Prepare a new file if you used the earlier views-only format. Use `dev` (the default)
for development and reserve `test` for a finished comparison. As in IDEA, the first
byte of SHA-256 of the reader ID assigns values below 64 to development and the rest
to evaluation. Each reader belongs to one split. The original result below used
**all 275 eligible readers** before this split existed. To reproduce it, prepare with
`--split all` and run with `DESKDROP_HISTORY=legacy`. This replays only first views and
keeps previously viewed stories and their opens after withdrawal, as the original replay
did. Both groups contributed to the published aggregate, so future test results cannot
count as wholly independent evidence.

DeskDrop has views and explicit feedback, with no impression list. Among stories a
reader **viewed**, how often does the ranker put a later like or bookmark above a story
with neither action? This is a conditional preference check. It cannot measure recall
of unread stories or establish causal lift. All four history modes score the same sessions
and candidates in a separate in-memory library per reader.

- Use the first event per reader and session as its cutoff. Replay only actions strictly
  before that cutoff, even across overlapping sessions. Exclude self-shares, missing
  stories and interactions outside the lifetime of a share. Break simultaneous actions
  by archive order.
- Require five distinct earlier views. Compare first views of stories shared before
  the session. A positive requires a like or bookmark later than the view in that same
  session. Use sessions with both kinds of outcome. Ignore comments and follows.
- Use share time for publication, hostname for source, title and up to 300 characters
  of text after removing links and normalizing whitespace. Hash article IDs. The prepared
  data omits reader and session IDs, profile details, URL columns and device information.
  Treat the output as private because it still groups reading histories.
- Hide candidate view times, actions and order from the ranker. Both `views` (the
  default) and `catalog` replay only first views. In `views`, the catalog consists
  of past views, with candidates added temporarily for scoring. In `catalog`, add
  stories at share time strictly before each cutoff. The shared catalog approximates
  availability. Actual exposure is unknown.
- In all four comparison modes, remove withdrawn stories and their interaction rows
  at or before the cutoff. Previously learned weights persist.
- Append `+feedback` to either mode to replay the first LIKE as `thumbs_up` and first
  BOOKMARK as `save` per story at their actual timestamps. Each requires a strictly
  earlier eligible view, which may be in another session. Compare modes that differ
  in one setting to separate the effects of feedback and catalog history.
- Compare positive and other viewed stories within a session, giving half credit for
  equal scores. Average the pairs within each session, then sessions per reader,
  then readers equally. Use the same paired bootstrap as IDEA.

## First-list ratings in Portuguese

[NewsREC v1](https://doi.org/10.5281/zenodo.4604008) by Gabriel Machado Lunardi
and José Palazzo Moreira de Oliveira is available under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
See [Lunardi et al.](https://doi.org/10.1016/j.asoc.2020.106771) for the study design.
Its election coverage includes false stories. A vote records a reader's preference.
It says nothing about whether an article is accurate. This test measures how well
the ranker orders a reader's opposite ratings on new headlines after initial feedback.

Download the original `news.csv`, `ratings.csv`, `news_ratings.csv` and `recLists.csv`
from [the archive](https://zenodo.org/records/4604008) into a private directory outside
this repository. The command verifies all four checksums, selects the reader split as
in IDEA, normalizes headline spacing and hashes article IDs. It omits reader IDs, article
bodies and demographics. Keep the derived histories private too. Use a new output path
for each split.

```bash
umask 077
study=/path/to/private/directory
split=dev
python3 -B scripts/prepare_newsrec.py "$study" "$study/$split.json" --split "$split"
export APP_SECRET="$(openssl rand -hex 32)"
NEWSREC_DATASET="$study/$split.json" \
  npx vitest run --silent=false --reporter=verbose src/lib/server/newsrec-replay.test.ts
```

- Use only the first recorded generation time per reader. Accept a single 20-item
  list or a 20-item diversified list contained in its 100-item input pool. Exclude
  ambiguous batches and never score the unseen pool as impressions.
- Train on the reader's unambiguous earlier +1 and −1 votes as likes and dislikes.
  Require at least one prior vote and all 20 headlines to be new to that history.
  Ignore the generation millisecond. End evaluation at the next generation or after
  24 hours, whichever is earlier. Drop zeros and conflicting votes on the same story
  within a window. Resolve the training and outcome windows independently.
- Score the original headline (`titulo_original`) using the local heuristic. The study
  lacks article publication times, so compare scores before freshness and outlet
  penalties. No source, recommendation policy, predicted score, veracity label or
  current-list vote enters the scorer.
- Use only readers with both positive and negative votes on this list. For each reader,
  count the fraction of positive versus negative pairs ordered correctly, giving half
  credit to ties. Unrated headlines have no outcome. Average readers equally. Report
  the same reader bootstrap against preference memory alone and against 0.5.
- This is a narrow test of explicit feedback transfer. The original recommendation
  policies influenced exposure, and most activity occurred in short sessions. These
  data cannot establish long-term effects, factual quality or live engagement.

## Calibration and transfer checks

For the calibration at `b4f99ee7`, replay the same lists, clock and prior activity
with `IDEA_HISTORY=all` and `IDEA_SPLIT=test`. The comparison below uses
`3c0ac507` with and without its recent-interest bonus. The last column compares
the calibrated model with the previous model **including** its bonus. The
intervals use 2,000 paired reader resamples. These readers had already been
used for the earlier evaluation. Treat this as a repeat check.

| IDEA outcome       | Readers | Prior without bonus | Prior with bonus | Calibrated | Calibration change (95% interval) |
| ------------------ | ------: | ------------------: | ---------------: | ---------: | --------------------------------: |
| Open nDCG@5        |     438 |             0.27270 |          0.30996 |    0.32154 |     +0.01158 (0.00747 to 0.01587) |
| Engaged nDCG@5     |     422 |             0.20494 |          0.23379 |    0.25008 |     +0.01629 (0.01130 to 0.02099) |
| Interesting nDCG@5 |     323 |             0.20020 |          0.23013 |    0.24155 |     +0.01142 (0.00203 to 0.01996) |
| Outlets@5          |     462 |             4.35239 |          4.18378 |    4.35564 |     +0.17186 (0.15542 to 0.18909) |

With promoted items excluded, calibration improved open and engaged nDCG@5 by
0.00772 and 0.01153. Outlet variety depended on the available history. With
only opens, the calibrated ranker averaged 4.64 outlets versus 4.91 for the
older model without the bonus. The replay omits external scores and cannot
establish a live engagement gain.

The DeskDrop test with earlier feedback covered 196 readers and 847 sessions.
The calibration change in concordance was +0.00104 (−0.00443 to +0.00665) with
the catalog and −0.00143 (−0.01828 to +0.01789) with viewed items only.
On the separate NewsREC test using `038a17f6`, 102 of 138 readers had opposite
votes to compare. Concordance was 0.55108 versus 0.56898 for preference memory
alone, a difference of −0.01790 (−0.04605 to +0.01161). Neither study shows
a clear improvement over its baseline.

## Initial results for the recent interest adjustment

These comparisons used the scoring code in `12841cd2`. Each baseline disables only
the local interest adjustment. The intervals resample readers. Other libraries,
different display policies and later versions may give different results.

| Study and metric              | Readers | Lists or sessions | Baseline | With interests |    Difference (95% interval) |
| ----------------------------- | ------: | ----------------: | -------: | -------------: | ---------------------------: |
| IDEA test, open nDCG@5        |     438 |             3,658 |   0.2496 |         0.3116 |   +0.0619 (0.0525 to 0.0719) |
| IDEA test, engaged nDCG@5     |     422 |             3,198 |   0.1766 |         0.2333 |   +0.0567 (0.0445 to 0.0695) |
| IDEA test, outlets@5          |     462 |             5,504 |   4.9129 |         4.6165 | −0.2964 (−0.3159 to −0.2765) |
| DeskDrop v5, pair concordance |     275 |             1,063 |   0.5439 |         0.5576 |  +0.0137 (−0.0282 to 0.0545) |

The news replay improved top-five relevance at the cost of some outlet diversity.
Excluding promoted items left positive differences for both opens (+0.0482) and engaged
reads (+0.0405). For matched article pairs with opposite choices, balanced open accuracy
moved from 52.6% to 54.8%. The workplace sample had 3,408 candidates with 1,384 positives.
Its estimate is too uncertain to conclude the ranker improved workplace recommendations.

[data]: https://www.kaggle.com/datasets/gspmoreira/articles-sharing-reading-from-cit-deskdrop
[meta]: https://www.kaggle.com/api/v1/datasets/view/gspmoreira/articles-sharing-reading-from-cit-deskdrop
[zip]: https://www.kaggle.com/api/v1/datasets/download/gspmoreira/articles-sharing-reading-from-cit-deskdrop?datasetVersionNumber=5
[odbl]: https://opendatacommons.org/licenses/odbl/1-0/
[dbcl]: https://opendatacommons.org/licenses/dbcl/1-0/
