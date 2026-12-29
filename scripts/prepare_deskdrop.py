"""Prepare local evaluation inputs from the original DeskDrop v5 archive."""

import argparse
import csv
import hashlib
import io
import json
import re
from collections import defaultdict
from collections.abc import Iterator
from pathlib import Path
from typing import NamedTuple, TypedDict
from urllib.parse import urlsplit
from zipfile import ZipFile

SHA256 = "f1df93edb41fe706148a04567e61952429bcc042206758da64f17ee0f5654285"


class Article(NamedTuple):
    published: int
    sharer: str
    source: str
    title: str
    lead: str


class Event(NamedTuple):
    at: int
    session: str
    kind: str
    item: str


class Session(TypedDict):
    at: int
    ids: list[str]
    positives: list[str]


class Reader(TypedDict):
    history: list[dict[str, str | int]]
    sessions: list[Session]


def rows(archive: ZipFile, name: str) -> Iterator[dict[str, str]]:
    with archive.open(name) as raw, io.TextIOWrapper(raw, encoding="utf-8", newline="") as stream:
        yield from csv.DictReader(stream)


def plain(value: str) -> str:
    return " ".join(re.sub(r"(?i)(?:[a-z]+://|www\.)\S+", " ", value).split())


def opaque(item: str) -> str:
    return hashlib.sha256(item.encode()).hexdigest()


def replay(
    person: str, events: list[Event], articles: dict[str, Article], removed: dict[str, int]
) -> Reader | None:
    starts: dict[str, int] = {}
    first: dict[str, Event] = {}
    candidates: dict[str, set[str]] = defaultdict(set)
    positives: dict[str, set[str]] = defaultdict(set)

    # The first logged event sets the cutoff, even if its article is ineligible.
    for event in sorted(events, key=lambda e: e.at):
        at, session, kind, item = event
        start = starts.setdefault(session, at)
        article = articles.get(item)
        if not article or article.sharer == person or article.published >= at:
            continue
        if item in removed and removed[item] <= at:
            continue
        if kind == "VIEW" and item not in first:
            first[item] = event
            if article.published < start:
                candidates[session].add(item)
        elif kind in {"LIKE", "BOOKMARK"} and item in candidates[session]:
            if first[item].at < at:
                positives[session].add(item)

    sessions: list[Session] = []
    retained: set[str] = set()
    for session, ids in candidates.items():
        liked = positives[session]
        if not 0 < len(liked) < len(ids):
            continue
        start = starts[session]
        if sum(view.at < start for view in first.values()) < 5:
            continue
        retained.add(session)
        sessions.append(
            Session(at=start, ids=sorted(map(opaque, ids)), positives=sorted(map(opaque, liked)))
        )
    if not sessions:
        return None

    sessions.sort(key=lambda s: s["at"])
    # Include first views through the final evaluated session, even mid-session shares.
    last = max(event.at for event in events if event.session in retained)
    history: list[dict[str, str | int]] = []
    for item, view in first.items():
        if view.at > last:
            break
        article = articles[item]
        history.append(
            dict(
                id=opaque(item),
                title=article.title,
                lead=article.lead,
                source=article.source,
                published=article.published,
                opened=view.at,
            )
        )
    return Reader(history=history, sessions=sessions)


def prepare(archive: ZipFile) -> list[Reader]:
    articles: dict[str, Article] = {}
    removed: dict[str, int] = {}
    for row in rows(archive, "shared_articles.csv"):
        item = row["contentId"]
        at = int(row["timestamp"]) * 1000
        if row["eventType"] == "CONTENT REMOVED":
            removed[item] = min(at, removed.get(item, at))
        elif row["eventType"] == "CONTENT SHARED":
            if item in articles:
                raise ValueError("Expected a single share per content ID")
            articles[item] = Article(
                at,
                row["authorPersonId"],
                urlsplit(row["url"]).hostname or "",
                plain(row["title"]),
                plain(row["text"])[:300],
            )

    people: dict[str, list[Event]] = defaultdict(list)
    for row in rows(archive, "users_interactions.csv"):
        people[row["personId"]].append(
            Event(
                int(row["timestamp"]) * 1000, row["sessionId"], row["eventType"], row["contentId"]
            )
        )
    readers = []
    for person, events in people.items():
        reader = replay(person, events, articles, removed)
        if reader:
            readers.append(reader)
    return readers


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with args.archive.open("rb") as raw:
        if hashlib.file_digest(raw, "sha256").hexdigest() != SHA256:
            raise ValueError("Expected the original DeskDrop v5 ZIP")
        with ZipFile(raw) as archive:
            readers = prepare(archive)
    with args.output.open("x", encoding="utf-8") as out:
        json.dump(readers, out, ensure_ascii=False, separators=(",", ":"))
    print(f"{len(readers)} readers, {sum(len(r['sessions']) for r in readers)} sessions")


if __name__ == "__main__":
    main()
