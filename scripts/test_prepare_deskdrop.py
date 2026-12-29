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
        self.assertEqual([a["title"] for a in reader["history"]], list("abcdefghk"))
        self.assertEqual(
            reader["sessions"],
            [{"at": 10, "ids": sorted(map(opaque, "fgh")), "positives": [opaque("f")]}],
        )
        events[0] = Event(10, "concurrent", "VIEW", "a")
        self.assertIsNone(replay("self", events, articles, {"h": 16, "i": 17}))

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
        with ZipFile(io.BytesIO(), "w") as archive:
            archive.writestr("shared_articles.csv", articles)
            archive.writestr("users_interactions.csv", actions)
            (reader,) = prepare(archive)
        self.assertEqual(
            reader["history"][0],
            {
                "title": "Olá, mundo",
                "lead": "Oi dia",
                "source": "news.test",
                "published": 1000,
                "opened": 2000,
                "id": opaque("a"),
            },
        )
        self.assertEqual(reader["sessions"][0]["at"], 7000)
        self.assertEqual(reader["sessions"][0]["positives"], [opaque("g")])
        for excluded in ("reader", "writer", "device", "https://", "someone"):
            self.assertNotIn(excluded, json.dumps(reader))
