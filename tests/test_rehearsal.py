import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from stagevocab.catalog.library import REHEARSALS, rehearsal_clip
from stagevocab.web import make_server


class RehearsalHTTPTests(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / "rehearsal.sqlite3"
        self.server = make_server(self.path, "127.0.0.1", 0)
        self.thread = Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def stop(self):
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()

    def api(self, path, payload=None):
        args = {} if payload is None else {
            "data": json.dumps(payload).encode(),
            "headers": {"Content-Type": "application/json"},
        }
        with urlopen(Request(self.url + "/api" + path, **args), timeout=3) as response:
            return json.load(response)

    def api_error(self, path, payload):
        try:
            self.api(path, payload)
        except HTTPError as failure:
            return failure.code, json.loads(failure.read().decode())
        raise AssertionError("请求应当失败")

    def load_demo(self, name="duo-wing-gather"):
        demo = self.api("/demos/" + name)
        self.assertEqual(demo["kind"], "rehearsal")
        suggestion = self.api("/clips/" + demo["id"] + "/rehearsal")
        return demo, suggestion

    def test_suggestion_finds_two_words_with_relaxation_gap(self):
        catalog = self.api("/catalog")
        self.assertEqual({row["id"] for row in catalog["rehearsals"]}, set(REHEARSALS))
        for name, first, second in (
            ("duo-wing-gather", "wing", "gather"),
            ("duo-seed-marker", "seed", "marker"),
            ("duo-gather-wing", "gather", "wing"),
            ("duo-marker-shelter", "marker", "shelter"),
        ):
            demo, suggestion = self.load_demo(name)
            self.assertEqual(suggestion["adapter"], "rehearsal-window-v1")
            self.assertEqual([entry["word"]["id"] for entry in suggestion["entries"]],
                             [first, second])
            self.assertEqual(suggestion["entries"][0]["start"], 0)
            self.assertEqual(suggestion["entries"][1]["stop"], suggestion["frames"])
            for entry in suggestion["entries"]:
                self.assertEqual(entry["distance"], 0.0)
                self.assertEqual(entry["stop"] - entry["start"], suggestion["window"])
                self.assertLess(entry["rival"]["distance"], 999)
            self.assertGreater(suggestion["gap"]["frames"], 0)
            self.assertEqual(suggestion["gap"]["start"], suggestion["entries"][0]["stop"])
            self.assertEqual(suggestion["gap"]["stop"], suggestion["entries"][1]["start"])

    def test_teacher_can_edit_range_and_word_before_confirming(self):
        demo, suggestion = self.load_demo()
        edited = [
            {"word_id": "seed", "start": 0, "stop": 10},
            {"word_id": "gather", "start": 26, "stop": 45},
        ]
        record = self.api("/rehearsal-reviews", {"clip_id": demo["id"], "entries": edited})
        self.assertEqual(record["kind"], "rehearsal")
        self.assertEqual([entry["word"]["id"] for entry in record["entries"]], ["seed", "gather"])
        self.assertEqual([(entry["start"], entry["stop"]) for entry in record["entries"]],
                         [(0, 10), (26, 45)])
        rows = self.api("/rehearsals")["rows"]
        self.assertEqual([row["id"] for row in rows], [record["id"]])
        self.assertEqual(self.api("/rehearsals?clip=" + demo["id"])["rows"][0]["id"],
                         record["id"])
        # Rehearsal confirmations never appear in the single-word review desk.
        self.assertEqual(self.api("/reviews"), [])

    def test_overlapping_ranges_are_conflict_with_shared_frames(self):
        demo, suggestion = self.load_demo()
        overlapping = [
            {"word_id": "wing", "start": 0, "stop": 19},
            {"word_id": "gather", "start": 18, "stop": 37},
        ]
        code, body = self.api_error("/rehearsal-reviews",
                                    {"clip_id": demo["id"], "entries": overlapping})
        self.assertEqual(code, 409)
        self.assertEqual(body["conflict"], {"start": 18, "stop": 19, "frames": 1})
        self.assertIn("重叠", body["error"])
        # Touching half-open ranges (stop == start) are not a conflict.
        touching = [
            {"word_id": "wing", "start": 0, "stop": 19},
            {"word_id": "gather", "start": 19, "stop": 38},
        ]
        record = self.api("/rehearsal-reviews", {"clip_id": demo["id"], "entries": touching})
        self.assertEqual(len(record["entries"]), 2)

    def test_invalid_entries_are_rejected(self):
        demo, _ = self.load_demo()
        cases = (
            [{"word_id": "unknown", "start": 0, "stop": 19},
             {"word_id": "gather", "start": 26, "stop": 45}],
            [{"word_id": "wing", "start": 5, "stop": 5},
             {"word_id": "gather", "start": 26, "stop": 45}],
            [{"word_id": "wing", "start": 0, "stop": 99},
             {"word_id": "gather", "start": 26, "stop": 45}],
        )
        for entries in cases:
            code, body = self.api_error("/rehearsal-reviews",
                                        {"clip_id": demo["id"], "entries": entries})
            self.assertEqual(code, 400)
            self.assertTrue(body["error"])
        code, body = self.api_error("/rehearsal-reviews",
                                    {"clip_id": demo["id"], "entries": entries[:1]})
        self.assertEqual(code, 400)

    def test_rehearsal_exercise_plays_only_own_segments_and_grades_in_order(self):
        demo, suggestion = self.load_demo()
        record = self.api("/rehearsal-reviews", {
            "clip_id": demo["id"],
            "entries": [{"word_id": entry["word"]["id"], "start": entry["start"],
                         "stop": entry["stop"]} for entry in suggestion["entries"]],
        })
        exercise = self.api("/exercises", {"review_id": record["id"]})
        self.assertEqual(exercise["kind"], "rehearsal")
        self.assertEqual(self.api("/exercises", {"review_id": record["id"]})["id"], exercise["id"])
        self.assertEqual(exercise["answered"], [])
        self.assertNotIn("answer", exercise)
        items = exercise["items"]
        self.assertEqual([item["index"] for item in items], [0, 1])
        # Each item only exposes its own confirmed frame range.
        self.assertEqual(items[0]["segment"], {"start": 0, "stop": 19})
        self.assertEqual(items[1]["segment"], {"start": 26, "stop": 45})
        for item in items:
            self.assertEqual(len(item["choices"]), 3)

        # Out-of-order answer is refused.
        code, body = self.api_error(
            "/exercises/" + str(exercise["id"]) + "/answer",
            {"choice": "gather", "item": 1})
        self.assertEqual(code, 400)
        self.assertIn("顺序", body["error"])

        first = self.api("/exercises/" + str(exercise["id"]) + "/answer",
                         {"choice": "wing", "item": 0})
        self.assertTrue(first["correct"])
        self.assertFalse(first["finished"])
        self.assertEqual(first["contrast"]["rival"]["family"], first["answer"]["family"])
        # Re-answering the same item is refused.
        code, body = self.api_error(
            "/exercises/" + str(exercise["id"]) + "/answer",
            {"choice": "wing", "item": 0})
        self.assertEqual(code, 400)

        reopened = self.api("/exercises/" + str(exercise["id"]))
        self.assertEqual(reopened["answered"], [0])

        second = self.api("/exercises/" + str(exercise["id"]) + "/answer",
                          {"choice": "gather", "item": 1})
        self.assertTrue(second["correct"])
        self.assertTrue(second["finished"])

        # A choice outside the item's option set is rejected.
        other_review = self.api("/rehearsal-reviews", {
            "clip_id": demo["id"],
            "entries": [{"word_id": entry["word"]["id"], "start": entry["start"],
                         "stop": entry["stop"]} for entry in suggestion["entries"]],
        })
        other = self.api("/exercises", {"review_id": other_review["id"]})
        code, body = self.api_error(
            "/exercises/" + str(other["id"]) + "/answer", {"choice": "nope", "item": 0})
        self.assertEqual(code, 400)

    def test_public_exercise_never_leaks_answers_and_relaxation_frames_unassigned(self):
        demo, suggestion = self.load_demo()
        record = self.api("/rehearsal-reviews", {
            "clip_id": demo["id"],
            "entries": [{"word_id": entry["word"]["id"], "start": entry["start"],
                         "stop": entry["stop"]} for entry in suggestion["entries"]],
        })
        exercise = self.api("/exercises", {"review_id": record["id"]})
        # The student-facing payload exposes choices and ranges, never the answer key.
        self.assertNotIn("answer", exercise)
        for item in exercise["items"]:
            self.assertEqual(set(item.keys()), {"index", "segment", "choices"})
            self.assertEqual(len({c["id"] for c in item["choices"]}), 3)
            self.assertTrue(all(set(choice.keys()) == {"id", "label"}
                                for choice in item["choices"]))

        # The relaxation gap belongs to neither confirmed word segment.
        first, second = (item["segment"] for item in exercise["items"])
        gap = suggestion["gap"]
        self.assertEqual(first["stop"], gap["start"])
        self.assertEqual(second["start"], gap["stop"])
        self.assertGreater(gap["frames"], 0)
        covered = sorted(
            frame for item in exercise["items"]
            for frame in range(item["segment"]["start"], item["segment"]["stop"]))
        gap_frames = list(range(gap["start"], gap["stop"]))
        self.assertEqual(covered, sorted(set(covered)))
        self.assertFalse(set(covered) & set(gap_frames))

    def test_exercise_list_distinguishes_kinds_and_legacy_flow_unchanged(self):
        demo, suggestion = self.load_demo()
        record = self.api("/rehearsal-reviews", {
            "clip_id": demo["id"],
            "entries": [{"word_id": entry["word"]["id"], "start": entry["start"],
                         "stop": entry["stop"]} for entry in suggestion["entries"]],
        })
        self.api("/exercises", {"review_id": record["id"]})
        listed = self.api("/exercises")
        self.assertEqual([row["kind"] for row in listed], ["rehearsal"])

        # The legacy single-word review and exercise flow still works on its own.
        overlap = self.api("/demos/overlap")
        review = self.api("/reviews", {"clip_id": overlap["id"], "word_id": "seed",
                                       "rationale": "旧流程"})
        legacy = self.api("/exercises", {"review_id": review["id"]})
        self.assertNotIn("kind", legacy)
        self.assertEqual(len(legacy["segments"]), 3)
        result = self.api("/exercises/" + str(legacy["id"]) + "/answer", {"choice": "seed"})
        self.assertTrue(result["correct"])
        kinds = {row["id"]: row["kind"] for row in self.api("/exercises")}
        self.assertEqual(kinds[legacy["id"]], "single")

    def test_short_clip_cannot_be_used_for_rehearsal(self):
        clip = rehearsal_clip("wing", "gather")
        # Build a deliberately shortened import payload.
        payload = {"frames": clip.record()["frames"][:19]}
        imported = self.api("/clips", payload)
        code, body = self.api_error("/clips/" + imported["id"] + "/rehearsal", None)
        self.assertEqual(code, 400)
        self.assertIn("39 帧", body["error"])

    def test_static_assets_include_new_modules(self):
        for asset in ("/player.js", "/rehearsal.js", "/studio.js"):
            with urlopen(self.url + asset, timeout=3) as response:
                self.assertEqual(response.status, 200)


if __name__ == "__main__":
    unittest.main()
