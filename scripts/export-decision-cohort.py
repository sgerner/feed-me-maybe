#!/usr/bin/env python3
"""Export a read-only decision-scoring cohort from a Feed Me Maybe SQLite DB.

The emitted ``state`` matches the shape sent to Jev by ``src/lib/server/ai/jev.ts``.
Temporal mode reconstructs preference memory from pre-cutoff interactions instead
of reading the mutable ``user_preference_memory`` table. Its ranking baselines
come only from the first active manual open or downvote's pre-action scores.
Missing scores remain null. Current mode reproduces the present profile builder
and selects a recent, still-unlabeled candidate pool.

Only Python's standard library is used. The SQLite connection is opened in
read-only/query-only mode by default (pass ``--immutable`` for detached snapshots
on read-only mounts); only the requested JSON output path is written.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import html
import json
import math
import re
import sqlite3
import sys
import unicodedata
from collections import Counter
from collections.abc import Iterable
from itertools import groupby
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit, urlunsplit


DEFAULT_CUTOFF = "2026-09-22T00:00:00Z"
HALF_LIFE_MS = 45 * 24 * 60 * 60 * 1000
NET_MASS_EPSILON = 1e-12
AI_COMPOSITE_WEIGHTS = (0.7, 0.2, 0.1)
SIGNAL_WEIGHTS = {
    "official_announcement": 1.25,
    "primary_source": 1.25,
    "specific_details": 1.1,
    "technical_depth": 1.25,
    "data_driven": 1.2,
    "actionable": 1.05,
    "hands_on": 1.1,
    "concrete_update": 1.1,
    "cited_sources": 1.15,
    "speculation": 1.35,
    "rumor": 1.45,
    "leak": 1.4,
    "hype": 1.2,
    "clickbait": 1.3,
    "seo_filler": 1.1,
    "opinion_only": 1.2,
    "future_guessing": 1.3,
    "thin_rewrite": 1.1,
    "ad_copy": 1.1,
}
POSITIVE_QUALITY_SIGNALS = {
    "official_announcement",
    "primary_source",
    "specific_details",
    "technical_depth",
    "data_driven",
    "actionable",
    "hands_on",
    "concrete_update",
    "cited_sources",
}
NEGATIVE_QUALITY_SIGNALS = {
    "speculation",
    "rumor",
    "leak",
    "hype",
    "clickbait",
    "seo_filler",
    "opinion_only",
    "future_guessing",
    "thin_rewrite",
    "ad_copy",
}
STOPWORDS = {
    "the",
    "and",
    "for",
    "with",
    "that",
    "this",
    "from",
    "your",
    "have",
    "has",
    "are",
    "was",
    "were",
    "will",
    "would",
    "could",
    "should",
    "about",
    "into",
    "their",
    "there",
    "after",
    "before",
    "what",
    "when",
    "where",
    "which",
    "while",
    "who",
    "how",
    "its",
    "his",
    "her",
    "our",
    "you",
    "new",
    "over",
    "under",
    "out",
    "off",
    "all",
    "not",
    "also",
    "just",
    "more",
    "than",
    "some",
    "very",
}


def parse_timestamp(value: str) -> int:
    """Parse an ISO-8601 timestamp into Unix milliseconds (naive means UTC)."""
    parsed = dt.datetime.fromisoformat(value.strip())
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.UTC)
    return int(parsed.timestamp() * 1000)


def iso_timestamp(epoch_ms: int | float | None) -> str | None:
    if epoch_ms is None:
        return None
    return (
        dt.datetime.fromtimestamp(float(epoch_ms) / 1000, tz=dt.UTC)
        .isoformat()
        .replace("+00:00", "Z")
    )


_FEED_OR_HTTP_URL_RE = re.compile(
    r"^(?:(feed:(?://)?)(https?://[\s\S]*)|(feed://)([\s\S]*)|(https?://[\s\S]*))$",
    re.IGNORECASE,
)


def _strip_malformed_url_parts(raw: str) -> str:
    without_creds = re.sub(r"//[^/\s?#]+@", "//", raw)
    query_idx = without_creds.find("?")
    hash_idx = without_creds.find("#")
    cut_indices = [idx for idx in (query_idx, hash_idx) if idx != -1]
    return without_creds[: min(cut_indices)] if cut_indices else without_creds


def _sanitize_http_like_url(raw_http_url: str) -> str:
    without_complex_creds = (
        re.sub(r"//[^/\s?#]+@", "//", raw_http_url)
        if re.search(r"//[^/\s?#]+@", raw_http_url)
        else raw_http_url
    )
    had_creds = without_complex_creds != raw_http_url
    try:
        parsed = urlsplit(without_complex_creds)
        if parsed.scheme.lower() not in ("http", "https") or not parsed.hostname:
            return _strip_malformed_url_parts(without_complex_creds)
        has_parsed_creds = bool(parsed.username or parsed.password)
        has_query_or_hash = bool(parsed.query or parsed.fragment)
        if not had_creds and not has_parsed_creds and not has_query_or_hash:
            return raw_http_url
        host = parsed.hostname
        if ":" in host and not host.startswith("["):
            host = f"[{host}]"
        netloc = f"{host}:{parsed.port}" if parsed.port else host
        path = parsed.path or "/"
        return urlunsplit((parsed.scheme.lower(), netloc, path, "", ""))
    except ValueError:
        return _strip_malformed_url_parts(without_complex_creds)


def sanitize_outbound_url(value: Any) -> str:
    if value is None:
        return ""
    raw = str(value)
    trimmed = raw.strip()
    if not trimmed:
        return ""
    match = _FEED_OR_HTTP_URL_RE.match(trimmed)
    if not match:
        return raw
    if match.group(1) and match.group(2):
        sanitized_inner = _sanitize_http_like_url(match.group(2))
        return (
            trimmed if sanitized_inner == match.group(2) else f"{match.group(1)}{sanitized_inner}"
        )
    if match.group(3) and match.group(4) is not None:
        inner_body = match.group(4)
        if not inner_body:
            return trimmed
        synthetic = f"http://{inner_body}"
        sanitized_synthetic = _sanitize_http_like_url(synthetic)
        if sanitized_synthetic == synthetic:
            return trimmed
        stripped = re.sub(r"^http://", "", sanitized_synthetic, count=1, flags=re.IGNORECASE)
        return f"{match.group(3)}{stripped}"
    return _sanitize_http_like_url(match.group(5) or trimmed)


def compact_text(value: Any, limit: int) -> str:
    text = "" if value is None else str(value)
    text = re.sub(r"<[^>]*>", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:limit]


def coerce_text(value: Any) -> str:
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (int, float, bool)):
        return str(value).strip()
    if not isinstance(value, dict):
        return ""
    for key in ("_", "#text", "term", "name", "label", "value"):
        candidate = value.get(key)
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return ""


def parse_text_array(value: Any, limit: int) -> list[str]:
    if not value:
        return []
    try:
        parsed = json.loads(value) if isinstance(value, str) else value
    except (TypeError, json.JSONDecodeError):
        return []
    values = parsed if isinstance(parsed, list) else ([] if parsed is None else [parsed])
    result: list[str] = []
    seen: set[str] = set()
    for item in values:
        text = coerce_text(item)
        if not text or text in seen:
            continue
        seen.add(text)
        result.append(text)
        if len(result) >= limit:
            break
    return result


def normalize_token(text: str) -> str:
    lowered = unicodedata.normalize("NFKC", text).lower()
    lowered = re.sub(r"(?<![^\W_])c\+\+(?![^\W_])", "c_plus_plus", lowered)
    lowered = re.sub(r"(?<![^\W_])c#(?![^\W_])", "c_sharp", lowered)
    lowered = re.sub(r"(?<![^\W_])f#(?![^\W_])", "f_sharp", lowered)
    lowered = re.sub(r"(?<![^\W_])\.net(?![^\W_])", "dotnet", lowered)
    lowered = re.sub(r"(?<![^\W_])node\.js(?![^\W_])", "nodejs", lowered)
    return re.sub(r"^_+|_+$", "", re.sub(r"[\W_]+", "_", lowered)).strip()


def normalize_label(text: str) -> str:
    return normalize_token(text)


def parse_authors(raw_author: str) -> list[str]:
    cleaned = re.sub(r"<[^>]*@[^>]*>", " ", raw_author)
    cleaned = re.sub(r"\([^)]*@[^)]*\)", " ", cleaned)
    cleaned = re.sub(r"^\s*by\s+", "", cleaned, flags=re.IGNORECASE).strip()
    if not cleaned:
        return []
    authors: list[str] = []
    seen: set[str] = set()
    for part in re.split(r"\s*(?:,|;)\s*|\s+(?:&|and)\s+", cleaned, flags=re.IGNORECASE):
        normalized = normalize_label(part)
        if not normalized or normalized in seen:
            continue
        seen.add(normalized)
        authors.append(normalized)
        if len(authors) >= 4:
            break
    return authors


def is_signal_allowed_for_polarity(label: str, polarity: str) -> bool:
    signal = label[len("signal:") :] if label.startswith("signal:") else label
    if polarity == "negative" and signal in POSITIVE_QUALITY_SIGNALS:
        return False
    if polarity == "positive" and signal in NEGATIVE_QUALITY_SIGNALS:
        return False
    return True


def feature_text(text: str) -> str:
    text = re.sub(r"<!--.*?-->|<(script|style)\b[^>]*>.*?</\1\s*>", " ", text, flags=re.I | re.S)
    return html.unescape(re.sub(r"<[^>]*>", " ", text))


_TECH_TERM = re.compile(r"(?<![^\W_])(?:c\+\+|c#|f#|\.net|node\.js)(?![^\W_])")


def is_cjk_letter(ch: str) -> bool:
    return ch == "ー" or unicodedata.name(ch, "").startswith(
        ("CJK UNIFIED IDEOGRAPH", "HIRAGANA LETTER", "KATAKANA LETTER")
    )


def tokenize(text: str) -> list[str]:
    """Match the bounded title features used in preference-terms.ts."""
    clean = unicodedata.normalize("NFKC", feature_text(text[:4096])).lower()
    clean = " ".join("".join(chars) for _, chars in groupby(clean, is_cjk_letter))
    tokens: list[str] = []
    index = 0
    while index < len(clean) and len(tokens) < 8:
        special = _TECH_TERM.match(clean, index)
        if special:
            tokens.append(normalize_token(special.group()))
            index = special.end()
            continue
        start = index
        index += 1
        if not clean[start].isalnum():
            continue
        while index < len(clean) and (
            clean[index].isalnum() or unicodedata.category(clean[index]).startswith("M")
        ):
            index += 1
        word = clean[start:index]
        if is_cjk_letter(word[0]):
            for i in range(min(len(word) - 1, 8 - len(tokens))):
                tokens.append(word[i : i + 2])
        elif (word == "ai" or 3 <= len(word) <= 64) and word not in STOPWORDS:
            tokens.append(word)
    return tokens


# Keep the editorial cues in sync with preferences.ts.
def editorial_format(text: str) -> str | None:
    if re.search(r"^podcast(?:\s*[:|–—]| - )|\[podcast\]|\(podcast\)|^episode #?\d+\b", text):
        return "podcast"
    if re.search(
        r"^(?:video|watch(?: live)?|live ?stream)(?:\s*[:|–—]| - )|\[video\]|\(video\)", text
    ):
        return "video"
    if re.search(
        r"^(?:review|preview|first look|hands[- ]on)(?:\s*[:|–—]| - )|\[review\]|\(review\)"
        r"|^hands[- ]on with\b|^first look at\b",
        text,
    ):
        return "review"
    return None


def detect_content_type(title: str, summary: str, content: str) -> str:
    headline, lead, body = (
        " ".join(feature_text(part).lower().split())
        for part in (title[:4096], summary[:8000], content[:8000])
    )
    blob = " ".join((headline, lead, body))
    if re.search(
        r"\bobituary\b|\bobit\b|\bin memoriam\b|\bpassed away\b|\bdied at\b|\bdeath of\b", blob
    ):
        return "obituary"
    if label := editorial_format(headline) or editorial_format(lead):
        return label
    patterns = (
        (r"\btutorial\b|\bguide\b|\bhow to\b|\bwalkthrough\b|\bexplainer\b", "tutorial"),
        (r"\brelease notes?\b|\bchangelog\b|\bwhat'?s new\b|\bversion \d+", "release_note"),
        (r"\binterview\b|\bq&a\b|\bquestions and answers\b", "interview"),
        (
            r"\bannouncement\b|\bannounces?\b|\blaunches?\b|\bintroduces?\b|\bdebuts?\b",
            "announcement",
        ),
        (r"\banalysis\b|\bdeep dive\b|\bexplainer\b", "analysis"),
        (r"\bopinion\b|\beditorial\b|\bguest essay\b", "opinion"),
    )
    for pattern, content_type in patterns:
        if re.search(pattern, blob):
            return content_type
    return "news"


def article_features(row: sqlite3.Row, implicit: bool) -> list[tuple[str, str, float]]:
    """Python equivalent of preferences.ts extractFeatures()."""
    features: dict[tuple[str, str], float] = {}
    for author in parse_authors(row["author"] or ""):
        features[("author", f"author:{author}")] = 0.65

    for category in parse_text_array(row["categories"], 5):
        token = normalize_token(category)
        if token:
            features[("topic", f"topic:{token}")] = 1.1
    for topic in parse_text_array(row["ai_topics"], 8):
        token = normalize_token(topic)
        if token:
            features[("topic", f"topic:{token}")] = 1.5
    for entity in parse_text_array(row["ai_entities"], 8):
        token = normalize_token(entity)
        if token:
            features[("entity", f"entity:{token}")] = 1.2
    for signal in parse_text_array(row["ai_signals"], 8):
        label = normalize_label(signal)
        if label:
            features[("signal", f"signal:{label}")] = SIGNAL_WEIGHTS.get(label, 1.05)

    title = row["title"] or ""
    summary = row["summary"] or ""
    content = (row["content"] or "")[:8000]
    content_type = normalize_token(row["ai_content_type"] or "") or detect_content_type(
        title, summary, content
    )
    if content_type and content_type not in ("news", "other"):
        features[("content_type", f"content_type:{content_type}")] = 1.8
    if content_type == "obituary":
        features[("negative_filter", "negative_filter:obituary")] = 2.5

    if not implicit:
        tokens = tokenize(title)
        for token in tokens[:8]:
            features[("phrase", f"phrase:{token}")] = 0.35
        for index in range(min(5, max(0, len(tokens) - 1))):
            gram = sorted(tokens[index : index + 2])
            features[("phrase", f"phrase:{':'.join(gram)}")] = 0.75
        for index in range(min(3, max(0, len(tokens) - 2))):
            gram = sorted(tokens[index : index + 3])
            features[("phrase", f"phrase:{':'.join(gram)}")] = 1.0
    return [(kind, label, weight) for (kind, label), weight in features.items()]


def open_readonly(path: Path, immutable: bool = False) -> sqlite3.Connection:
    absolute = path.expanduser().resolve()
    query = "?mode=ro&immutable=1" if immutable else "?mode=ro"
    uri = "file:" + quote(str(absolute), safe="/:") + query
    connection = sqlite3.connect(uri, uri=True)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA query_only = ON")
    return connection


def table_columns(connection: sqlite3.Connection, table: str) -> set[str]:
    return {str(row["name"]) for row in connection.execute(f"PRAGMA table_info({table})")}


def validate_schema(connection: sqlite3.Connection) -> dict[str, set[str]]:
    tables = {
        name: table_columns(connection, name)
        for name in (
            "articles",
            "feeds",
            "article_ai_metadata",
            "user_interactions",
            "user_preference_memory",
        )
    }
    required = {
        "articles": {
            "id",
            "feed_id",
            "url",
            "image_url",
            "title",
            "author",
            "summary",
            "content",
            "categories",
            "published_at",
            "fetched_at",
            "heuristic_score",
            "combined_score",
            "jev_score",
        },
        "feeds": {"id", "title", "url", "category"},
        "user_interactions": {"article_id", "interaction_type", "timestamp", "metadata"},
    }
    missing = sorted(
        f"{table}.{column}" for table, cols in required.items() for column in cols - tables[table]
    )
    missing_tables = [
        table for table in ("articles", "feeds", "user_interactions") if not tables[table]
    ]
    if missing_tables or missing:
        details = ", ".join(missing_tables + missing)
        raise ValueError(f"Input database is missing required schema: {details}")
    return tables


def decay_multiplier(last_reinforced: Any, as_of_ms: int) -> float:
    timestamp = int(last_reinforced or 0)
    if timestamp <= 0:
        return 1.0
    age_ms = max(0.0, float(as_of_ms - timestamp))
    return math.pow(0.5, age_ms / HALF_LIFE_MS)


def read_stored_strength_and_mass(strength: Any, raw_mass: Any) -> tuple[float, float]:
    raw_strength = float(strength or 0.0)
    stored_strength = max(0.0, min(1.0, raw_strength if math.isfinite(raw_strength) else 0.0))
    raw_mass_val = raw_strength if raw_mass is None else float(raw_mass)
    stored_mass = max(stored_strength, raw_mass_val if math.isfinite(raw_mass_val) else 0.0)
    return stored_strength, stored_mass


def accumulate_polarity_row(
    grouped: dict[tuple[str, str], dict[str, Any]],
    *,
    kind: str,
    label: str,
    polarity: str,
    decayed_strength: float,
    decayed_mass: float,
    evidence: int,
) -> None:
    current = grouped.setdefault(
        (kind, label),
        {
            "type": kind,
            "label": label,
            "positive_strength": 0.0,
            "negative_strength": 0.0,
            "positive_mass": 0.0,
            "negative_mass": 0.0,
            "positive_evidence_count": 0,
            "negative_evidence_count": 0,
        },
    )
    bucket = "negative" if polarity == "negative" else "positive"
    current[f"{bucket}_strength"] = min(1.0, current[f"{bucket}_strength"] + decayed_strength)
    current[f"{bucket}_mass"] += decayed_mass
    current[f"{bucket}_evidence_count"] += evidence


def profile_from_current_memory(
    connection: sqlite3.Connection, tables: dict[str, set[str]], as_of_ms: int
) -> dict[str, Any]:
    rows: list[sqlite3.Row] = []
    if tables["user_preference_memory"]:
        raw_mass_expr = (
            "raw_mass" if "raw_mass" in tables["user_preference_memory"] else "NULL AS raw_mass"
        )
        rows = connection.execute(
            f"""SELECT type, label, polarity, strength, {raw_mass_expr},
                       evidence_count, last_reinforced
                FROM user_preference_memory
                WHERE evidence_count > 0"""
        ).fetchall()

    grouped: dict[tuple[str, str], dict[str, Any]] = {}
    for row in rows:
        kind = compact_text(row["type"], 40)
        label = compact_text(row["label"], 120)
        if not kind or not label:
            continue
        evidence = max(0, int(row["evidence_count"] or 0))
        if evidence <= 0:
            continue
        decay = decay_multiplier(row["last_reinforced"], as_of_ms)
        stored_strength, stored_mass = read_stored_strength_and_mass(
            row["strength"], row["raw_mass"]
        )
        accumulate_polarity_row(
            grouped,
            kind=kind,
            label=label,
            polarity=str(row["polarity"] or "positive"),
            decayed_strength=stored_strength * decay,
            decayed_mass=stored_mass * decay,
            evidence=evidence,
        )

    return format_profile(
        grouped,
        current_sources(connection, as_of_ms, tables["articles"]),
    )


def active_interaction_sql(alias: str, timestamp_ms: int) -> str:
    metadata = f"{alias}.metadata" if alias else "metadata"
    return f"""COALESCE(CAST(NULLIF(json_extract(
        CASE WHEN json_valid({metadata}) THEN {metadata} ELSE '{{}}' END,
        '$.undone_at'), 0) AS INTEGER) > {int(timestamp_ms)}, 1)"""


def manual_interaction_sql(alias: str) -> str:
    return f"""COALESCE(json_extract(
        CASE WHEN json_valid({alias}.metadata) THEN {alias}.metadata ELSE '{{}}' END,
        '$.auto'), 0) = 0"""


def active_profile_interaction_sql(alias: str, timestamp_ms: int) -> str:
    metadata = f"{alias}.metadata" if alias else "metadata"
    safe_meta = f"CASE WHEN json_valid({metadata}) THEN {metadata} ELSE '{{}}' END"
    return (
        f"{active_interaction_sql(alias, timestamp_ms)} AND "
        f"COALESCE(NULLIF(CAST(json_extract({safe_meta}, '$.training_reset_at') AS INTEGER), 0)"
        f" > {int(timestamp_ms)}, 1)"
    )


def rank_sources(
    rows: Iterable[tuple[str, int, int]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Mirror rankSources in jev.ts, using only decisions available at the snapshot."""
    positives: Counter[str] = Counter()
    negatives: Counter[str] = Counter()
    for raw, positive, negative in rows:
        source = compact_text(sanitize_outbound_url(raw), 100).strip()
        if source:
            positives[source] += positive
            negatives[source] += negative

    total_positive, total_negative = positives.total(), negatives.total()
    ranked = []
    for source, positive in positives.items():
        negative = negatives[source]
        gap = (
            positive * total_negative - negative * total_positive
            if total_positive and total_negative
            else positive - negative
        )
        if gap * (positive - negative) <= 0:
            continue
        strength = abs(gap) / (positive + negative + 4)
        ranked.append((strength, max(positive, negative), source, gap > 0))
    # Compare UTF-16 code units as in JavaScript, independent of the host locale.
    ranked.sort(key=lambda row: (-row[0], -row[1], row[2].encode("utf-16-be")))

    def top(preferred: bool) -> list[dict[str, Any]]:
        return [
            {"source": source, "interactions": interactions}
            for _, interactions, source, liked in ranked
            if liked == preferred
        ][:5]

    return top(True), top(False)


