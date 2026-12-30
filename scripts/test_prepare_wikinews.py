import bz2
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from prepare_wikinews import lead, prepare


def page(key: str, title: str, body: str, date: str = "May 8, 2008") -> str:
    return (
        f"<page><id>{key}</id><ns>0</ns><title>{title}</title><revision><text>"
        "{{date|" + date + "}}\n" + body + "\n{{publish}}"
        "</text></revision></page>"
    )


class WikinewsTest(unittest.TestCase):
    def test_lead_omits_navigation_and_sources(self) -> None:
        text = (
            "{{banner|ignore}}\n[[File:pic|left|thumb|Not a lead]]\n"
            "The [[report|brief]] at {{w|Geneva}}.\n== Sources ==\nOutside evidence."
        )
        self.assertEqual(lead(text), "The brief at Geneva.")
        self.assertEqual(len(lead("a" * 800)), 480)

    def test_separates_editorial_links_and_years(self) -> None:
        text = (
            "Public lead.\n== Related news ==\n"
            "*{{Wikinews|title=Polar_ice|date=May 6, 2008}}\n"
            "*{{wikinews|title=Polar ice}}\n*{{wikinews|title=Late story}}\n"
            "== Sources ==\n*{{wikinews|title=Outside item}}\n"
        )
        contents = (
            '<mediawiki xmlns="https://example.com/mediawiki">'
            + page("1", "Latest", text)
            + page("2", "Polar ice", "Old news.", "May 6, 2008")
            + page("3", "Outside item", "Unrelated.", "May 4, 2008")
            + page("4", "Late story", "Newer.", "January 1, 2013")
            + page("5", "Invalid", "No valid date.", "February 31, 2007")
            + page("6", "Draft", "Unpublished.").replace("{{publish}}", "")
            + "</mediawiki>"
        )
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "fixture.bz2"
            path.write_bytes(bz2.compress(contents.encode()))
            rows = prepare(path, "dev")
            self.assertEqual([row["id"] for row in rows], ["3", "2", "1"])
            self.assertEqual(rows[2]["summary"], "Public lead.")
            self.assertEqual(rows[2]["targets"], ["2"])
            self.assertEqual([row["id"] for row in prepare(path, "test")], ["4"])
