"""Prepare opaque offline feedback labels from a local Informfully IDEA dataset."""

import argparse
import csv
import hashlib
import json
from collections import defaultdict
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal, TypedDict

RATINGS_SHA256 = "61cdfd18af59c93b6a537b0315849b0e535b3f9cc86490c628fe4bb2c412b66e"
FAVOURITES_SHA256 = "dba59e75165b8f564bfc291404bcf222b168bab4c930b8e2d37778fac64b2ff9"
BOOKMARKS_SHA256 = "1a05d31b434387462ffdd2156cc9aff669cf14b7e7b4193aba1213c3e52eca91"

INTEREST_QUESTIONS = frozenset(
    {
        "DZyvQCx4sTr6xhd67",
        "yZ7Db3PsTNW2na9hZ",
        "EiEAq5Ms4WfukLwG8",
        "bQ925uvAhfuLJX9w8",
        "8chxji6FtzC7c6eca",
        "FKf2wJTAEMSDipPga",
        "9kkHAP44YsWdv238y",
        "HNTDMFkjt3Ynvhy7d",
    }
)

Split = Literal["dev", "test"]
Kind = Literal["like", "dislike", "favourite", "bookmark"]


class Event(TypedDict):
    id: str
    at: int
    removedAt: int | None
    kind: Kind


class Dataset(TypedDict):
    split: Split
    readers: dict[str, list[Event]]


def reader_split(reader: str) -> Split:
    return "dev" if hashlib.sha256(reader.encode()).digest()[0] < 64 else "test"


def opaque(value: str, length: int = 64) -> str:
    return hashlib.sha256(value.encode()).hexdigest()[:length]


def timestamp(value: str, *, nullable: bool = False) -> int | None:
    if nullable and value == "NA":
        return None
    if not isinstance(value, str) or not value:
        raise ValueError("Missing IDEA timestamp")
    try:
        parsed = datetime.strptime(value, "%Y-%m-%d %H:%M:%S").replace(tzinfo=UTC)
    except ValueError as error:
        raise ValueError(f"Invalid IDEA timestamp: {value!r}") from error
    return int(parsed.timestamp() * 1000)


def rows(path: Path, required: set[str]) -> Iterator[dict[str, str]]:
    with path.open(encoding="utf-8", newline="") as stream:
        reader = csv.DictReader(stream)
        if reader.fieldnames is None or not required.issubset(reader.fieldnames):
            raise ValueError(f"Unexpected IDEA CSV columns in {path.name}")
        for row in reader:
            if None in row:
                raise ValueError(f"Malformed IDEA CSV row in {path.name}")
            yield row


def add_event(
    people: dict[str, list[Event]],
    reader: str,
    article: str,
    created: str,
    removed: str,
    kind: Kind,
) -> None:
    if not reader or not article:
        raise ValueError("Relevant IDEA feedback row has an empty reader or article ID")
    at = timestamp(created)
    removed_at = timestamp(removed, nullable=True)
    assert isinstance(at, int)
    assert removed_at is None or isinstance(removed_at, int)
    if removed_at is not None and removed_at < at:
        raise ValueError("IDEA feedback removal precedes its creation")
    if removed_at == at:
        return
    people[reader].append(Event(id=opaque(article, 32), at=at, removedAt=removed_at, kind=kind))


def prepare(directory: Path, split: Split = "dev") -> Dataset:
    people: dict[str, list[Event]] = defaultdict(list)
    ratings_columns = {
        "articleId",
        "informfully_id",
        "articleQuestionId",
        "articleAnswer",
        "createdAt",
        "removedAt",
    }
    for row in rows(directory / "ratings.csv", ratings_columns):
        reader = row["informfully_id"]
        if not reader:
            raise ValueError("IDEA rating row has an empty reader ID")
        if reader_split(reader) != split:
            continue
        question = row["articleQuestionId"]
        if not question:
            raise ValueError("IDEA rating row has an empty question ID")
        if question not in INTEREST_QUESTIONS:
            continue
        answer = row["articleAnswer"]
        if answer not in {"1", "-1"}:
            raise ValueError("Relevant IDEA rating answer must be 1 or -1")
        add_event(
            people,
            reader,
            row["articleId"],
            row["createdAt"],
            row["removedAt"],
            "like" if answer == "1" else "dislike",
        )

    action_files: tuple[tuple[str, Kind], ...] = (
        ("favourites.csv", "favourite"),
        ("bookmarks.csv", "bookmark"),
    )
    for filename, kind in action_files:
        for row in rows(
            directory / filename,
            {"articleId", "informfully_id", "createdAt", "removedAt"},
        ):
            reader = row["informfully_id"]
            if not reader:
                raise ValueError(f"IDEA {kind} row has an empty reader ID")
            if reader_split(reader) != split:
                continue
            add_event(
                people,
                reader,
                row["articleId"],
                row["createdAt"],
                row["removedAt"],
                kind,
            )

    readers = {
        opaque(reader): sorted(events, key=lambda event: event["at"])
        for reader, events in people.items()
        if events
    }
    return Dataset(split=split, readers=readers)


def verify_inputs(directory: Path) -> None:
    expected = {
        "ratings.csv": RATINGS_SHA256,
        "favourites.csv": FAVOURITES_SHA256,
        "bookmarks.csv": BOOKMARKS_SHA256,
    }
    for filename, digest in expected.items():
        with (directory / filename).open("rb") as stream:
            actual = hashlib.file_digest(stream, "sha256").hexdigest()
        if actual != digest:
            raise ValueError(f"Unexpected IDEA input file: {filename} SHA256 mismatch")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--split", choices=("dev", "test"), default="dev")
    args = parser.parse_args()
    verify_inputs(args.dataset)
    dataset = prepare(args.dataset, args.split)
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(dataset, output, ensure_ascii=False, separators=(",", ":"))
    print(
        f"{args.split}: {len(dataset['readers'])} readers, "
        f"{sum(len(events) for events in dataset['readers'].values())} events"
    )


if __name__ == "__main__":
    main()
