"""Create and grade segmented exercises anchored to a teacher decision."""

import hashlib
import json

from stagevocab.motion import phases


class PracticeRoom:
    def __init__(self, library, reviews, suggestions, rehearsals=None):
        self.library = library
        self.reviews = reviews
        self.suggestions = suggestions
        self.rehearsals = rehearsals

    def _review_kind(self, review_id):
        with self.library.write() as db:
            row = db.execute("SELECT kind FROM reviews WHERE id = ?", (review_id,)).fetchone()
        if row is None:
            raise KeyError("找不到确认记录")
        return row["kind"] or "single"

    def create(self, review_id):
        kind = self._review_kind(review_id)
        if kind == "rehearsal":
            return self._create_rehearsal(review_id, self.rehearsals.get(review_id))
        review = self.reviews.get(review_id)
        source = self.library.get(review["clip_id"])
        target = review["word"]
        ranked = [row["word"] for row in review["ranking"]]
        ranked_ids = {word["id"] for word in ranked}
        options = ranked + [word.record() for word in self.library.vocabulary().values()
                            if word.id not in ranked_ids]
        rivals = [word for word in options if word["id"] != target["id"]]
        same_family = [word for word in rivals if word["family"] == target["family"]]
        remaining = [word for word in rivals if word["family"] != target["family"]]
        top_rival = review["proposed"] if review["outcome"] == "错例" else (same_family or rivals)[0]
        other = [word for word in same_family + remaining if word["id"] != top_rival["id"]]
        choices = sorted([target, top_rival, *other[:1]], key=lambda word:
                         hashlib.sha256(f"{review_id}/{word['id']}".encode()).digest())
        contrast = self.suggestions.contrast(target["id"], top_rival["id"])
        data = {
            "kind": "single", "review_id": review_id, "clip_id": review["clip_id"], "answer": target,
            "segments": [part.record() for part in phases(source)],
            "choices": [{"id": word["id"], "label": word["label"]} for word in choices],
            "contrast": contrast,
        }
        with self.library.write() as db:
            db.execute("INSERT OR IGNORE INTO exercises (review_id, data) VALUES (?, ?)",
                       (review_id, json.dumps(data, ensure_ascii=False)))
            row = db.execute("SELECT id FROM exercises WHERE review_id = ?", (review_id,)).fetchone()
        return self.get(row["id"])

    def _create_rehearsal(self, review_id, review):
        """One exercise whose items follow the teacher's confirmed order."""
        items = []
        for entry in review["entries"]:
            target = entry["word"]
            candidates = [word for word in self.library.vocabulary().values()
                          if word.id != target["id"]]
            candidates.sort(key=lambda word: (
                0 if word.family == target["family"] else 1, word.id))
            rival = candidates[0].record()
            other = candidates[1].record()
            choices = sorted([target, rival, other], key=lambda word:
                             hashlib.sha256(
                                 f"{review_id}/{entry['index']}/{word['id']}".encode()).digest())
            items.append({
                "index": entry["index"], "answer": target,
                "rival_id": rival["id"],
                "segment": {"start": entry["start"], "stop": entry["stop"]},
                "choices": [{"id": word["id"], "label": word["label"]} for word in choices],
            })
        data = {"kind": "rehearsal", "review_id": review_id,
                "clip_id": review["clip_id"], "items": items}
        with self.library.write() as db:
            db.execute("INSERT OR IGNORE INTO exercises (review_id, data) VALUES (?, ?)",
                       (review_id, json.dumps(data, ensure_ascii=False)))
            row = db.execute("SELECT id FROM exercises WHERE review_id = ?", (review_id,)).fetchone()
        return self.get(row["id"])

    def load(self, exercise_id):
        with self.library.write() as db:
            row = db.execute("SELECT data FROM exercises WHERE id = ?", (exercise_id,)).fetchone()
        if row is None:
            raise KeyError("找不到练习")
        return json.loads(row["data"])

    def get(self, exercise_id):
        data = self.load(exercise_id)
        if data.get("kind") == "rehearsal":
            with self.library.write() as db:
                answered = db.execute(
                    "SELECT item FROM attempts WHERE exercise_id = ? ORDER BY id",
                    (exercise_id,)).fetchall()
            return {
                "id": exercise_id, "kind": "rehearsal", "clip_id": data["clip_id"],
                "answered": [row["item"] for row in answered],
                "items": [{
                    "index": item["index"],
                    "segment": {key: item["segment"][key] for key in ("start", "stop")},
                    "choices": item["choices"],
                } for item in data["items"]],
            }
        return {
            "id": exercise_id, "clip_id": data["clip_id"], "choices": data["choices"],
            "segments": [{key: part[key] for key in ("name", "start", "stop")}
                         for part in data["segments"]],
        }

    def list(self):
        with self.library.write() as db:
            rows = db.execute("""
                SELECT exercises.id, clip_id, data FROM exercises
                JOIN reviews ON reviews.id = exercises.review_id ORDER BY exercises.id DESC
            """).fetchall()
        result = []
        for row in rows:
            kind = json.loads(row["data"]).get("kind", "single")
            result.append({"id": row["id"], "clip_id": row["clip_id"], "kind": kind})
        return result

    def answer(self, exercise_id, choice, item=None):
        data = self.load(exercise_id)
        if data.get("kind") == "rehearsal":
            return self._answer_rehearsal(exercise_id, data, choice, item)
        if choice not in {word["id"] for word in data["choices"]}:
            raise ValueError("此词不在练习选项中")
        correct = data["answer"]["id"] == choice
        with self.library.write() as db:
            cursor = db.execute(
                "INSERT INTO attempts (exercise_id, choice, correct, item) VALUES (?, ?, ?, ?)",
                (exercise_id, choice, int(correct), None),
            )
            attempt_id = cursor.lastrowid
        return {"correct": correct, "answer": data["answer"], "contrast": data["contrast"],
                "selected": choice, "attempt_id": attempt_id}

    def _answer_rehearsal(self, exercise_id, data, choice, item):
        if type(item) is not int or not 0 <= item < len(data["items"]):
            raise ValueError("请指定要作答的词段序号。")
        target = data["items"][item]
        if choice not in {word["id"] for word in target["choices"]}:
            raise ValueError("此词不在该词段的选项中。")
        with self.library.write() as db:
            db.execute("BEGIN IMMEDIATE")
            done = [row["item"] for row in db.execute(
                "SELECT item FROM attempts WHERE exercise_id = ? ORDER BY id", (exercise_id,))]
            expected = len(done)
            if item in done:
                raise ValueError("这一段已经作答，请按顺序回答下一段。")
            if item != expected:
                raise ValueError("请按确认顺序先回答第 " + str(expected + 1) + " 段。")
            correct = target["answer"]["id"] == choice
            cursor = db.execute(
                "INSERT INTO attempts (exercise_id, choice, correct, item) VALUES (?, ?, ?, ?)",
                (exercise_id, choice, int(correct), item),
            )
            attempt_id = cursor.lastrowid
        contrast = self.suggestions.contrast(target["answer"]["id"], target["rival_id"])
        return {
            "kind": "rehearsal", "item": item, "correct": correct,
            "answer": target["answer"], "selected": choice, "attempt_id": attempt_id,
            "contrast": contrast,
            "finished": item == len(data["items"]) - 1,
        }
