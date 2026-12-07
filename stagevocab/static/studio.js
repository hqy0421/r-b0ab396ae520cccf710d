import { showClassroom } from "./classroom.js";
import { Player, button, node } from "./player.js";
import { showRehearsal } from "./rehearsal.js";

const byId = (id) => document.getElementById(id);
const put = (id, content) => { byId(id).textContent = content; };
const state = { current: null, exercise: null, pending: false };

async function api(path, data) {
  const options = data === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  };
  const response = await fetch("/api" + path, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function status(message, error = false) {
  put("status", message);
  byId("status").classList.toggle("error", error);
}

async function run(action) {
  if (state.pending) return;
  state.pending = true;
  try {
    await action();
  } catch (error) {
    status(error.message, true);
  } finally {
    state.pending = false;
  }
}

function fill(id, values, label, value) {
  byId(id).replaceChildren(...values.map((item) => {
    const option = node("option", label(item));
    option.value = value(item);
    return option;
  }));
}

const source = new Player("source-player", "源片");
const reference = new Player("reference-player", "参考片");
const student = new Player("student-player", "练习片");

function sections(container, rows, player) {
  byId(container).replaceChildren(...rows.map(({ name, start, stop }) =>
    button(name + " · 帧 " + (start + 1) + "–" + stop, () => player.segment(start, stop))));
}

async function showCandidate() {
  const row = state.current.ranking.find((entry) => entry.word.id === byId("candidate").value);
  if (!row) return;
  const clip = await api("/exemplars/" + row.word.id);
  if (row.word.id !== byId("candidate").value) return showCandidate();
  reference.load(clip);
  put("meaning", row.word.label + " · " + row.word.meaning + "。" + row.word.cue);
  byId("evidence").replaceChildren(...row.evidence.map((detail) =>
    button(detail.phase + " · " + detail.label + " · 源片 " + detail.actual + " / 参考 " +
      detail.expected, () => {
      source.segment(...detail.source);
      reference.segment(...detail.reference);
    })));
}

async function inspect(id, title, note = "") {
  state.current = await api("/clips/" + id);
  source.load(state.current.clip);
  put("source-title", title);
  put("source-note", note);
  put("source-key", id.slice(0, 12));
  byId("source-key").title = id;
  sections("source-phases", state.current.phases, source);
  fill("candidate", state.current.ranking, (row) => row.word.label + " · " + row.distance,
       (row) => row.word.id);
  byId("rationale").value = "";
  byId("confirmed-word").value = "";
  await showCandidate();
  byId("analysis").hidden = false;
}

function view(which) {
  [source, reference, student].forEach((player) => player.pause());
  for (const name of ["teacher", "student"]) {
    byId(name).hidden = name !== which;
    byId(name + "-tab").setAttribute("aria-pressed", String(name === which));
  }
}

async function showReviews() {
  const records = await api("/reviews" + (byId("misses").checked ? "?misses=1" : ""));
  const rows = records.map((record) => {
    const box = node("article");
    box.className = "record";
    box.append(
      node("h3", "#" + record.id + " · " + record.outcome + " · " + record.word.label),
      node("p", "当时首选：" + (record.proposed?.label ?? "无") + " · " +
           record.clip_id.slice(0, 12) + (record.rationale ? " · " + record.rationale : "")),
      button("回看源片", () => run(() => inspect(record.clip_id, "确认 #" + record.id + " 的源片"))),
      button("生成并打开练习", () => run(async () => {
        const exercise = await api("/exercises", { review_id: record.id });
        await listExercises();
        await openExercise(exercise.id);
        view("student");
        status("练习已就绪");
      })),
    );
    return box;
  });
  byId("reviews").replaceChildren(...(rows.length ? rows : [node("p", "暂无记录")]));
}

async function showRehearsalReviews() {
  const records = (await api("/rehearsals")).rows;
  const rows = records.map((record) => {
    const box = node("article");
    box.className = "record";
    const words = record.entries.map((entry) => entry.word.label).join(" → ");
    const ranges = record.entries.map((entry) =>
      "帧 " + (entry.start + 1) + "–" + entry.stop).join("，");
    box.append(
      node("h3", "连排确认 #" + record.id + " · " + words),
      node("p", ranges + " · " + record.clip_id.slice(0, 12)),
      button("生成并打开练习", () => run(async () => {
        const exercise = await api("/exercises", { review_id: record.id });
        await listExercises();
        await openExercise(exercise.id);
        view("student");
        status("连排练习已就绪");
      })),
    );
    return box;
  });
  byId("rehearsal-reviews").replaceChildren(
    ...(rows.length ? rows : [node("p", "暂无连排确认")]));
}

async function listExercises() {
  const rows = await api("/exercises");
  fill("exercise-list", rows,
       (row) => "练习 #" + row.id + (row.kind === "rehearsal" ? " · 连排" : "") +
         " · " + row.clip_id.slice(0, 8),
       (row) => row.id);
  byId("open-exercise").disabled = rows.length === 0;
}

async function openExercise(id) {
  const exercise = await api("/exercises/" + id);
  student.load(await api("/media/" + exercise.clip_id));
  state.exercise = exercise;
  byId("exercise-list").value = exercise.id;
  if (exercise.kind === "rehearsal") return openRehearsalExercise(exercise);
  sections("segments", exercise.segments, student);
  byId("answers").replaceChildren(...exercise.choices.map((choice) =>
    button(choice.label, () => run(async () => {
      const result = await api("/exercises/" + state.exercise.id + "/answer", { choice: choice.id });
      const { answer, contrast } = result;
      byId("feedback").replaceChildren(
        node("h3", result.correct ? "答对了" : "再观察一次"),
        node("p", "确认词义：" + answer.label + "。 " + answer.meaning),
        node("p", answer.label + "：" + answer.cue),
        node("p", contrast.rival.label + "：" + contrast.rival.cue),
        ...contrast.evidence.map((item) => node("p", item.phase + " · " + item.label +
          " · " + item.actual + " / " + item.expected)),
      );
    }))));
  put("feedback", "");
}

// Rehearsal exercises play only one confirmed segment per item and grade in order.
const rehearsalResults = new Map();

async function openRehearsalExercise(exercise) {
  byId("segments").replaceChildren();
  const answered = new Set(exercise.answered);
  const results = rehearsalResults.get(exercise.id) ?? {};
  const cards = exercise.items.map((item) => {
    const card = node("article");
    card.className = "record rehearsal-item";
    const heading = node("h3", "第 " + (item.index + 1) + " 段 · 帧 " +
      (item.segment.start + 1) + "–" + item.segment.stop);
    const play = button("只播放这一段", () => student.restrict(item.segment.start, item.segment.stop));
    const answerBox = node("div");
    answerBox.className = "actions";
    const stateLine = node("p");
    card.append(heading, play, answerBox, stateLine);
    return { item, card, answerBox, stateLine };
  });
  byId("answers").replaceChildren(node("p", "按确认顺序逐段作答，每段只播放自己的帧段。"),
    ...cards.map((card) => card.card));

  const renderFeedback = () => {
    const feedback = byId("feedback");
    feedback.replaceChildren();
    for (const item of exercise.items) {
      const result = results[item.index];
      if (!result) continue;
      const { answer, contrast } = result;
      feedback.append(
        node("h3", "第 " + (item.index + 1) + " 段 · " + (result.correct ? "答对了" : "再观察一次")),
        node("p", answer.label + "：" + answer.cue),
        node("p", contrast.rival.label + "：" + contrast.rival.cue),
      );
    }
    if (answered.size === exercise.items.length) {
      feedback.append(node("h3", "连排练习完成"));
    }
  };

  for (const card of cards) {
    const { item } = card;
    if (answered.has(item.index)) {
      card.answerBox.replaceChildren();
      const result = results[item.index];
      card.stateLine.textContent = result
        ? (result.correct ? "本段答对了：" : "本段已作答，正确词义是「") +
          result.answer.label + (result.correct ? "" : "」。")
        : "本段已作答。";
      continue;
    }
    if (item.index !== answered.size) {
      card.answerBox.replaceChildren();
      card.stateLine.textContent = "完成前面的词段后解锁。";
      continue;
    }
    student.restrict(item.segment.start, item.segment.stop);
    card.answerBox.replaceChildren(...item.choices.map((choice) =>
      button(choice.label, () => run(async () => {
        const result = await api("/exercises/" + exercise.id + "/answer",
                                 { choice: choice.id, item: item.index });
        results[item.index] = result;
        rehearsalResults.set(exercise.id, results);
        await openExercise(exercise.id);
        status(result.correct ? "第 " + (item.index + 1) + " 段答对了" :
          "第 " + (item.index + 1) + " 段再观察一次");
      }))));
  }
  renderFeedback();
}

byId("teacher-tab").onclick = () => view("teacher");
byId("student-tab").onclick = () => run(async () => { await listExercises(); view("student"); });
byId("open-demo").onclick = () => run(async () => {
  const demo = await api("/demos/" + byId("demos").value);
  await inspect(demo.id, demo.title, demo.note);
  status("试片已载入");
});
byId("upload").onchange = (event) => run(async () => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    if (file.size > 1_000_000) throw new Error("骨架文件超过 1 MB");
    const item = await api("/clips", JSON.parse(await file.text()));
    await inspect(item.id, file.name);
    status("骨架短片已导入");
  } finally {
    event.target.value = "";
  }
});
byId("candidate").onchange = () => run(showCandidate);
byId("review-form").onsubmit = (event) => {
  event.preventDefault();
  run(async () => {
    const record = await api("/reviews", {
      clip_id: state.current.id, word_id: byId("confirmed-word").value,
      rationale: byId("rationale").value,
    });
    await showReviews();
    status("已确认 " + record.word.label + " · " + record.outcome);
  });
};
byId("misses").onchange = () => run(showReviews);
byId("open-exercise").onclick = () => run(() => openExercise(byId("exercise-list").value));

run(async () => {
  const catalog = await api("/catalog");
  fill("demos", catalog.demos, (demo) => demo.title, (demo) => demo.id);
  fill("confirmed-word", [{ id: "", label: "选择词义" }, ...catalog.words],
       (word) => word.label, (word) => word.id);
  await showReviews();
  await showRehearsalReviews();
});

byId("classroom-open").addEventListener("click", () => {
  source.pause(); reference.pause(); student.pause();
  showClassroom(byId("classroom-desk"),state.current?.id);
});

byId("rehearsal-open").addEventListener("click", () => run(async () => {
  source.pause(); reference.pause(); student.pause();
  const catalog = await api("/catalog");
  showRehearsal(byId("rehearsal-desk"), {
    vocabulary: catalog.words,
    onConfirmed: () => run(showRehearsalReviews),
  });
}));
