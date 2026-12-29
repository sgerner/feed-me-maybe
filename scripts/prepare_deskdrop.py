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


class Action(TypedDict):
    at: int
    id: str
    type: str


class Reader(TypedDict):
    history: list[Action]
    sessions: list[Session]
    own: list[str]


class Dataset(TypedDict):
    split: str
    catalog: list[dict[str, str | int | None]]
    readers: list[Reader]


def rows(archive: ZipFile, name: str) -> Iterator[dict[str, str]]:
    with archive.open(name) as raw, io.TextIOWrapper(raw, encoding="utf-8", newline="") as stream:
        yield from csv.DictReader(stream)


def plain(value: str) -> str:
    return " ".join(re.sub(r"(?i)(?:[a-z]+://|www\.)\S+", " ", value).split())


def opaque(item: str) -> str:
    return hashlib.sha256(item.encode()).hexdigest()


def reader_split(person: str) -> str:
    return "dev" if hashlib.sha256(person.encode()).digest()[0] < 64 else "test"


def replay(
    person: str, events: list[Event], articles: dict[str, Article], removed: dict[str, int]
) -> Reader | None:
    starts: dict[str, int] = {}
    first: dict[str, Event] = {}
    history: list[Action] = []
    feedback: set[tuple[str, str]] = set()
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
            history.append(Action(at=at, id=opaque(item), type="open"))
            if article.published < start:
                candidates[session].add(item)
        elif kind in {"LIKE", "BOOKMARK"} and item in first and first[item].at < at:
            # Labels are session-local. History can learn from a later session too.
            if item in candidates[session]:
                positives[session].add(item)
            if (item, kind) not in feedback:
                feedback.add((item, kind))
                action = "thumbs_up" if kind == "LIKE" else "save"
                history.append(Action(at=at, id=opaque(item), type=action))

    sessions: list[Session] = []
    if len(first) < 5:
        return None
    fifth_view = list(first.values())[4].at
    for session, ids in candidates.items():
        liked = positives[session]
        if not 0 < len(liked) < len(ids):
            continue
        start = starts[session]
        if fifth_view >= start:
            continue
        sessions.append(
            Session(at=start, ids=sorted(map(opaque, ids)), positives=sorted(map(opaque, liked)))
        )
    if not sessions:
        return None

    sessions.sort(key=lambda s: s["at"])
    # Candidate first-view times are needed for validation, never for scoring.
    cutoff = sessions[-1]["at"]
    evaluated = {item for session_row in sessions for item in session_row["ids"]}
    return Reader(
        history=[
            a for a in history if a["at"] < cutoff or (a["type"] == "open" and a["id"] in evaluated)
        ],
        sessions=sessions,
        own=[opaque(i) for i, a in articles.items() if a.sharer == person and a.published < cutoff],
    )


def prepare(archive: ZipFile, split: str = "dev") -> Dataset:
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
        if split != "all" and reader_split(row["personId"]) != split:
            continue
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
    # Store each share once. Keep author identifiers out of the prepared file.
    cutoff = max((r["sessions"][-1]["at"] for r in readers), default=0)
    catalog: list[dict[str, str | int | None]] = [
        dict(
            id=opaque(item),
            title=a.title,
            lead=a.lead,
            source=a.source,
            published=a.published,
            removed=removed.get(item),
        )
        for item, a in articles.items()
        if a.published < cutoff and (item not in removed or a.published < removed[item])
    ]
    return Dataset(split=split, catalog=catalog, readers=readers)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--split", choices=("dev", "test", "all"), default="dev")
    args = parser.parse_args()
    with args.archive.open("rb") as raw:
        if hashlib.file_digest(raw, "sha256").hexdigest() != SHA256:
            raise ValueError("Expected the original DeskDrop v5 ZIP")
        with ZipFile(raw) as archive:
            dataset = prepare(archive, args.split)
    with args.output.open("x", encoding="utf-8") as out:
        json.dump(dataset, out, ensure_ascii=False, separators=(",", ":"))
    readers = dataset["readers"]
    print(
        f"{args.split}: {len(readers)} readers, {sum(len(r['sessions']) for r in readers)} sessions"
    )


if __name__ == "__main__":
    main()
