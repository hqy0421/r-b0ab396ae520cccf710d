"""Teacher confirmation of a two-word rehearsal take.

Each confirmation keeps two editable frame ranges with their own word meaning
and the suggestion snapshot that produced the defaults. Two ranges that occupy
the same frame are rejected with the offending frame interval so the page can
point at the conflict.
"""

import json

from stagevocab.catalog.fields import schema
from stagevocab.matching.rehearsal import REHEARSAL_ADAPTER


class RehearsalConflict(ValueError):
    """Raised when the two confirmed ranges share at least one frame."""

    def __init__(self, message, conflict):
        super().__init__(message)
        self.conflict = conflict


def normalize_entries(raw, frame_count, vocab):
    schema(raw, "clip_id entries", "连排确认")
    entries = raw["entries"]
    if not isinstance(entries, list) or len(entries) != 2:
        raise ValueError("连排确认需要两个词段。")
    normalized = []
    for position, row in enumerate(entries):
        schema(row, "word_id start stop", "连排词段")
        word_id = row["word_id"]
        if not isinstance(word_id, str) or word_id not in vocab:
            raise ValueError("第 " + str(position + 1) + " 段请选择词库中的词义。")
        start, stop = row["start"], row["stop"]
        if type(start) is not int or type(stop) is not int:
            raise ValueError("帧段边界须为整数帧号。")
        if not 0 <= start < stop <= frame_count:
            raise ValueError("第 " + str(position + 1) + " 段帧段须落在原片范围内且至少包含一帧。")
        normalized.append({"index": position, "word_id": word_id, "start": start, "stop": stop})
    return normalized


def overlap_between(entries):
    """Shared half-open frame interval of the two ranges, or None."""
    low = max(entries[0]["start"], entries[1]["start"])
    high = min(entries[0]["stop"], entries[1]["stop"])
    if low >= high:
        return None
    return {"start": low, "stop": high, "frames": high - low}


class RehearsalDesk:
    def __init__(self, library, scanner):
        self.library = library
        self.scanner = scanner

    def suggest(self, clip_id):
        clip = self.library.get(clip_id)
        return self.scanner.suggest(clip)

    def confirm(self, raw):
        entries = normalize_entries(raw, len(self.library.get(raw["clip_id"]).frames),
                                    self.library.vocabulary())
        collision = overlap_between(entries)
        if collision is not None:
            raise RehearsalConflict(
                "两个词段在第 " + str(collision["start"] + 1) + "–" + str(collision["stop"]) +
                " 帧重叠，请先调整范围。", collision)
        clip_id = raw["clip_id"]
        snapshot = {"adapter": REHEARSAL_ADAPTER, "suggestion": self.scanner.suggest(
            self.library.get(clip_id))}
        stored = [{"index": row["index"], "word_id": row["word_id"],
                   "start": row["start"], "stop": row["stop"]} for row in entries]
        with self.library.write() as db:
            cursor = db.execute(
                "INSERT INTO reviews (clip_id, word_id, rationale, suggestions, kind, entries) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (clip_id, entries[0]["word_id"], "",
                 json.dumps(snapshot, ensure_ascii=False), "rehearsal",
                 json.dumps(stored, ensure_ascii=False)),
            )
            review_id = cursor.lastrowid
        return self.get(review_id)

    def get(self, review_id):
        with self.library.write() as db:
            row = db.execute("SELECT * FROM reviews WHERE id = ?", (review_id,)).fetchone()
        if row is None:
            raise KeyError("找不到确认记录")
        if row["kind"] != "rehearsal":
            raise KeyError("这条确认不是连排确认。")
        return self.describe(row)

    def list(self, clip_id=None):
        sql, args = "SELECT * FROM reviews WHERE kind = 'rehearsal'", ()
        if clip_id is not None:
            sql += " AND clip_id = ?"
            args = (clip_id,)
        with self.library.write() as db:
            rows = db.execute(sql + " ORDER BY id DESC", args).fetchall()
        return [self.describe(row) for row in rows]

    def describe(self, row):
        vocab = self.library.vocabulary()
        stored = json.loads(row["entries"])
        entries = [{**item, "word": vocab[item["word_id"]].record()} for item in stored]
        return {
            "id": row["id"], "kind": "rehearsal", "clip_id": row["clip_id"],
            "recorded_at": row["recorded_at"], "entries": entries,
            "adapter": json.loads(row["suggestions"])["adapter"],
        }
