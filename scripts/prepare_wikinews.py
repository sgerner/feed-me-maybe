"""Extract dated article leads and editorial links from the English Wikinews archive."""

import argparse
import bz2
import hashlib
import html
import json
import re
from datetime import datetime
from pathlib import Path
from typing import TypedDict
from xml.etree import ElementTree

SHA256 = "244b51017405cfab4433b8ddb68d7a20be837d219f2569a7b27224ab11a14a1b"
DATE = re.compile(r"\{\{\s*date\s*\|\s*([A-Z][a-z]+ \d{1,2}, \d{4})\s*(?:\}|\|)", re.I)
PUBLISHED = re.compile(r"\{\{\s*publish\s*(?:\||\})", re.I)
RELATED = re.compile(r"^==\s*related (?:news|stories|articles)\s*==[ \t]*$", re.I | re.M)
SECTION = re.compile(r"^==[^=].*?==\s*$", re.M)
LINK = re.compile(r"\{\{\s*wikinews\s*\|[^}]*?title\s*=\s*([^|}\n]+)", re.I)


class Article(TypedDict):
    id: str
    date: str
    title: str
    summary: str
    targets: list[str]


def normalize(title: str) -> str:
    return " ".join(html.unescape(title.replace("_", " ")).split()).casefold()


def lead(text: str) -> str:
    # Only the opening prose. Remove structural markup without following links.
    text = SECTION.split(text, 1)[0][:4096]
    text = re.sub(r"<!--.*?(?:-->|\Z)", "", text, flags=re.S)
    text = re.sub(
        r"\[\[(?:file|image|category):.*?(?:\]\]\s*(?:\n|$)|\Z)", "", text, flags=re.S | re.I
    )
    text = re.sub(r"\[\[[^|\]]*\|([^\]]+)\]\]", r"\1", text)
    text = re.sub(r"\{\{(?:w|wikt|wikipedia)\|(?:[^|{}]+\|)?([^{}|]+)\}\}", r"\1", text, flags=re.I)
    for _ in range(4):
        text = re.sub(r"\{\{[^{}]*\}\}", " ", text)
    text = re.sub(r"\[https?://[^\s\]]+", "", text)
    text = re.sub(r"<[^>]+>", " ", text)
    text = " ".join(
        line for line in text.splitlines() if not line.lstrip().startswith(("{", "|", "*", "#"))
    )
    plain = html.unescape(text.replace("''", "").replace("[", "").replace("]", ""))
    return " ".join(plain.split())[:480]


def prepare(path: Path, split: str) -> list[Article]:
    titles: dict[str, str] = {}
    articles: list[Article] = []
    with bz2.open(path, "rb") as stream:
        for _, page in ElementTree.iterparse(stream):
            if not page.tag.endswith("}page"):
                continue
            if page.findtext("{*}ns") != "0" or page.find("{*}redirect") is not None:
                page.clear()
                continue
            body = page.findtext(".//{*}text") or ""
            title = page.findtext("{*}title") or ""
            key = page.findtext("{*}id")
            page.clear()
            match = DATE.search(body[:2500])
            if not key or not title or not match or not PUBLISHED.search(body):
                continue
            try:
                date = datetime.strptime(match[1], "%B %d, %Y").date()
            except ValueError:
                continue
            if (date.year < 2013) != (split == "dev"):
                continue
            titles[normalize(title)] = key
            parts = RELATED.split(body, 1)
            links = LINK.findall(SECTION.split(parts[1], 1)[0]) if len(parts) > 1 else []
            articles.append(
                Article(
                    id=key,
                    date=date.isoformat(),
                    title=title,
                    summary=lead(parts[0]),
                    targets=[normalize(link) for link in links],
                )
            )
    for row in articles:
        row["targets"] = list(dict.fromkeys(titles[k] for k in row["targets"] if k in titles))
    return sorted(articles, key=lambda x: (x["date"], x["id"]))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--split", choices=("dev", "test"), default="dev")
    args = parser.parse_args()
    with args.archive.open("rb") as raw:
        if hashlib.file_digest(raw, "sha256").hexdigest() != SHA256:
            raise ValueError("Expected the original enwikinews-20261201-pages-articles.xml.bz2")
    articles = prepare(args.archive, args.split)
    with args.output.open("x", encoding="utf-8") as out:
        json.dump({"split": args.split, "articles": articles}, out, ensure_ascii=False)
    print(f"{args.split}: {len(articles)} articles")


if __name__ == "__main__":
    main()
