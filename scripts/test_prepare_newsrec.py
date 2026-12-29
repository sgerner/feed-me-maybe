import io
import json
import unittest
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

from prepare_newsrec import Vote, displayed, milliseconds, opaque, prepare, replay, timestamp

START = timestamp("2020-01-01T00:00:00.123800+00:00")
AT = milliseconds(START)
TITLES = {str(i): f"Story {i}" for i in range(101)}
BATCH = [("False", str(i)) for i in range(20)]


class NewsRecTest(unittest.TestCase):
    def test_only_exact_shown_lists_at_the_first_generation(self) -> None:
        pool = [("False", str(i)) for i in range(100)]
        shown = [("True", str(i)) for i in range(80, 100)]
        self.assertEqual(displayed((shown + pool)[::-1]), {str(i) for i in range(80, 100)})
        votes = [Vote(AT - 1, "50", 1)]
        for invalid in [
            pool,
            shown,
            pool + shown + [shown[0]],
            pool + shown[1:] + [("True", "100")],
            pool[:-1] + shown,
            BATCH[:-1] + [BATCH[0]],
            BATCH + [("unknown", "20")],
        ]:
            lists = {START + timedelta(seconds=10): BATCH, START: invalid}
            self.assertIsNone(replay(lists, votes, TITLES))

    def test_cutoffs_and_independent_vote_windows(self) -> None:
        self.assertEqual(AT, 1_577_836_800_123)
        self.assertEqual(timestamp("2019-12-31 21:00:00.123800-03:00"), START)
        with self.assertRaises(ValueError):
            timestamp("2020-01-01T00:00:00")
        votes = [
            Vote(AT - 4, "21", -1),
            Vote(AT - 4, "20", 1),
            Vote(AT - 3, "20", 1),
            Vote(AT - 3, "22", -1),
            Vote(AT - 2, "22", 1),
            Vote(AT - 2, "23", 0),
            Vote(AT - 1, "23", 1),
            Vote(AT, "24", 1),
            Vote(AT, "0", 1),
            Vote(AT + 1, "20", -1),  # Later change cannot cancel training.
            Vote(AT + 1, "1", 1),
            Vote(AT + 2, "1", 1),
            Vote(AT + 1, "2", -1),
            Vote(AT + 2, "3", 1),
            Vote(AT + 4, "3", -1),
            Vote(AT + 3, "4", 0),
            Vote(AT + 4, "4", -1),
            Vote(AT + 5, "5", 1),
            Vote(AT + 5, "2", 1),  # Outside this list's outcome window.
            Vote(AT + 86_400_000, "6", 1),
        ]
        lists = {START: BATCH, START + timedelta(milliseconds=5): BATCH[:1]}
        reader = replay(lists, votes[::-1], TITLES)
        assert reader is not None
        self.assertEqual(
            reader["history"],
            [
                {"at": AT - 4, "id": "20", "type": "thumbs_up"},
                {"at": AT - 4, "id": "21", "type": "thumbs_down"},
            ],
        )
        self.assertEqual(reader["positives"], ["1"])
        self.assertEqual(reader["negatives"], ["2"])
        full_day = replay({START: BATCH}, votes, TITLES)
        assert full_day is not None
        self.assertEqual(full_day["positives"], ["1", "5"])
        self.assertEqual(full_day["negatives"], [])
        # Separate generations can round to the same millisecond.
        lists = {START: BATCH, START + timedelta(microseconds=1): BATCH}
        tied = replay(lists, votes, TITLES)
        assert tied is not None
        self.assertEqual(tied["positives"] + tied["negatives"], [])

    def test_all_candidates_must_be_unseen_and_have_titles(self) -> None:
        lists = {START: BATCH}
        votes = [Vote(AT - 1, "20", 1)]
        self.assertIsNone(replay(lists, [], TITLES))
        self.assertIsNone(replay(lists, votes, {k: v for k, v in TITLES.items() if k != "3"}))
        self.assertIsNone(replay(lists, votes + [Vote(AT - 2, "4", -1)], TITLES))
        self.assertIsNone(replay(lists, votes, TITLES | {"20": "  STORY\t1 "}))

    def test_reader_split_title_decoding_and_private_output(self) -> None:
        files = {
            "news.csv": (
                "id\ttitulo_original\tconteudo\ttitulo\n"
                + "".join(f"{i}\tOlá, Brasil {i}\tprivate\tunused\n" for i in range(22))
            ).encode()
            + b'22\t"Earlier  headline"\t"bad\xff\nbytes"\tunused\n',
            "recLists.csv": (
                "user_id\tgenerated_when\tdiversifed\tnews_id\n"
                + "".join(
                    f"{person}\t{START.isoformat()}\tFalse\t{i}\n"
                    for person in ("reader", "reader2")
                    for i in reversed(range(20))
                )
            ).encode(),
            "news_ratings.csv": (b"ratings_id\tnews_id\na\t22\nb\t1\nc\t20\nd\t2\nd\t3\n"),
            "ratings.csv": (
                b"id\tuser_id\trating_when\trating\n"
                b"a\treader\t2020-01-01T00:00:00.122999Z\t1\n"
                b"b\treader\t2020-01-01T00:00:00.124Z\t1\n"
                b"c\treader2\t2020-01-01T00:00:00.122Z\t-1\n"
                b"d\treader\t2020-01-01T00:00:00.125Z\t-1\n"
            ),
        }

        def open_tsv(path: Path, *, encoding: str, errors: str, newline: str) -> io.TextIOWrapper:
            return io.TextIOWrapper(io.BytesIO(files[path.name]), encoding, errors, newline)

        with patch.object(Path, "open", autospec=True, side_effect=open_tsv):
            dev = prepare(Path())
            test = prepare(Path(), "test")
            files["news.csv"] = files["news.csv"].replace(b"Brasil 4", b"Brasil \xff")
            self.assertEqual(prepare(Path())["readers"], [])
        (reader,) = dev["readers"]
        (other,) = test["readers"]
        self.assertEqual(reader["ids"], sorted(opaque(str(i)) for i in range(20)))
        self.assertEqual(reader["positives"], [opaque("1")])
        self.assertEqual(reader["negatives"], [])
        self.assertEqual(
            reader["history"], [{"id": opaque("22"), "at": AT - 1, "type": "thumbs_up"}]
        )
        self.assertEqual(other["positives"], [])
        self.assertEqual(other["history"][0]["type"], "thumbs_down")
        self.assertEqual(dev["titles"][opaque("22")], "Earlier headline")
        self.assertNotIn(opaque("20"), dev["titles"])
        for excluded in ('"reader"', "reader2", "private", "unused", "bytes"):
            self.assertNotIn(excluded, json.dumps(dev))