def current_sources(
    connection: sqlite3.Connection, as_of_ms: int, article_cols: set[str]
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    positive_guards = "".join(
        f" AND COALESCE(a.{column}, 0) = 0"
        for column in ("thumbs_down", "rejected")
        if column in article_cols
    )
    negative_guard = " AND COALESCE(a.thumbs_up, 0) = 0" if "thumbs_up" in article_cols else ""
    rows = connection.execute(
        f"""WITH source_decisions AS (
                SELECT ui.article_id,
                       MAX(ui.interaction_type IN ('thumbs_down', 'hide')) AS negative,
                       MAX(ui.interaction_type IN ('thumbs_up', 'boost')) AS endorsed
                FROM user_interactions ui
                WHERE ui.interaction_type IN (
                    'open', 'read', 'thumbs_up', 'boost', 'save', 'thumbs_down', 'hide'
                )
                  AND ui.timestamp <= ?
                  AND {active_profile_interaction_sql("ui", as_of_ms)}
                  AND {manual_interaction_sql("ui")}
                GROUP BY ui.article_id
            )
            SELECT COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS source,
                   COUNT(*) FILTER (WHERE NOT d.negative {positive_guards}) AS positive,
                   COUNT(*) FILTER (
                       WHERE d.negative AND NOT d.endorsed {negative_guard}
                   ) AS negative
            FROM source_decisions d
            JOIN articles a ON a.id = d.article_id
            JOIN feeds f ON f.id = a.feed_id
            GROUP BY f.id""",
        (as_of_ms,),
    )
    return rank_sources((row["source"], row["positive"], row["negative"]) for row in rows)


def format_profile(
    grouped: dict[tuple[str, str], dict[str, Any]],
    sources: tuple[list[dict[str, Any]], list[dict[str, Any]]],
) -> dict[str, Any]:
    preferences = []
    for item in grouped.values():
        net_mass = float(item["positive_mass"]) - float(item["negative_mass"])
        if abs(net_mass) <= NET_MASS_EPSILON:
            continue
        winning_strength = (
            float(item["positive_strength"]) if net_mass > 0 else float(item["negative_strength"])
        )
        net_strength = min(1.0, winning_strength, abs(net_mass))
        if net_strength >= 0.08:
            signed_net = net_strength if net_mass > 0 else -net_strength
            evidence_count = (
                item["positive_evidence_count"] if net_mass > 0 else item["negative_evidence_count"]
            )
            preferences.append({**item, "net": signed_net, "evidence_count": evidence_count})
    positive = sorted(
        (p for p in preferences if p["net"] > 0), key=lambda p: p["net"], reverse=True
    )[:14]
    negative = sorted((p for p in preferences if p["net"] < 0), key=lambda p: p["net"])[:14]

    def serialize(items: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
        return [
            {
                "type": item["type"],
                "value": item["label"],
                "strength": round(min(1.0, abs(float(item["net"]))), 3),
                "evidence_count": int(item["evidence_count"]),
            }
            for item in items
        ]

    return {
        "positive_preferences": serialize(positive),
        "negative_preferences": serialize(negative),
        "preferred_sources": sources[0],
        "avoided_sources": sources[1],
    }


def interaction_features(
    connection: sqlite3.Connection, tables: dict[str, set[str]], cutoff_ms: int
) -> list[sqlite3.Row]:
    ai_join = ""
    ai_select = "'' AS ai_topics, '' AS ai_entities, '' AS ai_content_type, '' AS ai_signals"
    if tables["article_ai_metadata"]:
        ai_join = """LEFT JOIN article_ai_metadata am
                     ON am.article_id = a.id
                    AND am.processed_at IS NOT NULL
                    AND am.processed_at < ?
                    AND am.processed_at <= ui.timestamp"""
        if "analysis_status" in tables["article_ai_metadata"]:
            ai_join += " AND am.analysis_status = 'ready'"
        ai_select = (
            "COALESCE(am.topics, '[]') AS ai_topics, "
            "COALESCE(am.entities, '[]') AS ai_entities, "
            "COALESCE(am.content_type, '') AS ai_content_type, "
            "COALESCE(am.signals, '[]') AS ai_signals"
        )

    sql = f"""SELECT ui.article_id, ui.interaction_type, ui.timestamp,
                     a.title, a.summary, substr(a.content, 1, 8000) AS content,
                     a.author, a.categories,
                     f.id AS feed_id, COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS source,
                     {ai_select}
              FROM user_interactions ui
              JOIN articles a ON a.id = ui.article_id
              JOIN feeds f ON f.id = a.feed_id
              {ai_join}
              WHERE ui.timestamp < ?
                AND {active_profile_interaction_sql("ui", cutoff_ms)}
                AND {manual_interaction_sql("ui")}
              ORDER BY ui.timestamp ASC, ui.rowid ASC"""
    params = (cutoff_ms, cutoff_ms) if ai_join else (cutoff_ms,)
    return connection.execute(sql, params).fetchall()


def interaction_delta(interaction_type: str) -> tuple[float, float, bool] | None:
    if interaction_type == "boost":
        return (0.45, 0.0, False)
    if interaction_type == "thumbs_up":
        return (0.24, 0.0, False)
    if interaction_type == "save":
        return (0.28, 0.0, False)
    if interaction_type == "open":
        return (0.03, 0.0, True)
    if interaction_type == "read":
        return (0.01, 0.0, True)
    if interaction_type == "thumbs_down":
        return (0.0, 0.3, False)
    if interaction_type == "hide":
        return (0.0, 0.04, False)
    return None


def temporal_profile(
    events: list[sqlite3.Row], candidate_id: str, cutoff_ms: int
) -> tuple[dict[str, Any], int, int]:
    """Replay pre-cutoff interactions, omitting this candidate's own history."""
    memory: dict[tuple[str, str, str], dict[str, float | int]] = {}
    names: dict[str, str] = {}
    pos_articles: dict[str, str] = {}
    neg_articles: dict[str, str] = {}
    thumbs_up_articles: set[str] = set()
    seen_opens: set[str] = set()
    # interaction_features has already applied the cutoff, undo and reset fences. Today's
    # preference_suppressed marker can reflect a decision that happened after this snapshot.
    rejected = {
        str(row["article_id"]) for row in events if row["interaction_type"] == "thumbs_down"
    }
    used_events = 0

    for event in events:
        if event["article_id"] == candidate_id:
            continue
        interaction_type = str(event["interaction_type"])
        timestamp = int(event["timestamp"])
        article_id = str(event["article_id"])
        if article_id in rejected and interaction_type in ("save", "open", "read", "hide"):
            continue
        feed_id = str(event["feed_id"])
        names[feed_id] = event["source"]
        if interaction_type in ("open", "read", "thumbs_up", "boost", "save"):
            pos_articles[article_id] = feed_id
            if interaction_type in ("thumbs_up", "boost"):
                thumbs_up_articles.add(article_id)
        elif interaction_type in ("thumbs_down", "hide"):
            neg_articles[article_id] = feed_id
        if interaction_type == "open":
            if article_id in seen_opens:
                continue
            seen_opens.add(article_id)
        delta = interaction_delta(interaction_type)
        if delta is None:
            continue

        positive_delta, negative_delta, implicit = delta
        features = article_features(event, implicit)
        if not features:
            continue
        used_events += 1
        for kind, label, weight in features:
            for polarity, amount in (("positive", positive_delta), ("negative", negative_delta)):
                if amount <= 0:
                    continue
                if kind == "signal" and not is_signal_allowed_for_polarity(label, polarity):
                    continue
                key = (kind, label, polarity)
                contribution = amount * weight
                existing = memory.get(key)
                if existing:
                    decay = decay_multiplier(existing["last_reinforced"], timestamp)
                    decayed_strength = float(existing["strength"]) * decay
                    decayed_mass = float(existing["raw_mass"]) * decay
                    strength = max(0.0, min(1.0, decayed_strength + contribution))
                    raw_mass = max(0.0, decayed_mass + contribution)
                    evidence = int(existing["evidence_count"]) + 1
                else:
                    raw_mass = max(0.02, contribution)
                    strength = min(1.0, raw_mass)
                    evidence = 1
                memory[key] = {
                    "strength": strength,
                    "raw_mass": raw_mass,
                    "evidence_count": evidence,
                    "last_reinforced": timestamp,
                }

    positives: Counter[str] = Counter()
    for article_id, feed_id in pos_articles.items():
        if article_id not in neg_articles:
            positives[feed_id] += 1
    negatives: Counter[str] = Counter()
    for article_id, feed_id in neg_articles.items():
        if article_id not in thumbs_up_articles:
            negatives[feed_id] += 1

    grouped: dict[tuple[str, str], dict[str, Any]] = {}
    for (kind, label, polarity), item in memory.items():
        evidence = max(0, int(item["evidence_count"]))
        if evidence <= 0:
            continue
        decay = decay_multiplier(item["last_reinforced"], cutoff_ms)
        stored_strength, stored_mass = read_stored_strength_and_mass(
            item["strength"], item["raw_mass"]
        )
        accumulate_polarity_row(
            grouped,
            kind=kind,
            label=label,
            polarity=polarity,
            decayed_strength=stored_strength * decay,
            decayed_mass=stored_mass * decay,
            evidence=evidence,
        )

    sources = rank_sources(
        (name, positives[feed_id], negatives[feed_id]) for feed_id, name in names.items()
    )
    profile = format_profile(grouped, sources)
    return profile, used_events, len(memory)


def state_for_article(
    row: sqlite3.Row,
    *,
    reader_profile: dict[str, Any],
    snapshot_ms: int,
) -> dict[str, Any]:
    published = row["published_at"] or row["fetched_at"] or 0
    age_hours: float | None = None
    if published:
        age_hours = round(max(0.0, (snapshot_ms - int(published)) / 3_600_000), 1)
    return {
        "reader_profile": reader_profile,
        "candidate": {
            "title": compact_text(row["title"], 240),
            "author": compact_text(row["author"], 120),
            "source": compact_text(sanitize_outbound_url(row["feed_title"]), 120),
            "source_category": compact_text(row["feed_category"], 80),
            "summary": compact_text(row["ai_summary"] or row["summary"], 1400),
            "content_excerpt": compact_text(row["content"], 2200),
            "categories": parse_text_array(row["categories"], 8),
            "topics": parse_text_array(row["ai_topics"], 8),
            "entities": parse_text_array(row["ai_entities"], 8),
            "content_type": compact_text(row["ai_content_type"], 50),
            "signals": parse_text_array(row["ai_signals"], 8),
            "age_hours": age_hours,
        },
    }


def bounded_score(value: Any, maximum: int) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if 0 <= value <= maximum else None


def baseline_for(row: sqlite3.Row, *, temporal: bool) -> dict[str, float | None]:
    if temporal:
        # Read only the chosen event. Even a later open can reflect the first one's feedback.
        try:
            metadata = json.loads(row["first_action_metadata"] or "{}")
        except (ValueError, TypeError, RecursionError):
            metadata = {}
        scores = metadata.get("ranking_scores") if isinstance(metadata, dict) else None
        if not isinstance(scores, dict):
            scores = {}
        jev = bounded_score(scores.get("jev"), 1)
        heuristic = bounded_score(scores.get("heuristic"), 100)
        # The serving query treats a stored zero as unscored and uses the heuristic instead.
        combined = bounded_score(scores.get("combined"), 100) or None
    else:
        jev = finite_or_none(row["jev_score"])
        heuristic = (
            50.0 if row["heuristic_score"] is None else finite_or_none(row["heuristic_score"])
        )
        combined = finite_or_none(row["combined_score"])

    ai_composite = None
    if row["ai_processed_at"] is not None:
        components = [row["ai_relevance_score"], row["quality_score"], row["novelty_score"]]
        if not temporal:
            components = [float(value or 0) for value in components]
        if not temporal or all(bounded_score(value, 1) is not None for value in components):
            ai_composite = round(sum(v * w for v, w in zip(components, AI_COMPOSITE_WEIGHTS)), 6)
    return {
        "jevScore": jev,
        "heuristic": heuristic,
        "aiComposite": ai_composite,
        "storedCombinedScore": combined,
    }


def finite_or_none(value: Any) -> float | None:
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def candidate_select(
    connection: sqlite3.Connection,
    tables: dict[str, set[str]],
    *,
    as_of_ms: int,
    cutoff_ms: int | None,
    max_per_label: int,
    current_limit: int,
) -> tuple[list[sqlite3.Row], dict[str, int]]:
    ai_select = (
        "NULL AS ai_processed_at, '' AS ai_summary, '[]' AS ai_topics, '[]' AS ai_entities, "
        "'' AS ai_content_type, '[]' AS ai_signals, 0 AS ai_relevance_score, "
        "0 AS quality_score, 0 AS novelty_score"
    )
    ai_join = ""
    if tables["article_ai_metadata"]:
        cutoff_condition = (
            "AND am.processed_at IS NOT NULL AND am.processed_at <= ui.timestamp"
            if cutoff_ms is not None
            else ""
        )
        ready_condition = (
            "AND am.analysis_status = 'ready'"
            if "analysis_status" in tables["article_ai_metadata"]
            else ""
        )
        ai_join = (
            "LEFT JOIN article_ai_metadata am ON am.article_id = a.id "
            f"{cutoff_condition} {ready_condition}"
        )
        ai_select = (
            "am.processed_at AS ai_processed_at, COALESCE(am.summary, '') AS ai_summary, "
            "COALESCE(am.topics, '[]') AS ai_topics, "
            "COALESCE(am.entities, '[]') AS ai_entities, "
            "COALESCE(am.content_type, '') AS ai_content_type, "
            "COALESCE(am.signals, '[]') AS ai_signals, "
            "am.ai_relevance_score, am.quality_score, am.novelty_score"
        )

    base_join = """FROM articles a
                 JOIN feeds f ON f.id = a.feed_id"""
    if cutoff_ms is None:
        # Current mode is a prospective pool; no earlier open/read/down/up/boost label.
        where = f"""a.fetched_at <= ? AND NOT EXISTS (
            SELECT 1 FROM user_interactions ui
            WHERE ui.article_id = a.id
              AND ui.interaction_type IN ('open', 'read', 'thumbs_down', 'thumbs_up', 'boost')
              AND {active_interaction_sql("ui", as_of_ms)}
        )"""
        extra = ""
        if "enabled" in tables["feeds"]:
            extra += " AND f.enabled = 1"
        if "cleared_at" in tables["articles"]:
            extra += " AND a.cleared_at IS NULL"
        if "hidden" in tables["articles"]:
            extra += " AND COALESCE(a.hidden, 0) = 0"
        if "rejected" in tables["articles"]:
            extra += " AND COALESCE(a.rejected, 0) = 0"
        if "thumbs_down" in tables["articles"]:
            extra += " AND COALESCE(a.thumbs_down, 0) = 0"
        if "thumbs_up" in tables["articles"]:
            extra += " AND COALESCE(a.thumbs_up, 0) = 0"
        rows = connection.execute(
            f"""SELECT a.id, a.feed_id, a.url, a.image_url, a.title, a.author, a.summary,
                       a.content, a.categories, a.published_at, a.fetched_at,
                       a.heuristic_score, a.combined_score, a.jev_score,
                       COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS feed_title,
                       f.category AS feed_category, {ai_select}
                {base_join} {ai_join}
                WHERE {where}{extra}
                ORDER BY COALESCE(a.published_at, a.fetched_at) DESC, a.id ASC LIMIT ?""",
            (as_of_ms, current_limit),
        ).fetchall()
        total = connection.execute(
            f"SELECT COUNT(*) AS n {base_join} WHERE {where}{extra}", (as_of_ms,)
        ).fetchone()["n"]
        return rows, {"eligible_unlabeled_recent": int(total), "selected": len(rows)}

    # Holdout candidates arrived after the frozen profile cutoff and were
    # labelled by a later open/down event no later than the snapshot.
    # Pick the event before sampling. A later downvote changes the outcome but must never
    # replace the timestamp or the score snapshot used to predict it.
    action_rows = connection.execute(
        f"""WITH actions AS (
              SELECT ui.article_id AS id, ui.rowid AS first_rowid,
                     ROW_NUMBER() OVER (article ORDER BY ui.timestamp, ui.rowid) AS position,
                     MAX(ui.interaction_type = 'open') OVER article AS has_open,
                     MAX(ui.interaction_type = 'thumbs_down') OVER article AS has_down
              FROM user_interactions ui JOIN articles a ON a.id = ui.article_id
              WHERE ui.interaction_type IN ('open', 'thumbs_down')
                AND ui.timestamp > ? AND ui.timestamp <= ?
                AND {active_interaction_sql("ui", as_of_ms)}
                AND {manual_interaction_sql("ui")}
                AND a.fetched_at > ? AND a.fetched_at <= ?
              WINDOW article AS (PARTITION BY ui.article_id)
            )
            SELECT id, first_rowid, has_open, has_down FROM actions WHERE position = 1""",
        (cutoff_ms, as_of_ms, cutoff_ms, as_of_ms),
    ).fetchall()
    by_label: dict[int, list[sqlite3.Row]] = {0: [], 1: []}
    mixed = 0
    for row in action_rows:
        label = 0 if row["has_down"] else 1
        if row["has_down"] and row["has_open"]:
            mixed += 1
        by_label[label].append(row)
    # Spread the sample throughout the held-out window, rather than comparing
    # only its latest opens with downvotes from many different dates.
    sampled = {
        label: sorted(items, key=lambda row: hashlib.sha256(str(row["id"]).encode()).digest())[
            :max_per_label
        ]
        for label, items in by_label.items()
    }
    selected_actions = sampled[0] + sampled[1]
    candidates: list[sqlite3.Row] = []
    if selected_actions:
        placeholders = ",".join("(?, ?, ?)" for _ in selected_actions)
        params = [
            row[key] for row in selected_actions for key in ("first_rowid", "has_open", "has_down")
        ]
        candidates = connection.execute(
            f"""WITH selected(first_rowid, has_open, has_down) AS (VALUES {placeholders})
                SELECT a.id, a.feed_id, a.url, a.image_url, a.title, a.author, a.summary,
                       a.content, a.categories, a.published_at, a.fetched_at,
                       COALESCE(NULLIF(TRIM(f.title), ''), f.url) AS feed_title,
                       f.category AS feed_category, selected.has_open, selected.has_down,
                       ui.timestamp AS first_action_at, ui.interaction_type AS first_action_type,
                       ui.metadata AS first_action_metadata, {ai_select}
                FROM selected JOIN user_interactions ui ON ui.rowid = selected.first_rowid
                JOIN articles a ON a.id = ui.article_id JOIN feeds f ON f.id = a.feed_id
                {ai_join}
                ORDER BY ui.timestamp DESC, a.id ASC""",
            params,
        ).fetchall()
    return candidates, {
        "eligible_postcutoff_with_label": len(action_rows),
        "eligible_negative": len(by_label[0]),
        "eligible_positive": len(by_label[1]),
        "selected_negative": len(sampled[0]),
        "selected_positive": len(sampled[1]),
        "mixed_open_and_down": mixed,
    }


def export_cohort(args: argparse.Namespace) -> dict[str, Any]:
    input_path = Path(args.input)
    connection = open_readonly(input_path, immutable=bool(getattr(args, "immutable", False)))
    try:
        # Keep the sampled interaction rowids and their scores in the same SQLite snapshot.
        connection.execute("BEGIN")
        tables = validate_schema(connection)
        cutoff_ms = parse_timestamp(args.cutoff)
        as_of_ms = (
            parse_timestamp(args.as_of)
            if args.as_of
            else int(dt.datetime.now(dt.UTC).timestamp() * 1000)
        )
        mode = args.profile
        temporal = mode == "temporal"
        selected, sample_stats = candidate_select(
            connection,
            tables,
            as_of_ms=as_of_ms,
            cutoff_ms=cutoff_ms if temporal else None,
            max_per_label=args.max_per_label,
            current_limit=args.current_limit,
        )

        history: list[sqlite3.Row] = []
        history_types: Counter[str] = Counter()
        if temporal:
            history = interaction_features(connection, tables, cutoff_ms)
            history_types.update(str(row["interaction_type"]) for row in history)
        current_profile = (
            None if temporal else profile_from_current_memory(connection, tables, as_of_ms)
        )
        history_ids = {str(event["article_id"]) for event in history}
        profile_cache: dict[str, tuple[dict[str, Any], int, int]] = {}

        rows: list[dict[str, Any]] = []
        profile_stats = {
            "profile_history_interactions": len(history),
            "profile_events_used": 0,
            "unique_profile_articles": len({str(row["article_id"]) for row in history}),
            "profile_memory_features": 0,
        }
        for article in selected:
            if temporal:
                # Newly ingested holdout articles normally have no training history,
                # so reconstruct the shared frozen profile only once. Preserve
                # candidate exclusion for imported records with earlier events.
                excluded_id = str(article["id"]) if str(article["id"]) in history_ids else ""
                if excluded_id not in profile_cache:
                    profile_cache[excluded_id] = temporal_profile(history, excluded_id, cutoff_ms)
                reader_profile, used, features = profile_cache[excluded_id]
                profile_stats["profile_events_used"] = max(
                    profile_stats["profile_events_used"], used
                )
                profile_stats["profile_memory_features"] = max(
                    profile_stats["profile_memory_features"], features
                )
                label = 0 if article["has_down"] else 1
                first_action = int(article["first_action_at"])
                snapshot_ms = first_action
                label_context = {
                    "firstActionAt": iso_timestamp(first_action),
                    "firstActionType": str(article["first_action_type"] or "unknown"),
                    "mixedOpenAndDown": bool(article["has_open"] and article["has_down"]),
                    "feedId": article["feed_id"],
                    "feed": compact_text(sanitize_outbound_url(article["feed_title"]), 120),
                }
            else:
                reader_profile = current_profile or {}
                label = None
                snapshot_ms = as_of_ms
                label_context = None
            state = state_for_article(
                article, reader_profile=reader_profile, snapshot_ms=snapshot_ms
            )
            row = {
                "id": str(article["id"]),
                "label": label,
                "state": state,
                "baseline": baseline_for(article, temporal=temporal),
                "imageUrl": article["image_url"],
            }
            if label_context is not None:
                row["labelContext"] = label_context
            rows.append(row)

        metadata = {
            "profileMode": mode,
            "inputSnapshot": str(input_path.resolve()),
            "readOnly": True,
            "exportedAtUtc": iso_timestamp(as_of_ms),
            "cutoffUtc": iso_timestamp(cutoff_ms),
            "stateSnapshotSemantics": (
                (
                    "profile is frozen at cutoff; candidate state uses first post-cutoff label "
                    "timestamp; article text fields are read from the supplied snapshot and may "
                    "have been edited after either time"
                )
                if temporal
                else (
                    "profile and article metadata reflect the supplied snapshot as of exportedAtUtc"
                )
            ),
            "profileReconstruction": (
                (
                    "Replayed active manual interactions before cutoff, excluding the candidate. "
                    "AI features require processed_at <= the interaction and < cutoff."
                )
                if temporal
                else "Mirrors current user_preference_memory and all-time source counts from jev.ts"
            ),
            "labelSemantics": (
                (
                    "Only active manual opens and downvotes count. Any downvote yields label=0, "
                    "otherwise an open yields label=1. Opens are weak positives. There is no "
                    "impression log."
                )
                if temporal
                else (
                    "No label assigned; candidates are eligible active articles with no "
                    "open/read/thumbs_down/thumbs_up/boost interaction and are intended for "
                    "prospective follow-up."
                )
            ),
            "baselineSemantics": (
                (
                    "Jev, heuristic and combined scores come from ranking_scores recorded before "
                    "the first active manual open or downvote (timestamp, then rowid). Missing "
                    "or invalid scores and the combined zero sentinel are null. "
                    "Logged scores can reflect feedback since cutoff. "
                    "aiComposite requires all three scores at the first action."
                )
                if temporal
                else "Baseline scores reflect the current stored snapshot."
            ),
            "aiCompositeFormula": "0.7*relevance + 0.2*quality + 0.1*novelty",
            "baselineScoredRows": {
                key: sum(row["baseline"][key] is not None for row in rows)
                for key in ("jevScore", "heuristic", "storedCombinedScore", "aiComposite")
            },
            "aiMetadataPolicy": (
                (
                    "Temporal history requires processed_at <= each interaction and before cutoff; "
                    "candidate metadata is included only when processed_at <= its first labeling "
                    "event."
                )
                if temporal
                else "Current candidate metadata is included as stored in the snapshot."
            ),
            "selection": sample_stats,
            "samplingPolicy": (
                "deterministic SHA-256 article-id sample within each label; "
                "all negatives retained when below cap"
            ),
            "profileStats": profile_stats,
            "profileInteractionTypeCounts": dict(sorted(history_types.items())),
            "rowCount": len(rows),
            "database": {
                "sqliteVersion": sqlite3.sqlite_version,
                "articleCount": int(
                    connection.execute("SELECT COUNT(*) AS n FROM articles").fetchone()["n"]
                ),
                "interactionCount": int(
                    connection.execute("SELECT COUNT(*) AS n FROM user_interactions").fetchone()[
                        "n"
                    ]
                ),
            },
        }
        return {"provenance": metadata, "rows": rows}
    finally:
        connection.close()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", help="SQLite production snapshot path (opened read-only)")
    parser.add_argument("output", help="JSON output path, or '-' for stdout")
    parser.add_argument(
        "--immutable",
        action="store_true",
        help=(
            "Open with SQLite immutable=1 for a detached snapshot that cannot change "
            "(skips locking/sidecars on read-only mounts; ignores any -wal file)"
        ),
    )
    parser.add_argument("--profile", choices=("current", "temporal"), default="temporal")
    parser.add_argument(
        "--cutoff",
        default=DEFAULT_CUTOFF,
        help=f"Temporal profile cutoff (default: {DEFAULT_CUTOFF})",
    )
    parser.add_argument(
        "--as-of", help="Current profile/state timestamp as ISO-8601 UTC; defaults to export time"
    )
    parser.add_argument(
        "--max-per-label", type=int, default=40, help="Temporal rows per label (default: 40)"
    )
    parser.add_argument(
        "--current-limit",
        type=int,
        default=80,
        help="Current unlabeled rows to export (default: 80)",
    )
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        result = export_cohort(args)
        encoded = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
        if args.output == "-":
            sys.stdout.write(encoded + "\n")
        else:
            output_path = Path(args.output).expanduser()
            if output_path.resolve() == Path(args.input).expanduser().resolve():
                raise ValueError("Input snapshot and output JSON path must differ")
            output_path.parent.mkdir(parents=True, exist_ok=True)
            output_path.write_text(encoded + "\n", encoding="utf-8")
            print(
                json.dumps(
                    {
                        "output": str(output_path.resolve()),
                        "rows": result["provenance"]["rowCount"],
                        "profile": result["provenance"]["profileMode"],
                        "selection": result["provenance"]["selection"],
                    },
                    ensure_ascii=False,
                ),
                file=sys.stderr,
            )
    except (OSError, sqlite3.Error, ValueError) as error:
        parser.error(str(error))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
