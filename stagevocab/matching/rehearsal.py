"""Suggest two source frame ranges for a rehearsal clip that contains two words.

Rehearsal recordings often capture two compound words in one clip with a short
relaxation between them. A fixed-length window is slid across the clip and
ranked against every vocabulary exemplar with the same joint-distance features
as the single-word adapter. The two anchors nearest the clip ends become the
default frame ranges; the frames between them are left as relaxation time.
"""

from stagevocab.catalog.library import synthetic
from stagevocab.matching.suggest import WEIGHTS
from stagevocab.movement.motion import measures

REHEARSAL_ADAPTER = "rehearsal-window-v1"
WINDOW_FRAMES = 19
MIN_FRAMES = 39


def _window_metrics(clip, start, stop):
    """Phase metrics of a clip slice using thirds, matching exemplar windows."""
    width = stop - start
    bounds = (start, start + width // 3, start + 2 * width // 3, stop)
    return [measures(clip.frames[a:b]) for a, b in zip(bounds, bounds[1:])]


def _distance(observed, exemplar):
    total = 0.0
    for weight, actual_phase, model_phase in zip((1, 3, 2), observed, exemplar):
        for name in WEIGHTS:
            total += abs(actual_phase[name] - model_phase[name]) * weight * WEIGHTS[name]
    return round(total, 5)


class RehearsalScanner:
    name = REHEARSAL_ADAPTER

    def __init__(self, library):
        self.library = library
        self.words = library.vocabulary()
        self.exemplars = {
            word.id: _window_metrics(synthetic(word.id), 0, WINDOW_FRAMES)
            for word in self.words.values()
        }

    def scan(self, clip):
        """Return the ranked candidate rows for every legal window start."""
        count = len(clip.frames)
        if count < MIN_FRAMES:
            raise ValueError("连排试片至少需要 39 帧，才能容纳两个词与放松动作。")
        table = []
        for start in range(0, count - WINDOW_FRAMES + 1):
            observed = _window_metrics(clip, start, start + WINDOW_FRAMES)
            ranked = sorted(
                ({"word": self.words[word_id].record(),
                  "distance": _distance(observed, model)}
                 for word_id, model in self.exemplars.items()),
                key=lambda row: (row["distance"], row["word"]["id"]),
            )
            table.append({"start": start, "stop": start + WINDOW_FRAMES, "ranking": ranked})
        return table

    def suggest(self, clip):
        """Pick two anchored windows near the clip ends and describe the gap."""
        count = len(clip.frames)
        table = self.scan(clip)
        head = min(table[:WINDOW_FRAMES], key=lambda row: row["ranking"][0]["distance"])
        tail_zone = table[WINDOW_FRAMES:]
        tail = min(tail_zone, key=lambda row: row["ranking"][0]["distance"])
        entries = [_entry(0, head), _entry(1, tail)]
        gap = {"start": head["stop"], "stop": tail["start"],
               "frames": max(0, tail["start"] - head["stop"])}
        return {"adapter": self.name, "window": WINDOW_FRAMES, "frames": count,
                "entries": entries, "gap": gap}


def _entry(index, row):
    best = row["ranking"][0]
    rival = row["ranking"][1]
    return {
        "index": index, "word": best["word"], "start": row["start"], "stop": row["stop"],
        "distance": best["distance"],
        "candidates": [{"word": item["word"], "distance": item["distance"]}
                       for item in row["ranking"]],
        "rival": {"word": rival["word"], "distance": rival["distance"]},
    }
