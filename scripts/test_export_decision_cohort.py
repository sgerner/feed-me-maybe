#!/usr/bin/env python3
"""Focused regression tests for temporal cohort export and evaluator metrics."""

from __future__ import annotations

import email.utils
import importlib.util
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from argparse import Namespace
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol
from unittest import mock


class ExporterModule(Protocol):
    HALF_LIFE_MS: int

    def export_cohort(self, args: Namespace) -> dict[str, Any]: ...

    def validate_schema(self, connection: sqlite3.Connection) -> dict[str, set[str]]: ...

    def interaction_features(
        self, connection: sqlite3.Connection, tables: dict[str, set[str]], cutoff_ms: int
    ) -> list[sqlite3.Row]: ...

    def temporal_profile(
        self, events: list[sqlite3.Row], candidate_id: str, cutoff_ms: int
    ) -> tuple[dict[str, Any], int, int]: ...

    def iso_timestamp(self, epoch_ms: int | float | None) -> str | None: ...

    def open_readonly(self, path: Path, immutable: bool = False) -> sqlite3.Connection: ...

    def parse_authors(self, raw_author: str) -> list[str]: ...

    def tokenize(self, text: str) -> list[str]: ...

    def detect_content_type(self, title: str, summary: str, content: str) -> str: ...

    def parse_timestamp(self, value: str) -> int: ...


class ImageEvaluatorModule(Protocol):
    TEXT_ONLY_QUESTION_NAMES: tuple[str, ...]

    def retry_at_from_header(
        self, value: str | None, *, now_ms: int | None = None
    ) -> int | None: ...

    def compute_rate_limit_delay_ms(
        self,
        attempt: int,
        retry_at_ms: int | None,
        *,
        now_ms: int,
        base_ms: int = ...,
        max_ms: int = ...,
    ) -> int: ...

    def api_call(
        self,
        *,
        api_key: str,
        state: Any,
        questions: dict[str, Any],
        question_names: tuple[str, ...],
        image: tuple[bytes, str, str] | None,
        backoff_base_ms: int | None = None,
        backoff_max_ms: int | None = None,
        max_retries: int | None = None,
        sleep_fn: Callable[[float], None] = ...,
        now_ms_fn: Callable[[], int] | None = None,
        connection_factory: Callable[[], Any] | None = None,
        retry_state: dict[str, int | None] | None = None,
    ) -> dict[str, Any]: ...

    def jsonl_records(self, path: Path) -> list[dict[str, Any]]: ...

    def run(
        self,
        argv: list[str] | None = None,
        *,
        sleep_fn: Callable[[float], None] = ...,
        now_ms_fn: Callable[[], int] | None = None,
        connection_factory: Callable[[], Any] | None = None,
        image_fetcher: Callable[[Any], tuple[bytes, str, str]] = ...,
    ) -> int: ...


ROOT = Path(__file__).resolve().parents[1]
EXPORTER_PATH = ROOT / "scripts" / "export-decision-cohort.py"
EVALUATOR_PATH = ROOT / "scripts" / "evaluate-decisions.ts"
BATCH_EVALUATOR_PATH = ROOT / "scripts" / "evaluate-decision-batches.ts"
IMAGE_EVALUATOR_PATH = ROOT / "scripts" / "evaluate-decision-images.py"
SPEC = importlib.util.spec_from_file_location("export_decision_cohort", EXPORTER_PATH)
assert SPEC and SPEC.loader
_exporter_module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(_exporter_module)
exporter: ExporterModule = _exporter_module

IMAGE_SPEC = importlib.util.spec_from_file_location(
    "evaluate_decision_images", IMAGE_EVALUATOR_PATH
)
assert IMAGE_SPEC and IMAGE_SPEC.loader
_image_evaluator_module = importlib.util.module_from_spec(IMAGE_SPEC)
IMAGE_SPEC.loader.exec_module(_image_evaluator_module)
image_evaluator: ImageEvaluatorModule = _image_evaluator_module


class TitleFeaturesTests(unittest.TestCase):
    def test_technical_and_international_terms(self) -> None:
        self.assertEqual(
            exporter.tokenize("C++ Ｃ＃ F# .NET Node.js AI go 42 the"),
            ["c_plus_plus", "c_sharp", "f_sharp", "dotnet", "nodejs", "ai"],
        )
        self.assertEqual(
            exporter.tokenize("東京大学 अवकाश κόσμος Cafe\u0301"),
            ["東京", "京大", "大学", "अवकाश", "κόσμος", "café"],
        )
        self.assertEqual(exporter.tokenize("x" * 4096 + " C++"), [])
        self.assertEqual(exporter.tokenize("x" * 100 + " Rust"), ["rust"])
        self.assertEqual(
            exporter.tokenize("東京AIニュース速報"),
            ["東京", "ai", "ニュ", "ュー", "ース", "ス速", "速報"],
        )

    def test_editorial_format_labels(self) -> None:
        cases = [
            ("Weather service issues alert", "", "Watch the weather before setting out.", "news"),
            ("Apple Watch sales rise", "Market update", "", "news"),
            ("Video-game developers unite", "", "", "news"),
            ("Video games gain ground", "", "Audio quality also improved.", "news"),
            ("Lakeside homes", "", "The stream runs through town.", "news"),
            ("New ozone regulations", "", "The rules are under review.", "news"),
            ("Apple Watch: New colors", "", "", "news"),
            ("The history of podcast advertising", "", "", "news"),
            ("A painful episode for lenders", "", "", "news"),
            ("Gaming update", "A preview of the fall schedule", "", "news"),
            ("<b>Watch:</b> Otters at play", "", "", "video"),
            ("Watch live: Parliament reconvenes", "", "", "video"),
            ("[Video] Deep ocean discoveries", "", "", "video"),
            ("The rescue (VIDEO)", "", "", "video"),
            ("The daily show", "<p>Podcast: Volcano season</p>", "", "podcast"),
            ("Episode #42 — Satellites", "", "", "podcast"),
            ("<b>Review</b>: The new sofa", "", "", "review"),
            ("Hands-on with the newest tablet", "", "", "review"),
            ("Podcast: Audio archives", "Video: Additional clips", "", "podcast"),
            ("Review: Apple Watch", "Podcast: A conversation", "", "review"),
            ("Obituary: Ava", "Video: A tribute", "", "obituary"),
        ]
        for title, summary, content, expected in cases:
            with self.subTest(title=title):
                self.assertEqual(exporter.detect_content_type(title, summary, content), expected)

    def test_ignores_html_attributes_and_script_text(self) -> None:
        self.assertEqual(
            exporter.detect_content_type(
                '<span class="podcast">Geology</span>',
                '<a href="/video">Details</a>',
                "<script>obituary</script><p>A field guide to minerals</p>",
            ),
            "tutorial",
        )


