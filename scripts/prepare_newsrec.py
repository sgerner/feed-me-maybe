"""Prepare first-list title and rating comparisons from the NewsREC v1 study."""

import argparse
import csv
import hashlib
import json
import unicodedata
from collections import defaultdict
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import NamedTuple, TypedDict

SHA256 = {
    "news.csv": "7a0ddff88792b0ac3f90ef380af5a1c325d65fee65ef67512d8a91b6c9b9e4a6",
    "news_ratings.csv": "432c1099ba9a4a0c0157928ccfdff6f3a9658073a158aa35107f96ea4a82e122",
    "ratings.csv": "188d0411118bde745bb875a5d8d549b0ed03ee4211efc50f8157c3f8e087dc3b",
    "recLists.csv": "68e232dd20770d0cdc1ca0ce0340174b746fe784fbd292f92666597dd879d43e",
}

type Lists = dict[datetime, list[tuple[str, str]]]


class Vote(NamedTuple):
    at: int
    item: str
    sign: int


class Action(TypedDict):
    at: int
    id: str
    type: str


class Reader(TypedDict):
    at: int
    history: list[Action]
    ids: list[str]
    positives: list[str]
    negatives: list[str]


class Dataset(TypedDict):
    split: str
    titles: dict[str, str]
    readers: list[Reader]


def rows(directory: Path, name: str) -> Iterator[dict[str, str]]:
    # Some unused HTML in news.csv is not valid UTF-8. Reject damaged titles below.
    errors = "replace" if name == "news.csv" else "strict"
    with (directory / name).open(encoding="utf-8", errors=errors, newline="") as stream:
        yield from csv.DictReader(stream, delimiter="\t")


def opaque(item: str) -> str:
    return hashlib.sha256(item.encode()).hexdigest()


def reader_split(person: str) -> str:
    return "dev" if hashlib.sha256(person.encode()).digest()[0] < 64 else "test"


def timestamp(value: str) -> datetime:
    instant = datetime.fromisoformat(value)
    if instant.tzinfo is None:
        raise ValueError("Expected a timezone-aware NewsREC timestamp")
    return instant


def milliseconds(instant: datetime) -> int:
    return (instant - datetime(1970, 1, 1, tzinfo=UTC)) // timedelta(milliseconds=1)


def displayed(batch: list[tuple[str, str]]) -> set[str]:
    # A diversified list is stored alongside its unseen 100-story input pool.
    pool = {item for flag, item in batch if flag == "False"}
    shown = {item for flag, item in batch if flag == "True"}
    if len(batch) != len(pool) + len(shown):
        return set()
    if len(pool) == 20 and not shown:
        return pool
    if len(pool) == 100 and len(shown) == 20 and shown <= pool:
        return shown
    return set()


def unambiguous(votes: list[Vote]) -> list[Vote]:
    first: dict[str, Vote] = {}
    excluded: set[str] = set()
    for vote in sorted(votes):
        initial = first.setdefault(vote.item, vote)
        if vote.sign not in {-1, 1} or initial.sign != vote.sign:
            excluded.add(vote.item)
    return [v for v in first.values() if v.item not in excluded]


def normalized(title: str) -> str:
    return unicodedata.normalize("NFKC", " ".join(title.split())).casefold()


def replay(lists: Lists, votes: list[Vote], titles: dict[str, str]) -> Reader | None:
    # Group exact instants before rounding. Even a malformed second list ends observation.
    start, *later = sorted(lists)
    ids = displayed(lists[start])
    if not ids or not ids <= titles.keys():
        return None
    at = milliseconds(start)
    end = milliseconds(min([start + timedelta(days=1), *later]))
    prior = [v for v in votes if v.at < at and v.item in titles]
    candidates = {normalized(titles[item]) for item in ids}
    if any(normalized(titles[v.item]) in candidates for v in prior):
        return None

    history = [
        Action(at=v.at, id=v.item, type="thumbs_up" if v.sign == 1 else "thumbs_down")
        for v in unambiguous(prior)
    ]
    if not history:
        return None
    outcomes = unambiguous([v for v in votes if at < v.at < end and v.item in ids])
    return Reader(
        at=at,
        history=history,
        ids=sorted(ids),
        positives=sorted(v.item for v in outcomes if v.sign == 1),
        negatives=sorted(v.item for v in outcomes if v.sign == -1),
    )


def prepare(directory: Path, split: str = "dev") -> Dataset:
    titles: dict[str, str] = {}
    for row in rows(directory, "news.csv"):
        item = opaque(row["id"])
        title = " ".join(row["titulo_original"].split())
        titles[item] = "" if item in titles or "\ufffd" in title else title
    titles = {item: title for item, title in titles.items() if title}

    people: dict[str, Lists] = defaultdict(lambda: defaultdict(list))
    for row in rows(directory, "recLists.csv"):
        person = row["user_id"]
        if reader_split(person) == split:
            start = timestamp(row["generated_when"])
            people[person][start].append((row["diversifed"], opaque(row["news_id"])))

    links: dict[str, str] = {}
    for row in rows(directory, "news_ratings.csv"):
        key = row["ratings_id"]
        links[key] = "" if key in links else opaque(row["news_id"])
    votes: dict[str, list[Vote]] = defaultdict(list)
    for row in rows(directory, "ratings.csv"):
        person = row["user_id"]
        item = links.get(row["id"], "")
        if person in people and item:
            when = milliseconds(timestamp(row["rating_when"]))
            votes[person].append(Vote(when, item, int(row["rating"])))

    readers = []
    used: set[str] = set()
    for person in sorted(people, key=opaque):
        reader = replay(people[person], votes[person], titles)
        if reader:
            readers.append(reader)
            used.update(reader["ids"])
            used.update(action["id"] for action in reader["history"])
    return Dataset(split=split, readers=readers, titles={i: titles[i] for i in sorted(used)})


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--split", choices=("dev", "test"), default="dev")
    args = parser.parse_args()
    for name, expected in SHA256.items():
        with (args.directory / name).open("rb") as raw:
            if hashlib.file_digest(raw, "sha256").hexdigest() != expected:
                raise ValueError(f"Expected the original NewsREC v1 {name}")
    dataset = prepare(args.directory, args.split)
    with args.output.open("x", encoding="utf-8") as out:
        json.dump(dataset, out, ensure_ascii=False, separators=(",", ":"))
    print(f"{args.split}: {len(dataset['readers'])} readers, {len(dataset['titles'])} titles")


if __name__ == "__main__":
    main()
