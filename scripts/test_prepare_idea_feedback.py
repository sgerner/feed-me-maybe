"""Synthetic tests for the offline IDEA feedback preparation helper."""

import csv
import hashlib
import tempfile
import unittest
from pathlib import Path

from prepare_idea_feedback import Dataset, INTEREST_QUESTIONS, prepare, reader_split

RATING_FIELDS = [
    "_id",
    "articleId",
    "informfully_id",
    "articleQuestionId",
    "articleAnswer",
    "createdAt",
    "removedAt",
]
EVENT_FIELDS = [
    "_id",
    "articleId",
    "informfully_id",
    "createdAt",
    "removedAt",
]
STAMP = "2023-01-24 00:00:00"


def reader_for(split: str, suffix: str) -> str:
    for index in range(100_000):
        reader = f"{suffix}-{index}"
        if reader_split(reader) == split:
            return reader
    raise AssertionError(f"Could not find synthetic {split} reader")


class PrepareIdeaFeedbackTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.directory = Path(self.temporary.name)

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def write_csv(self, name: str, fields: list[str], rows: list[dict[str, str]]) -> None:
        with (self.directory / name).open("w", encoding="utf-8", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=fields)
            writer.writeheader()
            writer.writerows(rows)

    def dataset(
        self,
        ratings: list[dict[str, str]] | None = None,
        favourites: list[dict[str, str]] | None = None,
        bookmarks: list[dict[str, str]] | None = None,
    ) -> Dataset:
        self.write_csv("ratings.csv", RATING_FIELDS, ratings or [])
        self.write_csv("favourites.csv", EVENT_FIELDS, favourites or [])
        self.write_csv("bookmarks.csv", EVENT_FIELDS, bookmarks or [])
        return prepare(self.directory)

    def test_keeps_only_interest_answers_for_development_readers(self) -> None:
        dev = reader_for("dev", "reader")
        test = reader_for("test", "reader")
        rows = [
            {
                "_id": "a",
                "articleId": "article-a",
                "informfully_id": dev,
                "articleQuestionId": question,
                "articleAnswer": "1",
                "createdAt": STAMP,
                "removedAt": "NA",
            }
            for question in INTEREST_QUESTIONS
        ]
        rows.extend(
            [
                {
                    "_id": "comprehension",
                    "articleId": "article-b",
                    "informfully_id": dev,
                    "articleQuestionId": "wCJoa9Jwpte34MB8i",
                    "articleAnswer": "bad",
                    "createdAt": "malformed",
                    "removedAt": "NA",
                },
                {
                    "_id": "test-reader",
                    "articleId": "article-c",
                    "informfully_id": test,
                    "articleQuestionId": next(iter(INTEREST_QUESTIONS)),
                    "articleAnswer": "bad",
                    "createdAt": "malformed",
                    "removedAt": "NA",
                },
            ]
        )

        result = self.dataset(ratings=rows)

        self.assertEqual(result["split"], "dev")
        self.assertEqual(set(result), {"split", "readers"})
        self.assertEqual(list(result["readers"]), [hashlib.sha256(dev.encode()).hexdigest()])
        events = next(iter(result["readers"].values()))
        self.assertTrue(all(set(event) == {"id", "at", "removedAt", "kind"} for event in events))
        self.assertEqual(len(events), 8)
        self.assertEqual({event["kind"] for event in events}, {"like"})
        self.assertEqual({event["at"] for event in events}, {1_674_518_400_000})
        self.assertTrue(all(event["removedAt"] is None for event in events))
        self.assertEqual(
            {event["id"] for event in events},
            {hashlib.sha256(b"article-a").hexdigest()[:32]},
        )

    def test_maps_actions_preserves_toggles_and_skips_same_second_withdrawals(self) -> None:
        dev = reader_for("dev", "events")
        ratings = [
            {
                "_id": "rating",
                "articleId": "shared-article",
                "informfully_id": dev,
                "articleQuestionId": next(iter(INTEREST_QUESTIONS)),
                "articleAnswer": "-1",
                "createdAt": "2023-01-24 00:00:02",
                "removedAt": "2023-01-24 00:01:02",
            },
            {
                "_id": "same-second",
                "articleId": "ignored",
                "informfully_id": dev,
                "articleQuestionId": next(iter(INTEREST_QUESTIONS)),
                "articleAnswer": "1",
                "createdAt": STAMP,
                "removedAt": STAMP,
            },
        ]
        favourites = [
            {
                "_id": "favourite",
                "articleId": "shared-article",
                "informfully_id": dev,
                "createdAt": "2023-01-24 00:00:01",
                "removedAt": "NA",
            },
            {
                "_id": "toggle",
                "articleId": "shared-article",
                "informfully_id": dev,
                "createdAt": "2023-01-24 00:00:03",
                "removedAt": "NA",
            },
        ]
        bookmarks = [
            {
                "_id": "bookmark",
                "articleId": "another-article",
                "informfully_id": dev,
                "createdAt": "2023-01-24 00:00:02",
                "removedAt": "NA",
            }
        ]

        events = next(iter(self.dataset(ratings, favourites, bookmarks)["readers"].values()))

        self.assertEqual(
            [event["kind"] for event in events], ["favourite", "dislike", "bookmark", "favourite"]
        )
        self.assertEqual(events[1]["removedAt"], 1_674_518_462_000)
        self.assertEqual(events[0]["id"], events[1]["id"])
        self.assertEqual(events[0]["id"], events[3]["id"])

    def test_explicit_test_split_selects_test_readers(self) -> None:
        test = reader_for("test", "test-reader")
        row = {
            "_id": "rating",
            "articleId": "article",
            "informfully_id": test,
            "articleQuestionId": next(iter(INTEREST_QUESTIONS)),
            "articleAnswer": "1",
            "createdAt": STAMP,
            "removedAt": "NA",
        }
        self.dataset(ratings=[row])

        result = prepare(self.directory, "test")

        self.assertEqual(result["split"], "test")
        self.assertEqual(list(result["readers"]), [hashlib.sha256(test.encode()).hexdigest()])

    def test_rejects_reversed_removal_time(self) -> None:
        row = {
            "_id": "rating",
            "articleId": "article",
            "informfully_id": reader_for("dev", "bad-time"),
            "articleQuestionId": next(iter(INTEREST_QUESTIONS)),
            "articleAnswer": "1",
            "createdAt": "2023-01-24 00:00:02",
            "removedAt": STAMP,
        }
        self.write_csv("ratings.csv", RATING_FIELDS, [row])
        self.write_csv("favourites.csv", EVENT_FIELDS, [])
        self.write_csv("bookmarks.csv", EVENT_FIELDS, [])

        with self.assertRaisesRegex(ValueError, "precedes"):
            prepare(self.directory)


if __name__ == "__main__":
    unittest.main()
