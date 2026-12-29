import io
import json
import unittest
from zipfile import ZipFile

from prepare_deskdrop import Article, Event, opaque, prepare, replay


class DeskDropTest(unittest.TestCase):
    def test_session_cutoff_and_outcomes(self) -> None:
        articles = {i: Article(1, "other", "example.org", i, "") for i in "abcdefghijk"}
        articles["j"] = articles["j"]._replace(sharer="self")
        articles["k"] = articles["k"]._replace(published=11)
        events = [Event(t, "past", "VIEW", i) for t, i in enumerate("abcde", 2)]
        events.extend(
            [
                Event(10, "now", "FOLLOW", "missing"),
                Event(11, "now", "VIEW", "f"),
                Event(12, "now", "LIKE", "f"),
                Event(13, "now", "VIEW", "g"),
                Event(13, "now", "BOOKMARK", "g"),
                Event(14, "later", "LIKE", "g"),
                Event(15, "now", "VIEW", "h"),
                Event(16, "now", "LIKE", "h"),
                Event(17, "now", "VIEW", "i"),
                Event(18, "now", "VIEW", "j"),
                Event(19, "now", "VIEW", "k"),
                Event(20, "now", "VIEW", "a"),
            ]
        )
        reader = replay("self", events[::-1], articles, {"h": 16, "i": 17})
        assert reader is not None
        self.assertEqual([a["id"] for a in reader["history"]], list(map(opaque, "abcdefgh")))
        self.assertEqual(reader["own"], [opaque("j")])
        self.assertEqual(
            reader["sessions"],
            [{"at": 10, "ids": sorted(map(opaque, "fgh")), "positives": [opaque("f")]}],
        )
        events[0] = Event(10, "concurrent", "VIEW", "a")
        self.assertIsNone(replay("self", events, articles, {"h": 16, "i": 17}))

    def test_dated_feedback_is_independent_of_labels(self) -> None:
        articles = {i: Article(1, "other", "example.org", i, "") for i in "abcdefghij"}
        articles["j"] = articles["j"]._replace(sharer="self")
        articles["c"] = articles["c"]._replace(published=3)
        events = [Event(t, "past", "VIEW", i) for t, i in enumerate("abcde", 2)]
        events.extend(
            [
                Event(3, "past", "LIKE", "c"),  # Not yet shared or viewed.
                Event(5, "past", "LIKE", "d"),  # Tied with view.
                Event(7, "past", "BOOKMARK", "b"),
                Event(8, "past", "BOOKMARK", "b"),  # Already saved.
                Event(8, "past", "VIEW", "j"),
                Event(9, "past", "LIKE", "j"),  # Own share.
                Event(9, "past", "LIKE", "a"),  # Removed now.
                Event(10, "first", "VIEW", "f"),
                Event(11, "first", "VIEW", "g"),
                Event(12, "other", "LIKE", "g"),  # History only.
                Event(13, "second", "VIEW", "h"),
                Event(14, "first", "LIKE", "f"),  # Label only, after final cutoff.
                Event(15, "second", "VIEW", "i"),
                Event(16, "second", "BOOKMARK", "i"),
            ]
        )
        reader = replay("self", events[::-1], articles, {"a": 9})
        assert reader is not None
        self.assertEqual(
            [a for a in reader["history"] if a["type"] != "open"],
            [
                {"at": 7, "id": opaque("b"), "type": "save"},
                {"at": 12, "id": opaque("g"), "type": "thumbs_up"},
            ],
        )
        self.assertEqual(
            [s["positives"] for s in reader["sessions"]], [[opaque("f")], [opaque("i")]]
        )

    def test_archive_metadata_and_reader_isolation(self) -> None:
        articles = "timestamp,eventType,contentId,authorPersonId,url,title,text\n"
        actions = "timestamp,eventType,contentId,personId,sessionId,userAgent\n"
        for n, item in enumerate("abcdefg", 2):
            articles += (
                f'1,CONTENT SHARED,{item},writer,https://news.test/path,"Olá, mundo",'
                '"Oi\nhttps://example.org/test dia"\n'
            )
            session = "past" if n < 7 else "now"
            actions += f"{n},VIEW,{item},reader,{session},device\n"
        actions += "9,BOOKMARK,g,reader,now,device\n10,LIKE,f,someone,now,device\n"
        articles += "9,CONTENT REMOVED,a,writer,,,\n"
        articles += "2,CONTENT SHARED,background,reader,https://news.test,Story,Text\n"
        for n, item in enumerate("abcdefg", 2):
            session = "past" if n < 7 else "now"
            actions += f"{n},VIEW,{item},reader2,{session},device\n"
        actions += "9,LIKE,f,reader2,now,device\n"
        with ZipFile(io.BytesIO(), "w") as archive:
            archive.writestr("shared_articles.csv", articles)
            archive.writestr("users_interactions.csv", actions)
            dev = prepare(archive)
            test = prepare(archive, "test")
            combined = prepare(archive, "all")
        (reader,) = dev["readers"]
        (second,) = test["readers"]
        self.assertEqual(combined["readers"], [reader, second])
        self.assertEqual(second["sessions"][0]["positives"], [opaque("f")])
        self.assertEqual(reader["own"], [opaque("background")])
        self.assertEqual(second["own"], [])
        self.assertEqual(len(combined["catalog"]), 8)
        self.assertEqual(
            dev["catalog"][0],
            {
                "title": "Olá, mundo",
                "lead": "Oi dia",
                "source": "news.test",
                "published": 1000,
                "removed": 9000,
                "id": opaque("a"),
            },
        )
        self.assertEqual(reader["history"][0], {"id": opaque("a"), "at": 2000, "type": "open"})
        self.assertEqual(reader["sessions"][0]["at"], 7000)
        self.assertEqual(reader["sessions"][0]["positives"], [opaque("g")])
        for excluded in (
            '"reader"',
            "reader2",
            "writer",
            "device",
            "https://",
            "someone",
            "past",
            "now",
        ):
            self.assertNotIn(excluded, json.dumps(combined))