class TemporalExportTests(unittest.TestCase):
    cutoff = exporter.parse_timestamp("2026-09-22T00:00:00Z")
    as_of = exporter.parse_timestamp("2026-10-13T03:05:00Z")

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.temp.name) / "fixture.sqlite"
        self.connection = sqlite3.connect(self.db_path)
        self.connection.execute("PRAGMA journal_mode = WAL")
        self.connection.executescript(
            """
            CREATE TABLE feeds (
              id TEXT PRIMARY KEY, title TEXT, url TEXT, category TEXT
            );
            CREATE TABLE articles (
              id TEXT PRIMARY KEY, feed_id TEXT NOT NULL, url TEXT,
              image_url TEXT, title TEXT, author TEXT, summary TEXT,
              content TEXT, categories TEXT, published_at INTEGER,
              fetched_at INTEGER, heuristic_score REAL, combined_score REAL,
              jev_score REAL, hidden INTEGER DEFAULT 0, rejected INTEGER DEFAULT 0
            );
            CREATE TABLE user_interactions (
              id TEXT PRIMARY KEY, article_id TEXT NOT NULL,
              interaction_type TEXT NOT NULL, timestamp INTEGER NOT NULL,
              metadata TEXT
            );
            CREATE TABLE article_ai_metadata (
              id TEXT PRIMARY KEY, article_id TEXT UNIQUE, summary TEXT,
              topics TEXT, entities TEXT, content_type TEXT,
              ai_relevance_score REAL, quality_score REAL, novelty_score REAL,
              signals TEXT, processed_at INTEGER, analysis_status TEXT DEFAULT 'ready'
            );
            CREATE TABLE user_preference_memory (
              id TEXT PRIMARY KEY, type TEXT, label TEXT, polarity TEXT,
              strength REAL, evidence_count INTEGER, last_reinforced INTEGER
            );
            """
        )
        self.connection.execute(
            "INSERT INTO feeds VALUES (?, ?, ?, ?)",
            ("feed", "Example Wire", "https://example.test/feed", "technology"),
        )
        self._article("history-early", self.cutoff - 10_000, "History early")
        self._article("history-early-2", self.cutoff - 9_500, "History early two")
        self._article("history-late-ai", self.cutoff - 9_000, "History late metadata")
        self._article("history-postcutoff", self.cutoff - 8_000, "History post cutoff")
        self._article("new-open", self.cutoff + 10_000, "New candidate", summary="raw open summary")
        self._article(
            "new-down-late-ai",
            self.cutoff + 20_000,
            "Late AI candidate",
            summary="raw fallback summary",
        )
        self._article("new-mixed", self.cutoff + 30_000, "Mixed candidate")

        early_open = self.cutoff - 7_000
        late_open = self.cutoff - 6_000
        self._interaction("history-early", "open", early_open)
        self._interaction("history-early-2", "open", early_open + 1)
        self._interaction("history-late-ai", "open", late_open)
        self._interaction("history-postcutoff", "open", self.cutoff + 5_000)
        self._interaction("new-open", "open", self.cutoff + 100_000)
        self._interaction("new-down-late-ai", "thumbs_down", self.cutoff + 200_000)
        mixed_open = self.cutoff + 300_000
        self._interaction("new-mixed", "open", mixed_open)
        self._interaction("new-mixed", "thumbs_down", mixed_open + 86_400_000)

        self._metadata("history-early", ["pre-cutoff-topic"], "early summary", early_open - 1)
        self._metadata("history-early-2", ["pre-cutoff-topic"], "early summary two", early_open)
        # This metadata is available by the profile cutoff, but did not exist
        # when the earlier interaction updated preference memory.
        self._metadata(
            "history-late-ai", ["processed-too-late"], "late history summary", late_open + 1
        )
        self._metadata("history-postcutoff", ["post-cutoff-topic"], "post cutoff", self.cutoff + 1)
        self._metadata("new-open", ["candidate-allowed"], "candidate summary", self.cutoff + 50_000)
        # Candidate metadata after the first label event must not be present in
        # the state sent to the evaluator.
        self._metadata(
            "new-down-late-ai",
            ["candidate-too-late"],
            "late candidate summary",
            self.cutoff + 200_001,
        )
        self._metadata("new-mixed", ["mixed-candidate-topic"], "mixed summary", mixed_open - 1)
        self.connection.commit()

    def tearDown(self) -> None:
        self.connection.close()
        self.temp.cleanup()

    def _article(
        self,
        article_id: str,
        fetched_at: int,
        title: str,
        *,
        summary: str = "summary",
    ) -> None:
        self.connection.execute(
            """INSERT INTO articles
               (id, feed_id, url, image_url, title, author, summary, content,
                categories, published_at, fetched_at, heuristic_score,
                combined_score, jev_score)
               VALUES (?, 'feed', ?, ?, ?, 'Test Author', ?, 'article content',
                       '[\"science\"]', ?, ?, 55, 61, 0.63)""",
            (
                article_id,
                f"https://example.test/{article_id}",
                f"https://example.test/{article_id}.jpg",
                title,
                summary,
                fetched_at - 3_600_000,
                fetched_at,
            ),
        )

    def _interaction(self, article_id: str, kind: str, timestamp: int) -> None:
        self.connection.execute(
            "INSERT INTO user_interactions VALUES (?, ?, ?, ?, '{}')",
            (f"{article_id}-{kind}-{timestamp}", article_id, kind, timestamp),
        )

    def _metadata(
        self, article_id: str, topics: list[str], summary: str, processed_at: int
    ) -> None:
        self.connection.execute(
            """INSERT INTO article_ai_metadata
               (id, article_id, summary, topics, entities, content_type,
                ai_relevance_score, quality_score, novelty_score, signals,
                processed_at)
               VALUES (?, ?, ?, ?, '[]', 'news', 0.8, 0.6, 0.4, '[]', ?)""",
            (f"metadata-{article_id}", article_id, summary, json.dumps(topics), processed_at),
        )

    def _export(self) -> dict[str, Any]:
        return exporter.export_cohort(
            Namespace(
                input=str(self.db_path),
                profile="temporal",
                cutoff="2026-09-22T00:00:00Z",
                as_of="2026-10-13T03:05:00Z",
                max_per_label=40,
                current_limit=80,
            )
        )

    def test_temporal_profile_and_candidate_metadata_respect_event_time(self) -> None:
        result = self._export()
        by_id = {row["id"]: row for row in result["rows"]}

        self.assertEqual(set(by_id), {"new-open", "new-down-late-ai", "new-mixed"})
        self.assertEqual(by_id["new-open"]["label"], 1)
        self.assertEqual(by_id["new-down-late-ai"]["label"], 0)
        self.assertEqual(by_id["new-mixed"]["label"], 0)  # any later down overrides an open
        self.assertTrue(by_id["new-mixed"]["labelContext"]["mixedOpenAndDown"])
        self.assertAlmostEqual(by_id["new-open"]["baseline"]["aiComposite"], 0.72)
        self.assertIsNone(by_id["new-down-late-ai"]["baseline"]["aiComposite"])

        profile = by_id["new-open"]["state"]["reader_profile"]
        positive_values = {item["value"] for item in profile["positive_preferences"]}
        negative_values = {item["value"] for item in profile["negative_preferences"]}
        self.assertIn("topic:pre_cutoff_topic", positive_values)
        self.assertNotIn("topic:processedtoolate", positive_values)
        self.assertNotIn("topic:postcutofftopic", positive_values)
        # The later thumbs_down determines the row label, not the frozen
        # pre-cutoff profile that the scorer receives.
        mixed_profile = by_id["new-mixed"]["state"]["reader_profile"]
        mixed_positive_values = {item["value"] for item in mixed_profile["positive_preferences"]}
        mixed_negative_values = {item["value"] for item in mixed_profile["negative_preferences"]}
        self.assertNotIn("topic:mixedcandidatetopic", negative_values)
        self.assertNotIn("topic:mixedcandidatetopic", mixed_positive_values)
        self.assertNotIn("topic:mixedcandidatetopic", mixed_negative_values)

        open_state = by_id["new-open"]["state"]["candidate"]
        self.assertEqual(open_state["topics"], ["candidate-allowed"])
        self.assertEqual(open_state["summary"], "candidate summary")
        late_state = by_id["new-down-late-ai"]["state"]["candidate"]
        self.assertEqual(late_state["topics"], [])
        self.assertEqual(late_state["content_type"], "")
        self.assertEqual(late_state["summary"], "raw fallback summary")

        # Age and metadata are frozen at first action, even when the mixed label
        # includes a later downvote.
        expected_age = round(
            (self.cutoff + 300_000 - (self.cutoff + 30_000 - 3_600_000)) / 3_600_000, 1
        )
        self.assertEqual(by_id["new-mixed"]["state"]["candidate"]["age_hours"], expected_age)
        self.assertNotIn("label", by_id["new-mixed"]["state"])

    def test_baselines_use_only_the_first_manual_label_snapshot(self) -> None:
        first = {"jev": 0.8, "heuristic": 50, "combined": 71}
        later = {"jev": 0.05, "heuristic": 12, "combined": 9}
        self.connection.execute(
            "UPDATE user_interactions SET metadata = ? WHERE article_id = 'new-mixed' "
            "AND interaction_type = 'open'",
            (json.dumps({"ranking_scores": first, "operation_id": "private-operation"}),),
        )
        self.connection.execute(
            "UPDATE user_interactions SET metadata = ? WHERE interaction_type = 'thumbs_down'",
            (json.dumps({"ranking_scores": later}),),
        )
        # Earlier excluded events and a tied later event must not supply the snapshot.
        self.connection.executemany(
            "INSERT INTO user_interactions VALUES (?, 'new-mixed', 'thumbs_down', ?, ?)",
            [
                ("auto", self.cutoff + 40_000, json.dumps({"auto": True, "ranking_scores": later})),
                ("undo", self.cutoff + 50_000, json.dumps({"undone_at": self.as_of})),
                ("tie", self.cutoff + 300_000, json.dumps({"ranking_scores": later})),
            ],
        )
        self.connection.commit()
        result = self._export()
        rows = {row["id"]: row for row in result["rows"]}
        mixed = rows["new-mixed"]
        self.assertEqual(mixed["label"], 0)
        self.assertEqual(mixed["labelContext"]["firstActionType"], "open")
        self.assertEqual(
            mixed["labelContext"]["firstActionAt"], exporter.iso_timestamp(self.cutoff + 300_000)
        )
        self.assertEqual(
            mixed["baseline"],
            {"jevScore": 0.8, "heuristic": 50, "storedCombinedScore": 71, "aiComposite": 0.72},
        )
        self.assertEqual(rows["new-down-late-ai"]["baseline"]["heuristic"], 12)
        self.assertNotIn("private-operation", json.dumps(result))
        self.assertEqual(
            result["provenance"]["baselineScoredRows"],
            {"jevScore": 2, "heuristic": 2, "storedCombinedScore": 2, "aiComposite": 2},
        )

        self.connection.execute(
            "UPDATE articles SET heuristic_score = 99, combined_score = 97, jev_score = 0.98"
        )
        self.connection.commit()
        self.assertEqual(self._export()["rows"], result["rows"])

    def test_missing_scores_never_fall_forward_or_get_filled_from_defaults(self) -> None:
        self.connection.execute(
            "UPDATE user_interactions SET metadata = ? WHERE article_id = 'new-mixed' "
            "AND interaction_type = 'thumbs_down'",
            ('{"ranking_scores":{"jev":0.91,"heuristic":80,"combined":87}}',),
        )
        self.connection.execute(
            "UPDATE article_ai_metadata SET quality_score = NULL WHERE article_id = 'new-mixed'"
        )
        for metadata in (
            None,
            "broken",
            "[]",
            "{}",
            '{"ranking_scores":[]}',
            '{"ranking_scores":{"jev":true,"heuristic":"55","combined":null}}',
            '{"ranking_scores":{"jev":1.1,"heuristic":-1,"combined":101}}',
            '{"ranking_scores":{"combined":0}}',
            '{"ranking_scores":{"jev":1e999,"heuristic":null}}',
        ):
            with self.subTest(metadata=metadata):
                self.connection.execute(
                    "UPDATE user_interactions SET metadata = ? WHERE article_id = 'new-mixed' "
                    "AND interaction_type = 'open'",
                    (metadata,),
                )
                self.connection.commit()
                mixed = next(row for row in self._export()["rows"] if row["id"] == "new-mixed")
                self.assertEqual(mixed["labelContext"]["firstActionType"], "open")
                self.assertEqual(
                    mixed["baseline"],
                    dict.fromkeys(("jevScore", "heuristic", "storedCombinedScore", "aiComposite")),
                )

    def test_automated_events_never_teach_or_label_a_temporal_cohort(self) -> None:
        self._article("automated", self.cutoff + 1000, "No manual feedback")
        self.connection.executemany(
            """INSERT INTO user_interactions VALUES (?, ?, 'thumbs_down', ?, '{"auto":1}')""",
            [
                ("auto-only", "automated", self.cutoff + 2000),
                ("auto-before-open", "new-open", self.cutoff + 20_000),
                ("auto-in-history", "history-early", self.cutoff - 1000),
            ],
        )
        self.connection.execute(
            "UPDATE user_interactions SET metadata = ? WHERE article_id = 'new-open' "
            "AND interaction_type = 'open'",
            ('{"undone_at":0,"auto":false,"ranking_scores":{"jev":0,"combined":100}}',),
        )
        self.connection.commit()
        result = self._export()
        rows = {row["id"]: row for row in result["rows"]}
        self.assertNotIn("automated", rows)
        self.assertEqual(result["provenance"]["selection"]["mixed_open_and_down"], 1)
        self.assertEqual(result["provenance"]["profileInteractionTypeCounts"], {"open": 3})
        self.assertEqual(rows["new-open"]["label"], 1)
        self.assertEqual(
            rows["new-open"]["baseline"],
            {"jevScore": 0, "heuristic": None, "storedCombinedScore": 100, "aiComposite": 0.72},
        )

    def test_ignores_failed_enrichment_auto_hides_and_duplicate_opens(self) -> None:
        self.connection.execute(
            "UPDATE article_ai_metadata SET analysis_status = 'failed' "
            "WHERE article_id = 'new-open'"
        )
        self._interaction("history-early", "open", self.cutoff - 4_000)
        self.connection.execute(
            "INSERT INTO user_interactions VALUES (?, ?, ?, ?, ?)",
            ("auto-hidden", "history-early", "hide", self.cutoff - 3_000, '{"auto":true}'),
        )
        self.connection.commit()

        row = next(row for row in self._export()["rows"] if row["id"] == "new-open")
        self.assertIsNone(row["baseline"]["aiComposite"])
        self.assertEqual(row["state"]["candidate"]["summary"], "raw open summary")
        profile = row["state"]["reader_profile"]
        self.assertEqual(
            profile["preferred_sources"], [{"source": "Example Wire", "interactions": 3}]
        )
        self.assertEqual(profile["avoided_sources"], [])

    def test_current_and_temporal_source_affinity_match_provider_ranking(self) -> None:
        # Mirror the Jev provider fixture at the same snapshot for both export modes.
        self.connection.execute("DELETE FROM user_interactions WHERE timestamp < ?", (self.cutoff,))
        history_at = self.cutoff - 1_000
        for name, wins, losses in (
            ("Firehose", 64, 36),
            ("Steady", 8, 2),
            ("Niche", 5, 0),
            ("C", 1, 0),
            ("B", 1, 0),
            ("A", 1, 0),
        ):
            for feed, positive in ((name, wins), (f"Anti-{name}", losses)):
                self.connection.execute(
                    "INSERT INTO feeds VALUES (?, ?, ?, 'news')",
                    (feed, feed, f"https://example.test/{feed}.xml"),
                )
                for i in range(wins + losses):
                    story = f"{feed}-{i}"
                    self._article(story, history_at - 1, story)
                    self.connection.execute(
                        "UPDATE articles SET feed_id = ? WHERE id = ?", (feed, story)
                    )
                    self._interaction(story, "save" if i < positive else "hide", history_at)

        self._interaction("Niche-0", "read", history_at)
        self._interaction("Niche-0", "thumbs_down", self.cutoff)
        self.connection.executemany(
            "INSERT INTO user_interactions VALUES (?, ?, ?, ?, ?)",
            [
                ("auto-down", "Niche-1", "thumbs_down", history_at, '{"auto":1}'),
                ("auto-up", "Anti-Niche-1", "boost", history_at, '{"auto":true}'),
                ("undone", "Niche-2", "hide", history_at, '{"undone_at":1}'),
                ("reset", "Anti-Niche-2", "thumbs_up", history_at, '{"training_reset_at":1}'),
            ],
        )
        self.connection.commit()
        current = exporter.export_cohort(
            Namespace(
                input=str(self.db_path),
                profile="current",
                cutoff=exporter.iso_timestamp(self.cutoff - 2),
                as_of=exporter.iso_timestamp(self.cutoff - 1),
                max_per_label=40,
                current_limit=80,
            )
        )
        expected = [("Niche", 5), ("Steady", 8), ("Firehose", 64), ("A", 1), ("B", 1)]
        for cohort in (current, self._export()):
            profile = cohort["rows"][0]["state"]["reader_profile"]
            self.assertEqual(
                profile["preferred_sources"],
                [{"source": name, "interactions": count} for name, count in expected],
            )
            self.assertEqual(
                profile["avoided_sources"],
                [{"source": f"Anti-{name}", "interactions": count} for name, count in expected],
            )

    def test_rejection_only_suppresses_weaker_training_while_active_at_cutoff(self) -> None:
        self.connection.execute("DELETE FROM user_interactions")
        self.connection.row_factory = sqlite3.Row
        self._article("rejected", self.cutoff - 1000, "Observatory findings")
        self._interaction("rejected", "save", self.cutoff - 500)
        self._interaction("rejected", "hide", self.cutoff - 350)
        self._interaction("rejected", "thumbs_down", self.cutoff)
        self._interaction("rejected", "read", self.cutoff + 100)
        self.connection.execute(
            "UPDATE user_interactions SET metadata = ? WHERE interaction_type = 'thumbs_down'",
            (json.dumps({"undone_at": self.cutoff + 500}),),
        )
        # A present-day marker must not rewrite the past or outlive the rejection.
        self.connection.execute(
            "UPDATE user_interactions SET metadata = ? WHERE interaction_type = 'save'",
            (json.dumps({"preference_suppressed": True}),),
        )
        schema = exporter.validate_schema(self.connection)

        def snapshot(offset: int) -> tuple[dict[str, Any], int, int]:
            cutoff = self.cutoff + offset
            events = exporter.interaction_features(self.connection, schema, cutoff)
            return exporter.temporal_profile(events, "unrelated", cutoff)

        self.assertEqual(snapshot(0)[1], 2)
        rejected, count, _ = snapshot(200)
        self.assertEqual(count, 1)
        self.assertEqual(rejected["positive_preferences"], [])
        self.assertTrue(rejected["negative_preferences"])
        self.assertEqual(snapshot(500)[1], 3)

    def test_undo_is_applied_as_of_the_profile_or_label_snapshot(self) -> None:
        vote_at = self.cutoff + 220_000
        undone_at = vote_at + 60_000
        self._article("undone-down", self.cutoff + 70_000, "Undo candidate")
        self._interaction("undone-down", "thumbs_down", vote_at)
        self.connection.execute(
            "UPDATE user_interactions SET metadata = ? WHERE article_id = 'undone-down'",
            (json.dumps({"ranking_scores": {"jev": 0.25}, "undone_at": undone_at}),),
        )
        self.connection.commit()

        after = {row["id"]: row for row in self._export()["rows"]}
        self.assertNotIn("undone-down", after)
        before = exporter.export_cohort(
            Namespace(
                input=str(self.db_path),
                profile="temporal",
                cutoff=exporter.iso_timestamp(self.cutoff),
                as_of=exporter.iso_timestamp(vote_at + 1),
                max_per_label=40,
                current_limit=80,
            )
        )
        vote = next(row for row in before["rows"] if row["id"] == "undone-down")
        self.assertEqual(vote["label"], 0)
        self.assertEqual(vote["baseline"]["jevScore"], 0.25)

    def test_sanitizes_untitled_feed_fallback_urls_while_preserving_titled_feeds(self) -> None:
        creds = ":".join(("cohortuser", "cohortpass99"))
        untitled_pref_url = (
            f"https://{creds}@pref.example.test/private.xml?auth=pref_tok_1&sig=s1#top"
        )
        untitled_avoid_url = (
            f"feed:https://{creds}@avoid.example.test/rss.xml?access_token=avoid_tok_2#sec"
        )
        untitled_cand_url = f"https://{creds}@cand.example.test/atom.xml?token=cand_tok_3#item"
        titled_priv_url = f"https://{creds}@titled.example.test/rss.xml?auth=titled_tok_4"

        self.connection.executemany(
            "INSERT INTO feeds VALUES (?, ?, ?, ?)",
            [
                ("untitled-pref", "   ", untitled_pref_url, "security"),
                ("untitled-avoid", None, untitled_avoid_url, "noise"),
                ("untitled-cand", "", untitled_cand_url, "engineering"),
                ("titled-priv", "  Human Private Wire  ", titled_priv_url, "research"),
            ],
        )
        self.connection.executemany(
            """INSERT INTO articles
               (id, feed_id, url, image_url, title, author, summary, content,
                categories, published_at, fetched_at, heuristic_score,
                combined_score, jev_score)
               VALUES (?, ?, 'https://example.test/item', NULL, ?, 'Author',
                       'summary', 'content', '["tech"]', ?, ?, 50, 50, NULL)""",
            [
                (
                    "up-hist",
                    "untitled-pref",
                    "Untitled pref story",
                    self.cutoff - 9_000,
                    self.cutoff - 8_500,
                ),
                (
                    "ua-hist",
                    "untitled-avoid",
                    "Untitled avoid story",
                    self.cutoff - 9_000,
                    self.cutoff - 8_400,
                ),
                (
                    "tp-hist",
                    "titled-priv",
                    "Titled priv story",
                    self.cutoff - 9_000,
                    self.cutoff - 8_300,
                ),
                (
                    "uc-holdout",
                    "untitled-cand",
                    "Untitled candidate",
                    self.cutoff + 12_000,
                    self.cutoff + 15_000,
                ),
                (
                    "uc-current",
                    "untitled-cand",
                    "Untitled unlabeled",
                    self.as_of - 5_000,
                    self.as_of - 4_000,
                ),
            ],
        )
        self._interaction("up-hist", "thumbs_up", self.cutoff - 5_000)
        self._interaction("ua-hist", "thumbs_down", self.cutoff - 4_900)
        self._interaction("tp-hist", "boost", self.cutoff - 4_800)
        self._interaction("uc-holdout", "open", self.cutoff + 50_000)
        self.connection.commit()

        temporal_export = self._export()
        current_export = exporter.export_cohort(
            Namespace(
                input=str(self.db_path),
                profile="current",
                cutoff="2026-09-22T00:00:00Z",
                as_of="2026-10-13T03:05:00Z",
                max_per_label=40,
                current_limit=80,
            )
        )

        for exported in (temporal_export, current_export):
            blob = json.dumps(exported)
            for secret in (
                "cohortuser",
                "cohortpass99",
                "pref_tok_1",
                "avoid_tok_2",
                "cand_tok_3",
                "titled_tok_4",
            ):
                self.assertNotIn(secret, blob)

        holdout_row = next(r for r in temporal_export["rows"] if r["id"] == "uc-holdout")
        self.assertEqual(
            holdout_row["state"]["candidate"]["source"], "https://cand.example.test/atom.xml"
        )
        self.assertEqual(holdout_row["labelContext"]["feed"], "https://cand.example.test/atom.xml")
        t_profile = holdout_row["state"]["reader_profile"]
        self.assertIn(
            {"source": "https://pref.example.test/private.xml", "interactions": 1},
            t_profile["preferred_sources"],
        )
        self.assertIn(
            {"source": "Human Private Wire", "interactions": 1},
            t_profile["preferred_sources"],
        )
        self.assertEqual(
            t_profile["avoided_sources"],
            [{"source": "feed:https://avoid.example.test/rss.xml", "interactions": 1}],
        )

        current_row = next(r for r in current_export["rows"] if r["id"] == "uc-current")
        self.assertEqual(
            current_row["state"]["candidate"]["source"], "https://cand.example.test/atom.xml"
        )
        c_profile = current_row["state"]["reader_profile"]
        self.assertIn(
            {"source": "https://pref.example.test/private.xml", "interactions": 1},
            c_profile["preferred_sources"],
        )
        self.assertIn(
            {"source": "Human Private Wire", "interactions": 1},
            c_profile["preferred_sources"],
        )
        self.assertIn(
            {"source": "feed:https://avoid.example.test/rss.xml", "interactions": 1},
            c_profile["avoided_sources"],
        )

    def test_export_does_not_modify_database(self) -> None:
        wal_file = Path(f"{self.db_path}-wal")
        before = self.db_path.read_bytes()
        before_wal = wal_file.read_bytes() if wal_file.exists() else b""
        self._export()
        self.assertEqual(self.db_path.read_bytes(), before)
        if wal_file.exists():
            self.assertEqual(wal_file.read_bytes(), before_wal)

        # Detached online backup with WAL header bytes (2, 2) and explicit immutable=True.
        writable_dir = Path(self.temp.name) / "writable-snap"
        writable_dir.mkdir()
        writable_snap = writable_dir / "snapshot.sqlite"
        backup_conn = sqlite3.connect(writable_snap)
        try:
            self.connection.backup(backup_conn)
        finally:
            backup_conn.close()
        self.assertEqual(list(writable_snap.read_bytes()[18:20]), [2, 2])
        snap_before = writable_snap.read_bytes()

        writable_result = exporter.export_cohort(
            Namespace(
                input=str(writable_snap),
                immutable=True,
                profile="temporal",
                cutoff="2026-09-22T00:00:00Z",
                as_of="2026-10-13T03:05:00Z",
                max_per_label=40,
                current_limit=80,
            )
        )
        self.assertEqual(
            {row["id"] for row in writable_result["rows"]},
            {"new-open", "new-down-late-ai", "new-mixed"},
        )
        self.assertEqual(writable_snap.read_bytes(), snap_before)
        self.assertEqual([p.name for p in writable_dir.iterdir()], ["snapshot.sqlite"])

        # Read-only 0555 directories: WAL-header snapshots require explicit immutable mode,
        # whereas rollback-header (1, 1) snapshots succeed under default mode=ro.
        readonly_dir = Path(self.temp.name) / "readonly-snap"
        readonly_dir.mkdir()
        readonly_snap = readonly_dir / "snapshot.sqlite"
        shutil.copy2(writable_snap, readonly_snap)

        empty_wal_dir = Path(self.temp.name) / "readonly-empty-wal"
        empty_wal_dir.mkdir()
        empty_wal_snap = empty_wal_dir / "snapshot.sqlite"
        shutil.copy2(writable_snap, empty_wal_snap)
        Path(f"{empty_wal_snap}-wal").touch()

        rollback_dir = Path(self.temp.name) / "readonly-rollback"
        rollback_dir.mkdir()
        rollback_snap = rollback_dir / "snapshot.sqlite"
        shutil.copy2(writable_snap, rollback_snap)
        rollback_conn = sqlite3.connect(rollback_snap)
        try:
            rollback_conn.execute("PRAGMA journal_mode = DELETE")
        finally:
            rollback_conn.close()
        self.assertEqual(list(rollback_snap.read_bytes()[18:20]), [1, 1])

        cli_cohort_path = Path(self.temp.name) / "cli-immutable-cohort.json"

        os.chmod(readonly_dir, 0o555)
        os.chmod(empty_wal_dir, 0o555)
        os.chmod(rollback_dir, 0o555)
        try:
            for unflagged_snap in (readonly_snap, empty_wal_snap):
                with self.assertRaises(sqlite3.OperationalError):
                    exporter.export_cohort(
                        Namespace(
                            input=str(unflagged_snap),
                            profile="temporal",
                            cutoff="2026-09-22T00:00:00Z",
                            as_of="2026-10-13T03:05:00Z",
                            max_per_label=40,
                            current_limit=80,
                        )
                    )

            ro_result = exporter.export_cohort(
                Namespace(
                    input=str(readonly_snap),
                    immutable=True,
                    profile="temporal",
                    cutoff="2026-09-22T00:00:00Z",
                    as_of="2026-10-13T03:05:00Z",
                    max_per_label=40,
                    current_limit=80,
                )
            )
            self.assertEqual(
                {row["id"] for row in ro_result["rows"]},
                {"new-open", "new-down-late-ai", "new-mixed"},
            )
            self.assertEqual(readonly_snap.read_bytes(), snap_before)
            self.assertEqual([p.name for p in readonly_dir.iterdir()], ["snapshot.sqlite"])

            empty_wal_result = exporter.export_cohort(
                Namespace(
                    input=str(empty_wal_snap),
                    immutable=True,
                    profile="temporal",
                    cutoff="2026-09-22T00:00:00Z",
                    as_of="2026-10-13T03:05:00Z",
                    max_per_label=40,
                    current_limit=80,
                )
            )
            self.assertEqual(
                {row["id"] for row in empty_wal_result["rows"]},
                {"new-open", "new-down-late-ai", "new-mixed"},
            )

            rollback_result = exporter.export_cohort(
                Namespace(
                    input=str(rollback_snap),
                    profile="temporal",
                    cutoff="2026-09-22T00:00:00Z",
                    as_of="2026-10-13T03:05:00Z",
                    max_per_label=40,
                    current_limit=80,
                )
            )
            self.assertEqual(
                {row["id"] for row in rollback_result["rows"]},
                {"new-open", "new-down-late-ai", "new-mixed"},
            )
            self.assertEqual([p.name for p in rollback_dir.iterdir()], ["snapshot.sqlite"])

            cli_completed = subprocess.run(
                [
                    sys.executable,
                    str(EXPORTER_PATH),
                    "--immutable",
                    str(readonly_snap),
                    str(cli_cohort_path),
                    "--profile",
                    "temporal",
                    "--cutoff",
                    "2026-09-22T00:00:00Z",
                    "--as-of",
                    "2026-10-13T03:05:00Z",
                ],
                check=True,
                capture_output=True,
                text=True,
                cwd=ROOT,
            )
            self.assertEqual(cli_completed.returncode, 0)
            cli_payload = json.loads(cli_cohort_path.read_text(encoding="utf-8"))
            self.assertEqual(
                {row["id"] for row in cli_payload["rows"]},
                {"new-open", "new-down-late-ai", "new-mixed"},
            )
        finally:
            os.chmod(readonly_dir, 0o755)
            os.chmod(empty_wal_dir, 0o755)
            os.chmod(rollback_dir, 0o755)

    def test_live_wal_database_with_truncated_or_absent_wal_sees_subsequent_commits(self) -> None:
        # 1. Live WAL database whose -wal was just truncated to 0 bytes before open_readonly()
        #    and receives a WAL commit immediately afterwards.
        live_dir = Path(self.temp.name) / "live-truncated-wal"
        live_dir.mkdir()
        live_db = live_dir / "live.db"
        live_wal = Path(f"{live_db}-wal")
        writer = sqlite3.connect(live_db)
        try:
            self.connection.backup(writer)
            writer.execute("PRAGMA journal_mode = WAL")
            writer.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            writer.execute("PRAGMA wal_autocheckpoint = 0")
            self.assertTrue(live_wal.is_file())
            self.assertEqual(live_wal.stat().st_size, 0)

            real_open_readonly = exporter.open_readonly

            def open_then_writer_commits(path: Path, immutable: bool = False) -> sqlite3.Connection:
                self.assertFalse(immutable)
                self.assertEqual(live_wal.stat().st_size, 0)
                conn = real_open_readonly(path, immutable=immutable)
                writer.execute(
                    """INSERT INTO articles
                       (id, feed_id, url, image_url, title, author, summary, content,
                        categories, published_at, fetched_at, heuristic_score,
                        combined_score, jev_score)
                       VALUES ('truncated-wal-live-open', 'feed',
                               'https://example.test/truncated-wal',
                               'https://example.test/truncated-wal.jpg',
                               'Post-truncate live WAL candidate', 'WAL Writer',
                               'live summary', 'live body', '["science"]',
                               ?, ?, 60, 66, 0.74)""",
                    (self.cutoff + 45_000, self.cutoff + 50_000),
                )
                writer.execute(
                    "INSERT INTO user_interactions "
                    "VALUES ('truncated-wal-evt', 'truncated-wal-live-open', 'open', ?, '{}')",
                    (self.cutoff + 140_000,),
                )
                writer.commit()
                self.assertGreater(live_wal.stat().st_size, 0)
                return conn

            with mock.patch.object(exporter, "open_readonly", side_effect=open_then_writer_commits):
                live_result = exporter.export_cohort(
                    Namespace(
                        input=str(live_db),
                        profile="temporal",
                        cutoff="2026-09-22T00:00:00Z",
                        as_of="2026-10-13T03:05:00Z",
                        max_per_label=40,
                        current_limit=80,
                    )
                )
            self.assertIn("truncated-wal-live-open", {row["id"] for row in live_result["rows"]})

            # Truncating again to 0 bytes on the live DB still exports cleanly and allows
            # subsequent commits without locking errors.
            writer.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            self.assertEqual(live_wal.stat().st_size, 0)
            after_second_truncate = exporter.export_cohort(
                Namespace(
                    input=str(live_db),
                    profile="temporal",
                    cutoff="2026-09-22T00:00:00Z",
                    as_of="2026-10-13T03:05:00Z",
                    max_per_label=40,
                    current_limit=80,
                )
            )
            self.assertIn(
                "truncated-wal-live-open",
                {row["id"] for row in after_second_truncate["rows"]},
            )
        finally:
            writer.close()

        # 2. WAL-mode database whose -wal file is absent when open_readonly() runs and
        #    receives a live writer commit immediately afterwards.
        absent_dir = Path(self.temp.name) / "live-absent-wal"
        absent_dir.mkdir()
        absent_db = absent_dir / "absent.db"
        absent_wal = Path(f"{absent_db}-wal")
        seed_writer = sqlite3.connect(absent_db)
        try:
            self.connection.backup(seed_writer)
            seed_writer.execute("PRAGMA journal_mode = WAL")
            seed_writer.commit()
        finally:
            seed_writer.close()
        self.assertEqual(list(absent_db.read_bytes()[18:20]), [2, 2])
        self.assertFalse(absent_wal.exists())

        late_writer: sqlite3.Connection | None = None
        try:
            real_open_readonly = exporter.open_readonly

            def open_absent_then_commit(path: Path, immutable: bool = False) -> sqlite3.Connection:
                nonlocal late_writer
                self.assertFalse(immutable)
                self.assertFalse(absent_wal.exists())
                conn = real_open_readonly(path, immutable=immutable)
                late_writer = sqlite3.connect(absent_db)
                late_writer.execute("PRAGMA wal_autocheckpoint = 0")
                late_writer.execute(
                    """INSERT INTO articles
                       (id, feed_id, url, image_url, title, author, summary, content,
                        categories, published_at, fetched_at, heuristic_score,
                        combined_score, jev_score)
                       VALUES ('absent-wal-live-open', 'feed',
                               'https://example.test/absent-wal',
                               'https://example.test/absent-wal.jpg',
                               'Post-absent live WAL candidate', 'WAL Writer',
                               'absent summary', 'absent body', '["science"]',
                               ?, ?, 62, 68, 0.77)""",
                    (self.cutoff + 48_000, self.cutoff + 52_000),
                )
                late_writer.execute(
                    "INSERT INTO user_interactions "
                    "VALUES ('absent-wal-evt', 'absent-wal-live-open', 'open', ?, '{}')",
                    (self.cutoff + 150_000,),
                )
                late_writer.commit()
                self.assertTrue(absent_wal.is_file())
                self.assertGreater(absent_wal.stat().st_size, 0)
                return conn

            with mock.patch.object(exporter, "open_readonly", side_effect=open_absent_then_commit):
                absent_result = exporter.export_cohort(
                    Namespace(
                        input=str(absent_db),
                        profile="temporal",
                        cutoff="2026-09-22T00:00:00Z",
                        as_of="2026-10-13T03:05:00Z",
                        max_per_label=40,
                        current_limit=80,
                    )
                )
            self.assertIn("absent-wal-live-open", {row["id"] for row in absent_result["rows"]})
        finally:
            if late_writer is not None:
                late_writer.close()

        if shutil.which("node"):
            cohort_json = live_dir / "live-cohort.json"
            cohort_json.write_text(json.dumps(live_result), encoding="utf-8")
            verify_shared_reader = """
import assert from 'node:assert/strict';
import { isObject, readCohortFile } from './scripts/evaluation-common.ts';

const parsed = readCohortFile(process.argv[1], {
  parseBaseline: (raw) => (isObject(raw) ? raw : null),
});
assert.ok(parsed.rows.some((row) => row.id === 'truncated-wal-live-open'));
"""
            subprocess.run(
                [
                    "node",
                    "--experimental-strip-types",
                    "--input-type=module",
                    "-e",
                    verify_shared_reader,
                    str(cohort_json),
                ],
                check=True,
                capture_output=True,
                text=True,
                cwd=ROOT,
            )

    def test_file_copy_backup_reads_uncheckpointed_wal_frames(self) -> None:
        source_dir = Path(self.temp.name) / "wal-source"
        source_dir.mkdir()
        source_db = source_dir / "live.db"
        writer = sqlite3.connect(source_db)
        try:
            self.connection.backup(writer)
            writer.execute("PRAGMA journal_mode = WAL")
            writer.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            writer.execute("PRAGMA wal_autocheckpoint = 0")
            writer.execute(
                """INSERT INTO articles
                   (id, feed_id, url, image_url, title, author, summary, content,
                    categories, published_at, fetched_at, heuristic_score,
                    combined_score, jev_score)
                   VALUES ('wal-only-open', 'feed', 'https://example.test/wal',
                           'https://example.test/wal.jpg', 'Uncheckpointed WAL candidate',
                           'WAL Author', 'wal summary', 'wal body', '["science"]',
                           ?, ?, 58, 64, 0.71)""",
                (self.cutoff + 35_000, self.cutoff + 40_000),
            )
            writer.execute(
                "INSERT INTO user_interactions "
                "VALUES ('wal-only-evt', 'wal-only-open', 'open', ?, '{}')",
                (self.cutoff + 120_000,),
            )
            writer.commit()

            copy_dir = Path(self.temp.name) / "wal-file-copy"
            copy_dir.mkdir()
            copied_db = copy_dir / "feed-me-maybe.db"
            copied_wal = Path(f"{copied_db}-wal")
            shutil.copy2(source_db, copied_db)
            shutil.copy2(f"{source_db}-wal", copied_wal)
            self.assertGreater(copied_wal.stat().st_size, 0)
        finally:
            writer.close()

        db_before = copied_db.read_bytes()
        wal_before = copied_wal.read_bytes()
        result = exporter.export_cohort(
            Namespace(
                input=str(copied_db),
                profile="temporal",
                cutoff="2026-09-22T00:00:00Z",
                as_of="2026-10-13T03:05:00Z",
                max_per_label=40,
                current_limit=80,
            )
        )
        ids = {row["id"] for row in result["rows"]}
        self.assertIn("wal-only-open", ids)
        self.assertEqual(copied_db.read_bytes(), db_before)
        self.assertEqual(copied_wal.read_bytes(), wal_before)

    def test_validate_schema_requires_all_queried_article_columns(self) -> None:
        all_article_cols = [
            "id TEXT PRIMARY KEY",
            "feed_id TEXT NOT NULL",
            "url TEXT",
            "image_url TEXT",
            "title TEXT",
            "author TEXT",
            "summary TEXT",
            "content TEXT",
            "categories TEXT",
            "published_at INTEGER",
            "fetched_at INTEGER",
            "heuristic_score REAL",
            "combined_score REAL",
            "jev_score REAL",
        ]
        required_checked = (
            "url",
            "image_url",
            "author",
            "heuristic_score",
            "combined_score",
            "jev_score",
        )
        for missing_col in required_checked:
            with self.subTest(missing_col=missing_col):
                bad_path = Path(self.temp.name) / f"missing-{missing_col}.sqlite"
                kept_defs = [
                    col_def for col_def in all_article_cols if col_def.split()[0] != missing_col
                ]
                conn = sqlite3.connect(bad_path)
                try:
                    conn.executescript(
                        f"""
                        CREATE TABLE feeds (
                          id TEXT PRIMARY KEY, title TEXT, url TEXT, category TEXT
                        );
                        CREATE TABLE articles ({", ".join(kept_defs)});
                        CREATE TABLE user_interactions (
                          id TEXT PRIMARY KEY, article_id TEXT NOT NULL,
                          interaction_type TEXT NOT NULL, timestamp INTEGER NOT NULL,
                          metadata TEXT
                        );
                        """
                    )
                    conn.commit()
                finally:
                    conn.close()

                with mock.patch.object(
                    exporter,
                    "candidate_select",
                    side_effect=AssertionError("candidate_select should not be called"),
                ):
                    with self.assertRaisesRegex(ValueError, rf"articles\.{missing_col}"):
                        exporter.export_cohort(
                            Namespace(
                                input=str(bad_path),
                                profile="temporal",
                                cutoff="2026-09-22T00:00:00Z",
                                as_of="2026-10-13T03:05:00Z",
                                max_per_label=40,
                                current_limit=80,
                            )
                        )

    def test_profile_alignment_normalization_gating_and_no_cap(self) -> None:
        self.connection.execute(
            "INSERT INTO feeds (id, title, url, category) VALUES (?, ?, ?, ?)",
            ("blank-feed", "   ", "https://blank.test/rss", "tech"),
        )
        # Seed 260 stale high-evidence positive topics before cutoff plus 1 fresh boost
        stale_ts = self.cutoff - (200 * 24 * 60 * 60 * 1000)
        for i in range(260):
            aid = f"stale-{i}"
            self.connection.execute(
                """INSERT INTO articles
                   (id, feed_id, url, title, author, summary, content, categories,
                    published_at, fetched_at)
                   VALUES (?, 'feed', ?, ?, 'Writer', 's', 'c', ?, ?, ?)""",
                (
                    aid,
                    f"https://example.test/{aid}",
                    f"Stale {i}",
                    json.dumps([f"oldtopic_{i}"]),
                    stale_ts - 1000,
                    stale_ts,
                ),
            )
            for j in range(5):
                self._interaction(aid, "open", stale_ts + j)

        # Fresh normalized/multi-author article with release_note + clickbait + primary_source
        self.assertEqual(
            exporter.parse_authors("By Alice <a@ex.com>, Bob (b@ex.com) & Carol and Dave; Eve"),
            ["alice", "bob", "carol", "dave"],
        )
        fresh_ts = self.cutoff - 1_000
        self.connection.execute(
            """INSERT INTO articles
               (id, feed_id, url, title, author, summary, content, categories,
                published_at, fetched_at)
               VALUES ('fresh-norm', 'blank-feed', 'https://blank.test/a1', 'Update',
                       'By Alice <a@ex.com>, Bob (b@ex.com) & Carol and Dave; Eve',
                       's', 'c', '["C++", "C#", "F#", ".NET", "Node.js"]', ?, ?)""",
            (fresh_ts - 1000, fresh_ts),
        )
        self.connection.execute(
            """INSERT INTO article_ai_metadata
               (id, article_id, summary, topics, entities, content_type,
                ai_relevance_score, quality_score, novelty_score, signals, processed_at)
               VALUES ('meta-fresh-norm', 'fresh-norm', 'summary', '["Café"]', '[]',
                       'release_note', 0.8, 0.7, 0.5, '["primary_source","clickbait"]', ?)""",
            (fresh_ts - 500,),
        )
        self._interaction("fresh-norm", "boost", fresh_ts)
        # Disliked article on blank-feed that also had open and primary_source
        self.connection.execute(
            """INSERT INTO articles
               (id, feed_id, url, title, author, summary, content, categories,
                published_at, fetched_at)
               VALUES ('blank-down', 'blank-feed', 'https://blank.test/down', 'Down story',
                       'Writer', 's', 'c', '[]', ?, ?)""",
            (fresh_ts - 2000, fresh_ts - 1000),
        )
        self.connection.execute(
            """INSERT INTO article_ai_metadata
               (id, article_id, summary, topics, entities, content_type,
                ai_relevance_score, quality_score, novelty_score, signals, processed_at)
               VALUES ('meta-blank-down', 'blank-down', 'summary', '[]', '[]',
                       'news', 0.4, 0.4, 0.4, '["primary_source"]', ?)""",
            (fresh_ts - 1500,),
        )
        self._interaction("blank-down", "open", fresh_ts - 900)
        self._interaction("blank-down", "thumbs_down", fresh_ts - 800)
        self.connection.commit()

        result = self._export()
        row = next(r for r in result["rows"] if r["id"] == "new-open")
        profile = row["state"]["reader_profile"]
        pos_values = {p["value"] for p in profile["positive_preferences"]}
        neg_values = {p["value"] for p in profile["negative_preferences"]}

        self.assertIn("topic:c_plus_plus", pos_values)
        self.assertIn("topic:c_sharp", pos_values)
        self.assertIn("topic:f_sharp", pos_values)
        self.assertIn("topic:dotnet", pos_values)
        self.assertIn("topic:nodejs", pos_values)
        self.assertIn("topic:café", pos_values)
        self.assertIn("content_type:release_note", pos_values)
        self.assertNotIn("content_type:news", neg_values)
        self.assertNotIn("signal:clickbait", pos_values)
        self.assertNotIn("signal:primary_source", neg_values)
        self.assertIn("author:alice", pos_values)
        self.assertIn("author:dave", pos_values)
        self.assertNotIn("author:eve", pos_values)
        # One positive and one negative decision on the same source cancel out.
        self.assertEqual(
            profile["preferred_sources"], [{"source": "Example Wire", "interactions": 263}]
        )
        self.assertEqual(profile["avoided_sources"], [])

        # Current mode: no LIMIT 250 truncation, no log1p magnification,
        # polarity-specific evidence_count
        for i in range(260):
            self.connection.execute(
                """INSERT INTO user_preference_memory
                   (id, type, label, polarity, strength, evidence_count, last_reinforced)
                   VALUES (?, 'topic', ?, 'positive', 0.9, 10, ?)""",
                (f"stale-mem-{i}", f"stale_{i}", stale_ts),
            )
        self.connection.execute(
            """INSERT INTO user_preference_memory
               (id, type, label, polarity, strength, evidence_count, last_reinforced)
               VALUES ('fresh-pos', 'topic', 'topic:systems', 'positive', 0.85, 3, ?)""",
            (fresh_ts,),
        )
        self.connection.execute(
            """INSERT INTO user_preference_memory
               (id, type, label, polarity, strength, evidence_count, last_reinforced)
               VALUES ('fresh-neg', 'topic', 'topic:systems', 'negative', 0.25, 40, ?)""",
            (fresh_ts,),
        )
        self.connection.execute(
            """INSERT INTO articles
               (id, feed_id, url, title, author, summary, content, categories,
                published_at, fetched_at)
               VALUES ('blank-unlabeled', 'blank-feed', 'https://blank.test/unlabeled',
                       'Unlabeled blank feed story', 'Writer', 's', 'c', '[]', ?, ?)""",
            (fresh_ts - 500, fresh_ts),
        )
        self.connection.commit()

        current = exporter.export_cohort(
            Namespace(
                input=str(self.db_path),
                profile="current",
                cutoff="2026-09-22T00:00:00Z",
                as_of=exporter.iso_timestamp(fresh_ts),
                max_per_label=40,
                current_limit=80,
            )
        )
        cur_row = next(r for r in current["rows"] if r["id"] == "blank-unlabeled")
        self.assertEqual(cur_row["state"]["candidate"]["source"], "https://blank.test/rss")
        cur_pos = cur_row["state"]["reader_profile"]["positive_preferences"]
        sys_pref = next(p for p in cur_pos if p["value"] == "topic:systems")
        self.assertEqual(sys_pref["evidence_count"], 3)
        self.assertAlmostEqual(sys_pref["strength"], 0.6, places=2)

    def test_current_and_temporal_align_on_asymmetric_saturation_and_decay(self) -> None:
        day_ms = 24 * 60 * 60 * 1000
        boost_ts = self.cutoff - 90 * day_ms
        read_ts = self.cutoff - 1_000

        # 8 boosts + 3 thumbs_down right before cutoff on topic:ai -> retains positive 1.0
        for idx in range(8):
            aid = f"asym-pos-{idx}"
            self._article(aid, read_ts - 5_000, f"Asym Pos {idx}")
            self._metadata(aid, ["AI"], "ai summary", read_ts - 4_000)
            self._interaction(aid, "boost", read_ts - 3_000 + idx)
        for idx in range(3):
            aid = f"asym-neg-{idx}"
            self._article(aid, read_ts - 5_000, f"Asym Neg {idx}")
            self._metadata(aid, ["AI"], "ai summary", read_ts - 4_000)
            self._interaction(aid, "thumbs_down", read_ts - 2_000 + idx)

        # 8 boosts 90 days before cutoff + 1 read at cutoff on topic:compilers
        # -> 0.25 + 0.015 = 0.265
        for idx in range(8):
            aid = f"decay-comp-{idx}"
            self._article(aid, boost_ts - 5_000, f"Compiler {idx}")
            self._metadata(aid, ["compilers"], "comp summary", boost_ts - 4_000)
            self._interaction(aid, "boost", boost_ts)
        self._article("decay-comp-read", read_ts - 2_000, "Compiler Read")
        self._metadata("decay-comp-read", ["compilers"], "comp summary", read_ts - 1_500)
        self._interaction("decay-comp-read", "read", read_ts)

        # Mirror into user_preference_memory with raw_mass column for current-mode parity
        self.connection.execute("ALTER TABLE user_preference_memory ADD COLUMN raw_mass REAL")
        self.connection.execute(
            """INSERT INTO user_preference_memory
               (id, type, label, polarity, strength, raw_mass, evidence_count, last_reinforced)
               VALUES
               ('cur-ai-pos', 'topic', 'topic:ai', 'positive', 1.0, ?, 8, ?),
               ('cur-ai-neg', 'topic', 'topic:ai', 'negative', 1.0, ?, 3, ?),
               ('cur-comp-pos', 'topic', 'topic:compilers', 'positive', ?, ?, 9, ?)""",
            (
                8 * 0.45 * 1.5,
                read_ts,
                3 * 0.30 * 1.5,
                read_ts,
                0.25 + 0.01 * 1.5,
                (8 * 0.45 * 1.5) * 0.25 + 0.01 * 1.5,
                read_ts,
            ),
        )
        self._article("unlabeled-cur", self.cutoff - 500, "Unlabeled story")
        self.connection.commit()

        before_bytes = self.db_path.read_bytes()
        temporal = self._export()
        current = exporter.export_cohort(
            Namespace(
                input=str(self.db_path),
                profile="current",
                cutoff=exporter.iso_timestamp(self.cutoff),
                as_of=exporter.iso_timestamp(self.cutoff),
                max_per_label=40,
                current_limit=80,
            )
        )
        self.assertEqual(self.db_path.read_bytes(), before_bytes)

        temp_pos = {
            p["value"]: p
            for p in temporal["rows"][0]["state"]["reader_profile"]["positive_preferences"]
        }
        cur_pos = {
            p["value"]: p
            for p in current["rows"][0]["state"]["reader_profile"]["positive_preferences"]
        }
        self.assertEqual(
            temp_pos["topic:ai"],
            {"type": "topic", "value": "topic:ai", "strength": 1.0, "evidence_count": 8},
        )
        self.assertEqual(
            cur_pos["topic:ai"],
            {"type": "topic", "value": "topic:ai", "strength": 1.0, "evidence_count": 8},
        )
        self.assertAlmostEqual(temp_pos["topic:compilers"]["strength"], 0.265, places=2)
        self.assertAlmostEqual(cur_pos["topic:compilers"]["strength"], 0.265, places=2)
        self.assertEqual(temp_pos["topic:compilers"]["evidence_count"], 9)
        self.assertEqual(cur_pos["topic:compilers"]["evidence_count"], 9)

    def test_current_candidate_filters_guard_optional_columns_and_rated_interactions(self) -> None:
        fresh_ts = self.as_of - 1_000
        # First verify minimal schema (without enabled/cleared_at/thumbs_down/thumbs_up columns)
        # excludes active thumbs_up and boost interactions while keeping undone ratings eligible.
        self._article("cur-clean", fresh_ts, "Eligible unlabeled card")
        self._article("cur-boosted-ui", fresh_ts, "Boosted via interaction")
        self._article("cur-thumbs-up-ui", fresh_ts, "Liked via interaction")
        self._article("cur-undone-boost", fresh_ts, "Undone boost card")
        self._interaction("cur-boosted-ui", "boost", fresh_ts - 500)
        self._interaction("cur-thumbs-up-ui", "thumbs_up", fresh_ts - 400)
        self.connection.execute(
            "INSERT INTO user_interactions VALUES (?, ?, ?, ?, ?)",
            (
                "cur-undone-boost-ev",
                "cur-undone-boost",
                "boost",
                fresh_ts - 300,
                json.dumps({"undone_at": fresh_ts - 100}),
            ),
        )
        self.connection.commit()

        minimal_current = exporter.export_cohort(
            Namespace(
                input=str(self.db_path),
                profile="current",
                cutoff="2026-09-22T00:00:00Z",
                as_of=exporter.iso_timestamp(self.as_of),
                max_per_label=40,
                current_limit=80,
            )
        )
        minimal_ids = {row["id"] for row in minimal_current["rows"]}
        current = next(row for row in minimal_current["rows"] if row["id"] == "cur-clean")
        self.assertEqual(
            current["baseline"],
            {"jevScore": 0.63, "heuristic": 55, "storedCombinedScore": 61, "aiComposite": None},
        )
        self.assertIn("cur-clean", minimal_ids)
        self.assertIn("cur-undone-boost", minimal_ids)
        self.assertNotIn("cur-boosted-ui", minimal_ids)
        self.assertNotIn("cur-thumbs-up-ui", minimal_ids)

        # Add production optional columns and verify enabled, cleared_at, thumbs_down,
        # and thumbs_up guards.
        self.connection.executescript(
            """
            ALTER TABLE feeds ADD COLUMN enabled INTEGER DEFAULT 1;
            ALTER TABLE articles ADD COLUMN cleared_at INTEGER;
            ALTER TABLE articles ADD COLUMN thumbs_down INTEGER DEFAULT 0;
            ALTER TABLE articles ADD COLUMN thumbs_up INTEGER DEFAULT 0;
            """
        )
        self.connection.execute(
            "INSERT INTO feeds (id, title, url, category, enabled) VALUES (?, ?, ?, ?, 0)",
            ("disabled-feed", "Disabled Wire", "https://disabled.test/rss", "tech"),
        )
        self.connection.execute(
            """INSERT INTO articles
               (id, feed_id, url, title, author, summary, content, categories,
                published_at, fetched_at)
               VALUES ('cur-disabled-feed', 'disabled-feed', 'https://disabled.test/1',
                       'From disabled feed', 'Writer', 's', 'c', '[]', ?, ?)""",
            (fresh_ts - 1000, fresh_ts),
        )
        self._article("cur-cleared", fresh_ts, "Cleared card")
        self._article("cur-down-col", fresh_ts, "Downvoted column card")
        self._article("cur-up-col", fresh_ts, "Upvoted column card")
        self.connection.execute(
            "UPDATE articles SET cleared_at = ? WHERE id = 'cur-cleared'",
            (fresh_ts - 50,),
        )
        self.connection.execute("UPDATE articles SET thumbs_down = 1 WHERE id = 'cur-down-col'")
        self.connection.execute("UPDATE articles SET thumbs_up = 1 WHERE id = 'cur-up-col'")
        self.connection.commit()

        full_current = exporter.export_cohort(
            Namespace(
                input=str(self.db_path),
                profile="current",
                cutoff="2026-09-22T00:00:00Z",
                as_of=exporter.iso_timestamp(self.as_of),
                max_per_label=40,
                current_limit=80,
            )
        )
        full_ids = {row["id"] for row in full_current["rows"]}
        self.assertIn("cur-clean", full_ids)
        self.assertIn("cur-undone-boost", full_ids)
        self.assertNotIn("cur-disabled-feed", full_ids)
        self.assertNotIn("cur-cleared", full_ids)
        self.assertNotIn("cur-down-col", full_ids)
        self.assertNotIn("cur-up-col", full_ids)
        self.assertNotIn("cur-boosted-ui", full_ids)
        self.assertNotIn("cur-thumbs-up-ui", full_ids)
        self.assertEqual(
            full_current["provenance"]["selection"]["eligible_unlabeled_recent"],
            len(full_ids),
        )

    def test_unclamped_temporal_decay_and_boost_avoided_source_exclusions(self) -> None:
        self.connection.execute(
            "INSERT INTO feeds (id, title, url, category) VALUES (?, ?, ?, ?)",
            ("boosted-source", "Boosted Source", "https://boosted.test/rss", "tech"),
        )
        self.connection.execute(
            "INSERT INTO feeds (id, title, url, category) VALUES (?, ?, ?, ?)",
            ("undone-boost-source", "Undone Boost Source", "https://undone.test/rss", "tech"),
        )

        # Three boosts on an AI topic one half-life (45 days) before cutoff:
        # raw_mass accumulates unclamped (2.025 -> 1.0125) while unit-bounded strength
        # (1.0) decays by one half-life to 0.5 at cutoff.
        one_half_life_before = self.cutoff - exporter.HALF_LIFE_MS
        for idx in range(3):
            aid = f"unclamped-{idx}"
            ts = one_half_life_before + idx
            self._article(aid, ts - 1_000, f"Unclamped {idx}")
            self._metadata(aid, ["deep-compiler"], "compiler summary", ts - 500)
            self._interaction(aid, "boost", ts)

        # Article on boosted-source that was manually hidden and then boosted:
        # boost sets thumbs_up = 1 in production, excluding the article from avoided_sources.
        rescued_ts = self.cutoff - 5_000
        self.connection.execute(
            """INSERT INTO articles
               (id, feed_id, url, title, author, summary, content, categories,
                published_at, fetched_at)
               VALUES ('rescued-by-boost', 'boosted-source', 'https://boosted.test/1',
                       'Rescued article', 'Writer', 's', 'c', '[]', ?, ?)""",
            (rescued_ts - 1000, rescued_ts - 500),
        )
        self._interaction("rescued-by-boost", "hide", rescued_ts - 200)
        self._interaction("rescued-by-boost", "boost", rescued_ts - 100)

        # Article whose boost was undone before cutoff should still count toward avoided_sources.
        self.connection.execute(
            """INSERT INTO articles
               (id, feed_id, url, title, author, summary, content, categories,
                published_at, fetched_at)
               VALUES ('undone-boost-hide', 'undone-boost-source', 'https://undone.test/1',
                       'Undone rescue', 'Writer', 's', 'c', '[]', ?, ?)""",
            (rescued_ts - 1000, rescued_ts - 500),
        )
        self._interaction("undone-boost-hide", "hide", rescued_ts - 200)
        self.connection.execute(
            "INSERT INTO user_interactions VALUES (?, ?, ?, ?, ?)",
            (
                "undone-boost-ev",
                "undone-boost-hide",
                "boost",
                rescued_ts - 150,
                json.dumps({"undone_at": rescued_ts - 50}),
            ),
        )
        self.connection.commit()

        temporal = self._export()
        row = next(r for r in temporal["rows"] if r["id"] == "new-open")
        temporal_profile = row["state"]["reader_profile"]
        compiler_pref = next(
            p
            for p in temporal_profile["positive_preferences"]
            if p["value"] == "topic:deep_compiler"
        )
        self.assertEqual(compiler_pref["evidence_count"], 3)
        self.assertAlmostEqual(compiler_pref["strength"], 0.5, places=2)

        temporal_avoided = {s["source"] for s in temporal_profile["avoided_sources"]}
        self.assertNotIn("Boosted Source", temporal_avoided)
        self.assertIn("Undone Boost Source", temporal_avoided)

        current = exporter.export_cohort(
            Namespace(
                input=str(self.db_path),
                profile="current",
                cutoff="2026-09-22T00:00:00Z",
                as_of=exporter.iso_timestamp(self.cutoff),
                max_per_label=40,
                current_limit=80,
            )
        )
        cur_avoided = {
            s["source"] for s in current["rows"][0]["state"]["reader_profile"]["avoided_sources"]
        }
        self.assertEqual(current["provenance"]["profileMode"], "current")
        self.assertNotIn("Boosted Source", cur_avoided)
        self.assertIn("Undone Boost Source", cur_avoided)

    def test_training_reset_provenance_markers_respect_profile_snapshot(self) -> None:
        self.connection.execute(
            "INSERT INTO feeds (id, title, url, category) VALUES (?, ?, ?, ?)",
            ("pre-reset-feed", "Pre Reset Source", "https://prereset.test/rss", "tech"),
        )
        self.connection.execute(
            "INSERT INTO feeds (id, title, url, category) VALUES (?, ?, ?, ?)",
            ("post-reset-feed", "Post Reset Source", "https://postreset.test/rss", "tech"),
        )
        hide_ts = self.cutoff - 5_000
        self.connection.execute(
            """INSERT INTO articles
               (id, feed_id, url, title, author, summary, content, categories,
                published_at, fetched_at, hidden)
               VALUES ('reset-before-cutoff', 'pre-reset-feed', 'https://prereset.test/1',
                       'Reset before cutoff', 'Writer', 's', 'c', '[]', ?, ?, 1)""",
            (hide_ts - 1_000, hide_ts - 500),
        )
        self.connection.execute(
            """INSERT INTO articles
               (id, feed_id, url, title, author, summary, content, categories,
                published_at, fetched_at, hidden)
               VALUES ('reset-after-cutoff', 'post-reset-feed', 'https://postreset.test/1',
                       'Reset after cutoff', 'Writer', 's', 'c', '[]', ?, ?, 1)""",
            (hide_ts - 1_000, hide_ts - 500),
        )
        self.connection.execute(
            "INSERT INTO user_interactions VALUES (?, ?, 'hide', ?, ?)",
            (
                "hide-reset-before",
                "reset-before-cutoff",
                hide_ts,
                json.dumps({"training_reset_at": self.cutoff - 1_000}),
            ),
        )
        self.connection.execute(
            "INSERT INTO user_interactions VALUES (?, ?, 'hide', ?, ?)",
            (
                "hide-reset-after",
                "reset-after-cutoff",
                hide_ts,
                json.dumps({"training_reset_at": self.cutoff + 50_000}),
            ),
        )
        self._article("cur-unlabeled-after-reset", self.as_of - 1_000, "Fresh unlabeled card")
        self.connection.commit()

        temporal = self._export()
        row = next(r for r in temporal["rows"] if r["id"] == "new-open")
        temporal_avoided = {s["source"] for s in row["state"]["reader_profile"]["avoided_sources"]}
        self.assertNotIn("Pre Reset Source", temporal_avoided)
        self.assertIn("Post Reset Source", temporal_avoided)

        current = exporter.export_cohort(
            Namespace(
                input=str(self.db_path),
                profile="current",
                cutoff="2026-09-22T00:00:00Z",
                as_of=exporter.iso_timestamp(self.as_of),
                max_per_label=40,
                current_limit=80,
            )
        )
        cur_avoided = {
            s["source"] for s in current["rows"][0]["state"]["reader_profile"]["avoided_sources"]
        }
        self.assertNotIn("Pre Reset Source", cur_avoided)
        self.assertNotIn("Post Reset Source", cur_avoided)


class EvaluatorMetricTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("node"), "Node.js is required for evaluator summary test")
    def test_auc_gives_half_credit_for_tied_positive_negative_scores(self) -> None:
        cohort_hash = "fixture-cohort"
        experiment_hash = "fixture-experiment"
        records = [
            {
                "recordType": "run",
                "cohortHash": cohort_hash,
                "experimentHash": experiment_hash,
                "rowCount": 4,
                "provenance": {"fixture": True},
            }
        ]
        examples = [("p-tie", 1, 0.5), ("n-tie", 0, 0.5), ("p-high", 1, 0.9), ("n-low", 0, 0.1)]
        for row_id, label, score in examples:
            records.append(
                {
                    "recordType": "call",
                    "cohortHash": cohort_hash,
                    "experimentHash": experiment_hash,
                    "callKey": f"{row_id}-subq-compact-would_open",
                    "rowId": row_id,
                    "label": label,
                    "baseline": {"jevScore": None, "heuristic": None, "aiComposite": None},
                    "provider": "subq",
                    "variant": "compact",
                    "questionSet": "would_open",
                    "status": "ok",
                    "scores": {"would_open": score},
                }
            )
        with tempfile.TemporaryDirectory() as temp_dir:
            path = Path(temp_dir) / "records.jsonl"
            path.write_text("".join(json.dumps(record) + "\n" for record in records))
            completed = subprocess.run(
                [
                    "node",
                    "--experimental-strip-types",
                    str(EVALUATOR_PATH),
                    "--summarize",
                    str(path),
                ],
                check=True,
                capture_output=True,
                text=True,
                cwd=ROOT,
            )
        summary = json.loads(completed.stdout)
        metrics = summary["metrics"]["subq_compact"]
        self.assertEqual(metrics["auc"], 0.875)
        self.assertAlmostEqual(metrics["brier"], 0.13)

    def test_image_evaluator_retry_after_backoff_and_failure_limit(self) -> None:
        fixed_now_ms = 1_760_000_000_000
        future_http_date = email.utils.format_datetime(
            datetime.fromtimestamp((fixed_now_ms + 9_000) / 1000, tz=UTC),
            usegmt=True,
        )
        self.assertEqual(
            image_evaluator.retry_at_from_header("4", now_ms=fixed_now_ms),
            fixed_now_ms + 4_000,
        )
        self.assertEqual(
            image_evaluator.retry_at_from_header(future_http_date, now_ms=fixed_now_ms),
            fixed_now_ms + 9_000,
        )
        self.assertEqual(
            image_evaluator.compute_rate_limit_delay_ms(
                1,
                fixed_now_ms + 120_000,
                now_ms=fixed_now_ms,
                base_ms=1_000,
                max_ms=15_000,
            ),
            15_000,
        )

        class FakeResponse:
            def __init__(
                self, status: int, body: bytes, headers: dict[str, str] | None = None
            ) -> None:
                self.status = status
                self._body = body
                self._headers = {k.lower(): v for k, v in (headers or {}).items()}

            def getheader(self, name: str, default: str | None = None) -> str | None:
                return self._headers.get(name.lower(), default)

            def read(self, _amt: int | None = None) -> bytes:
                return self._body

        class FakeConnection:
            def __init__(self, response: FakeResponse) -> None:
                self._response = response

            def request(self, *_args: Any, **_kwargs: Any) -> None:
                pass

            def getresponse(self) -> FakeResponse:
                return self._response

            def close(self) -> None:
                pass

        questions = {
            "evidence_quality": {"type": "noul", "instructions": "ev", "criteria": {"a": "b"}},
            "hype_speculation": {"type": "noul", "instructions": "hy", "criteria": {"a": "b"}},
        }
        ok_payload = json.dumps(
            {
                "model": "subq-snap-preview",
                "answers": {
                    "evidence_quality": {"noul": 0.7},
                    "hype_speculation": {"noul": 0.2},
                },
            }
        ).encode("utf-8")
        responses = [
            FakeResponse(429, b"rate limited", {"Retry-After": "4"}),
            FakeResponse(429, b"rate limited", {"Retry-After": future_http_date}),
            FakeResponse(429, b"rate limited", {"Retry-After": "3600"}),
            FakeResponse(200, ok_payload),
        ]
        sleeps: list[float] = []
        result = image_evaluator.api_call(
            api_key="test-subq-key",
            state={"candidate": {"title": "Story"}},
            questions=questions,
            question_names=image_evaluator.TEXT_ONLY_QUESTION_NAMES,
            image=None,
            backoff_base_ms=1_000,
            backoff_max_ms=12_000,
            max_retries=3,
            sleep_fn=sleeps.append,
            now_ms_fn=lambda: fixed_now_ms,
            connection_factory=lambda: FakeConnection(responses.pop(0)),
        )
        self.assertEqual(result["status"], "ok")
        self.assertEqual(sleeps, [4.0, 9.0, 12.0])

        # Verify consecutive failure limit stops before the 4th row.
        with tempfile.TemporaryDirectory() as temp_dir:
            tmp = Path(temp_dir)
            key_path = tmp / "subq.key"
            key_path.write_text("subq-secret\n", encoding="utf-8")
            cohort_path = tmp / "cohort.json"
            cohort_path.write_text(
                json.dumps(
                    {
                        "provenance": {"fixture": True},
                        "rows": [
                            {"id": f"r{idx}", "state": {"candidate": {"title": f"Row {idx}"}}}
                            for idx in range(5)
                        ],
                    }
                ),
                encoding="utf-8",
            )
            questions_path = tmp / "questions.json"
            questions_path.write_text(json.dumps(questions), encoding="utf-8")
            output_path = tmp / "results.jsonl"
            call_count = 0

            def failing_conn() -> Any:
                nonlocal call_count
                call_count += 1
                return FakeConnection(FakeResponse(429, b"rate limited", {"Retry-After": "2"}))

            old_key_env = os.environ.get("SUBQ_API_KEY_FILE")
            old_retries_env = os.environ.get("EVAL_MAX_429_RETRIES")
            os.environ["SUBQ_API_KEY_FILE"] = str(key_path)
            os.environ["EVAL_MAX_429_RETRIES"] = "1"
            run_sleeps: list[float] = []
            try:
                exit_code = image_evaluator.run(
                    [
                        str(cohort_path),
                        str(output_path),
                        "--questions",
                        str(questions_path),
                        "--text-only",
                        "--limit",
                        "5",
                        "--backoff-base-ms",
                        "500",
                        "--max-backoff-ms",
                        "1500",
                    ],
                    sleep_fn=run_sleeps.append,
                    now_ms_fn=lambda: fixed_now_ms,
                    connection_factory=failing_conn,
                )
            finally:
                if old_key_env is None:
                    os.environ.pop("SUBQ_API_KEY_FILE", None)
                else:
                    os.environ["SUBQ_API_KEY_FILE"] = old_key_env
                if old_retries_env is None:
                    os.environ.pop("EVAL_MAX_429_RETRIES", None)
                else:
                    os.environ["EVAL_MAX_429_RETRIES"] = old_retries_env

            self.assertEqual(exit_code, 1)
            # 3 rows * (1 initial + 1 retry) = 6 HTTP attempts; rows 4 and 5 are skipped.
            self.assertEqual(call_count, 6)
            written = [
                rec
                for rec in image_evaluator.jsonl_records(output_path)
                if rec.get("recordType") == "call"
            ]
            self.assertEqual([rec["rowId"] for rec in written], ["r0", "r1", "r2"])
            # 3 in-call retry sleeps + 2 inter-call provider cooldown sleeps, all capped at 1.5s.
            self.assertEqual(run_sleeps, [1.5, 1.5, 1.5, 1.5, 1.5])

    @unittest.skipUnless(shutil.which("node"), "Node.js is required for TS evaluator backoff tests")
    def test_ts_evaluators_retry_after_backoff_and_per_provider_failure_limits(self) -> None:
        script = """
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as evalDecisions from './scripts/evaluate-decisions.ts';
import * as evalBatches from './scripts/evaluate-decision-batches.ts';

const fixedNow = 1_760_000_000_000;
const futureHttpDate = new Date(fixedNow + 9_000).toUTCString();

// 1. Direct Retry-After parser & bounded backoff checks
assert.equal(evalDecisions.parseRetryAfterMs('5', fixedNow), fixedNow + 5_000);
assert.equal(evalDecisions.parseRetryAfterMs(futureHttpDate, fixedNow), fixedNow + 9_000);
assert.equal(
  evalDecisions.computeRateLimitDelayMs(1, fixedNow + 120_000, fixedNow, {
    baseMs: 1_000,
    maxMs: 15_000,
  }),
  15_000,
);
assert.equal(
  evalDecisions.computeRateLimitDelayMs(3, undefined, fixedNow, {
    baseMs: 1_000,
    maxMs: 60_000,
  }),
  4_000,
);

const dir = mkdtempSync(join(tmpdir(), 'eval-429-test-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const jevKey = join(dir, 'jev.key');
const subqKey = join(dir, 'subq.key');
writeFileSync(jevKey, 'jev-test-secret\\n');
writeFileSync(subqKey, 'subq-test-secret\\n');
process.env.JEV_API_KEY_FILE = jevKey;
process.env.SUBQ_API_KEY_FILE = subqKey;

const baseRow = (id) => ({
  id,
  label: 1,
  state: {
    reader_profile: {
      positive_preferences: [],
      negative_preferences: [],
      preferred_sources: [],
      avoided_sources: [],
    },
    candidate: {
      title: `Candidate ${id}`,
      summary: 'Summary',
      topics: [],
    },
  },
  baseline: {
    jevScore: 0.5,
    heuristic: 50,
    aiComposite: 0.5,
    storedCombinedScore: 50,
  },
});

// 2. evaluate-decisions.ts: recovers from 429 with integer & HTTP-date Retry-After and caps sleep
const cohort1Path = join(dir, 'cohort1.json');
const out1Path = join(dir, 'out1.jsonl');
writeFileSync(cohort1Path, JSON.stringify({ provenance: {}, rows: [baseRow('row-1')] }));

const sleeps1 = [];
let subqAttempts1 = 0;
await evalDecisions.run(
  [cohort1Path, out1Path, '--variants', 'compact', '--max-backoff-ms', '12000'],
  {
    baseMs: 1_000,
    maxRetries: 3,
    nowImpl: () => fixedNow,
    sleepImpl: async (ms) => {
      sleeps1.push(ms);
    },
    fetchImpl: async (url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}'));
      const qNames = Object.keys(parsed.questions ?? {});
      if (String(url).includes('subq')) {
        subqAttempts1 += 1;
        if (subqAttempts1 === 1) {
          return new Response('rate limit', { status: 429, headers: { 'Retry-After': '4' } });
        }
        if (subqAttempts1 === 2) {
          return new Response('rate limit', {
            status: 429,
            headers: { 'Retry-After': futureHttpDate },
          });
        }
        if (subqAttempts1 === 3) {
          return new Response('rate limit', { status: 429, headers: { 'Retry-After': '3600' } });
        }
      }
      const answers = Object.fromEntries(qNames.map((q) => [q, { noul: 0.75 }]));
      return new Response(JSON.stringify({ model: parsed.model, answers }), { status: 200 });
    },
  },
);
assert.deepEqual(sleeps1, [4_000, 9_000, 12_000]);

// 3. evaluate-decisions.ts: interleaved jev successes do NOT reset subq consecutiveFailures
const cohort2Path = join(dir, 'cohort2.json');
const out2Path = join(dir, 'out2.jsonl');
writeFileSync(
  cohort2Path,
  JSON.stringify({
    provenance: {},
    rows: [baseRow('r1'), baseRow('r2'), baseRow('r3'), baseRow('r4')],
  }),
);
let subqFailedCalls = 0;
await assert.rejects(
  () =>
    evalDecisions.run([cohort2Path, out2Path, '--variants', 'compact'], {
      baseMs: 10,
      maxMs: 25,
      maxRetries: 1,
      nowImpl: () => fixedNow,
      sleepImpl: async () => {},
      fetchImpl: async (url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        const qNames = Object.keys(parsed.questions ?? {});
        if (String(url).includes('subq')) {
          subqFailedCalls += 1;
          return new Response('still limited', { status: 429, headers: { 'Retry-After': '2' } });
        }
        const answers = Object.fromEntries(qNames.map((q) => [q, { noul: 0.6 }]));
        return new Response(JSON.stringify({ model: parsed.model, answers }), { status: 200 });
      },
    }),
  /Three consecutive subq API calls failed/,
);
// Compact runs 2 subq configs per row; 3 failed calls * 2 attempts = 6 HTTP requests (stops on r2).
assert.equal(subqFailedCalls, 6);

// 4. evaluate-decision-batches.ts: Retry-After backoff recovery + per-provider failure limit
const batchCohortPath = join(dir, 'batch-cohort.json');
const batchOutPath = join(dir, 'batch-out.jsonl');
writeFileSync(
  batchCohortPath,
  JSON.stringify({
    rows: Array.from({ length: 16 }, (_, idx) => baseRow(`b-${idx}`)),
  }),
);
const batchSleeps = [];
let jevBatchCalls = 0;
let subqBatchAttempts = 0;
await assert.rejects(
  () =>
    evalBatches.run(
      [batchCohortPath, batchOutPath, '--batch-size', '4', '--max-backoff-ms', '10000'],
      {
        baseMs: 1_000,
        maxRetries: 1,
        nowImpl: () => fixedNow,
        sleepImpl: async (ms) => {
          batchSleeps.push(ms);
        },
        fetchImpl: async (url, init) => {
          const parsed = JSON.parse(String(init?.body ?? '{}'));
          const qNames = Object.keys(parsed.questions ?? {});
          if (String(url).includes('typesafe')) {
            jevBatchCalls += 1;
            if (jevBatchCalls === 1) {
              return new Response('jev 429', { status: 429, headers: { 'Retry-After': '3' } });
            }
            const answers = Object.fromEntries(qNames.map((q) => [q, { noul: 0.8 }]));
            return new Response(JSON.stringify({ model: parsed.model, answers }), { status: 200 });
          }
          subqBatchAttempts += 1;
          return new Response('subq 429', {
            status: 429,
            headers: { 'Retry-After': futureHttpDate },
          });
        },
      },
    ),
  /Three consecutive subq batch calls failed/,
);
// 4 batches exist (16 rows / 4), but subq stops on batch 3 (3 * 2 attempts = 6)
// despite jev succeeding.
assert.equal(subqBatchAttempts, 6);
assert.equal(batchSleeps[0], 3_000);
assert.ok(batchSleeps.includes(9_000));
assert.equal(readFileSync(batchOutPath, 'utf8').trim().split('\\n').length, 7);
"""
        completed = subprocess.run(
            ["node", "--experimental-strip-types", "--input-type=module", "-e", script],
            check=True,
            capture_output=True,
            text=True,
            cwd=ROOT,
        )
        self.assertEqual(completed.returncode, 0)

    @unittest.skipUnless(
        shutil.which("node"), "Node.js is required for TS evaluator redaction and 4xx stop tests"
    )
    def test_ts_evaluators_redact_400_bodies_secrets_and_stop_on_permanent_4xx(self) -> None:
        script = """
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as evalDecisions from './scripts/evaluate-decisions.ts';
import * as evalBatches from './scripts/evaluate-decision-batches.ts';

const fixedNow = 1_760_000_000_000;
assert.equal(evalBatches.parseRetryAfterMs('5', fixedNow), fixedNow + 5_000);
assert.equal(
  evalBatches.computeRateLimitDelayMs(2, undefined, fixedNow, {
    baseMs: 1_000,
    maxMs: 60_000,
  }),
  2_000,
);

const dir = mkdtempSync(join(tmpdir(), 'eval-4xx-redact-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const jevKey = join(dir, 'jev.key');
const subqKey = join(dir, 'subq.key');
writeFileSync(jevKey, 'jev-custom-secret\\n');
writeFileSync(subqKey, 'subq-custom-secret\\n');
process.env.JEV_API_KEY_FILE = jevKey;
process.env.SUBQ_API_KEY_FILE = subqKey;

const makeRow = (id, baseline) => ({
  id,
  label: 1,
  state: {
    reader_profile: {
      positive_preferences: [],
      negative_preferences: [],
      preferred_sources: [],
      avoided_sources: [],
    },
    candidate: {
      title: `Candidate ${id}`,
      summary: 'Summary',
      topics: [],
    },
  },
  baseline,
});

const numericBaseline = {
  jevScore: 0.5,
  heuristic: 50,
  aiComposite: 0.5,
  storedCombinedScore: 50,
};

const rawErrorPayload = JSON.stringify({
  error: 'invalid schema field',
  keyEcho: 'subq-custom-secret',
  authHeader: 'Bearer leaked-bearer-token-value',
  providerKey: 'sk-1234567890abcdef',
  callback: 'https://api.example.test/cb?api_key=query-secret-value',
});

// 1. evaluate-decisions.ts: immediate stop on HTTP 400, numeric status, redacted body
const decisionsCohortPath = join(dir, 'decisions-cohort.json');
const decisionsOutPath = join(dir, 'decisions-out.jsonl');
writeFileSync(
  decisionsCohortPath,
  JSON.stringify({
    provenance: {},
    rows: [makeRow('d1', numericBaseline), makeRow('d2', numericBaseline)],
  }),
);

let decisionsSubqCalls = 0;
let decisionsTotalCalls = 0;
await assert.rejects(
  () =>
    evalDecisions.run([decisionsCohortPath, decisionsOutPath, '--variants', 'compact'], {
      maxRetries: 3,
      nowImpl: () => fixedNow,
      sleepImpl: async () => {
        throw new Error('HTTP 400 must not sleep or retry');
      },
      fetchImpl: async (url, init) => {
        decisionsTotalCalls += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        const qNames = Object.keys(parsed.questions ?? {});
        if (String(url).includes('subq')) {
          decisionsSubqCalls += 1;
          return new Response(rawErrorPayload, { status: 400 });
        }
        const answers = Object.fromEntries(qNames.map((q) => [q, { noul: 0.7 }]));
        return new Response(JSON.stringify({ model: parsed.model, answers }), { status: 200 });
      },
    }),
  /subq returned HTTP 400; stopped before further calls/,
);
// Row d1 runs jev compact (ok) then subq compact (400 -> immediate stop before narrow & d2).
assert.equal(decisionsSubqCalls, 1);
assert.equal(decisionsTotalCalls, 2);

const decisionRecords = readFileSync(decisionsOutPath, 'utf8')
  .trim()
  .split('\\n')
  .map((line) => JSON.parse(line));
const decisionErrorRec = decisionRecords.find(
  (r) => r.recordType === 'call' && r.status === 'error',
);
assert.ok(decisionErrorRec);
assert.equal(decisionErrorRec.error.status, 400);
assert.match(decisionErrorRec.error.message, /^HTTP 400: .*invalid schema field/);
assert.match(decisionErrorRec.error.message, /\\[REDACTED\\]/);
for (const secret of [
  'subq-custom-secret',
  'leaked-bearer-token-value',
  'sk-1234567890abcdef',
  'query-secret-value',
]) {
  assert.ok(!decisionErrorRec.error.message.includes(secret), `Leaked ${secret}`);
}

// 2. evaluate-decision-batches.ts: nullable baselines, redacted 400 body, responseBytes, 4xx stop
const batchCohortPath = join(dir, 'batches-cohort.json');
const batchOutPath = join(dir, 'batches-out.jsonl');
writeFileSync(
  batchCohortPath,
  JSON.stringify({
    rows: Array.from({ length: 8 }, (_, idx) =>
      makeRow(`b-${idx}`, idx % 2 === 0 ? null : { custom: 'meta' }),
    ),
  }),
);

let batchSubqCalls = 0;
let batchTotalCalls = 0;
await assert.rejects(
  () =>
    evalBatches.run([batchCohortPath, batchOutPath, '--batch-size', '4'], {
      maxRetries: 3,
      nowImpl: () => fixedNow,
      sleepImpl: async () => {
        throw new Error('HTTP 400 must not sleep or retry');
      },
      fetchImpl: async (url, init) => {
        batchTotalCalls += 1;
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        const qNames = Object.keys(parsed.questions ?? {});
        if (String(url).includes('subq')) {
          batchSubqCalls += 1;
          return new Response(rawErrorPayload, { status: 400 });
        }
        const answers = Object.fromEntries(qNames.map((q) => [q, { noul: 0.8 }]));
        return new Response(JSON.stringify({ model: parsed.model, answers }), { status: 200 });
      },
    }),
  /subq returned HTTP 400; stopped before further calls/,
);
// Batch 0 runs jev (ok) then subq (400 -> immediate stop before batch 1).
assert.equal(batchSubqCalls, 1);
assert.equal(batchTotalCalls, 2);

const batchRecords = readFileSync(batchOutPath, 'utf8')
  .trim()
  .split('\\n')
  .map((line) => JSON.parse(line));
const batchErrorRec = batchRecords.find((r) => r.recordType === 'batch' && r.status === 'error');
assert.ok(batchErrorRec);
assert.equal(batchErrorRec.error.status, 400);
assert.equal(batchErrorRec.responseBytes, Buffer.byteLength(rawErrorPayload, 'utf8'));
assert.match(batchErrorRec.error.message, /^HTTP 400: .*invalid schema field/);
assert.match(batchErrorRec.error.message, /\\[REDACTED\\]/);
for (const secret of [
  'subq-custom-secret',
  'leaked-bearer-token-value',
  'sk-1234567890abcdef',
  'query-secret-value',
]) {
  assert.ok(!batchErrorRec.error.message.includes(secret), `Leaked ${secret}`);
}

// 3. HTTP 408 and 425 are neither retried inside a call nor treated as immediate 4xx stops
const transientCohortPath = join(dir, 'transient-4xx.json');
const transientOutPath = join(dir, 'transient-4xx.jsonl');
writeFileSync(
  transientCohortPath,
  JSON.stringify({
    rows: Array.from({ length: 12 }, (_, idx) => makeRow(`t-${idx}`, null)),
  }),
);
const transientStatuses = [408, 425, 408];
let transientSubqCalls = 0;
await assert.rejects(
  () =>
    evalBatches.run([transientCohortPath, transientOutPath, '--batch-size', '4'], {
      maxRetries: 2,
      nowImpl: () => fixedNow,
      sleepImpl: async () => {},
      fetchImpl: async (url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        const qNames = Object.keys(parsed.questions ?? {});
        if (String(url).includes('subq')) {
          const status = transientStatuses[transientSubqCalls] ?? 408;
          transientSubqCalls += 1;
          return new Response('transient timeout or early', { status });
        }
        const answers = Object.fromEntries(qNames.map((q) => [q, { noul: 0.6 }]));
        return new Response(JSON.stringify({ model: parsed.model, answers }), { status: 200 });
      },
    }),
  /Three consecutive subq batch calls failed/,
);
assert.equal(transientSubqCalls, 3);

// 4. CLI stderr redacts secrets in evaluate-decision-batches.ts
const cliRun = spawnSync(
  process.execPath,
  [
    '--experimental-strip-types',
    'scripts/evaluate-decision-batches.ts',
    '--bad-flag=subq-custom-secret:sk-9876543210fedcba',
  ],
  { encoding: 'utf8', env: process.env },
);
assert.equal(cliRun.status, 1);
assert.match(cliRun.stderr, /evaluate-decision-batches: Unknown option:/);
assert.match(cliRun.stderr, /\\[REDACTED\\]/);
assert.ok(!cliRun.stderr.includes('subq-custom-secret'));
assert.ok(!cliRun.stderr.includes('sk-9876543210fedcba'));
"""
        completed = subprocess.run(
            ["node", "--experimental-strip-types", "--input-type=module", "-e", script],
            check=True,
            capture_output=True,
            text=True,
            cwd=ROOT,
        )
        self.assertEqual(completed.returncode, 0)


if __name__ == "__main__":
    unittest.main()
