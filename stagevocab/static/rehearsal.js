// Teacher rehearsal desk: suggest two frame ranges with their words, let the
// teacher edit either range or meaning, flag shared frames, then confirm.

import { Player, button, node } from "./player.js";

async function api(path, options) {
  const response = await fetch("/api" + path, options);
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error);
    error.status = response.status;
    error.data = result;
    throw error;
  }
  return result;
}

function post(path, body) {
  return api(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function overlap(a, b) {
  const start = Math.max(a.start, b.start);
  const stop = Math.min(a.stop, b.stop);
  return start < stop ? { start, stop, frames: stop - start } : null;
}

export function showRehearsal(dialog, { vocabulary, onConfirmed }) {
  const header = node("header");
  const title = node("h2", "连排试片切词");
  header.append(title, button("关闭连排工作台", () => dialog.close()));

  const statusLine = node("p");
  statusLine.setAttribute("role", "status");
  const workspace = node("div");
  workspace.className = "class-workspace";

  const intake = node("section");
  intake.className = "class-panel";
  const demoSelect = node("select");
  const loadBtn = button("载入连排试片", () => loadDemo());
  const intakeControls = node("div");
  intakeControls.className = "class-controls";
  intakeControls.append(demoSelect, loadBtn);
  intake.append(node("h3", "选择试片"), intakeControls);

  const editor = node("section");
  editor.className = "class-panel";
  editor.hidden = true;
  const gapLine = node("p");
  const conflictLine = node("p");
  conflictLine.className = "conflict-banner";
  conflictLine.hidden = true;
  const entriesRoot = node("div");
  const confirmBtn = button("确认两个词段", () => confirm());
  confirmBtn.className = "primary";
  editor.append(node("h3", "两个原片帧段与词义"), gapLine, conflictLine, entriesRoot, confirmBtn);

  const playerMount = node("div");
  playerMount.id = "rehearsal-player-mount";
  const playerPanel = node("section");
  playerPanel.className = "class-panel";
  playerPanel.hidden = true;
  playerPanel.append(node("h3", "试片播放器"), playerMount);

  workspace.append(intake, playerPanel, editor);
  dialog.replaceChildren(header, statusLine, workspace);
  dialog.showModal();

  const player = new Player("rehearsal-player-mount", "连排试片");
  let clipId = null;
  let frameCount = 0;
  let entries = [];
  let candidatesByEntry = [];

  function say(message, error = false) {
    statusLine.textContent = message;
    statusLine.classList.toggle("error", error);
  }

  api("/catalog").then((catalog) => {
    demoSelect.replaceChildren(...catalog.rehearsals.map((demo) => {
      const option = node("option", demo.title);
      option.value = demo.id;
      return option;
    }));
  });

  async function loadDemo() {
    say("读取连排试片…");
    const demo = await api("/demos/" + demoSelect.value);
    clipId = demo.id;
    const [media, suggestion] = await Promise.all([
      api("/media/" + clipId), api("/clips/" + clipId + "/rehearsal"),
    ]);
    frameCount = suggestion.frames;
    entries = suggestion.entries.map((entry) => ({
      index: entry.index, wordId: entry.word.id,
      start: entry.start, stop: entry.stop,
    }));
    candidatesByEntry = suggestion.entries.map((entry) => entry.candidates);
    player.load(media);
    playerPanel.hidden = false;
    editor.hidden = false;
    gapLine.textContent = suggestion.gap.frames
      ? "建议两段之间的第 " + (suggestion.gap.start + 1) + "–" + suggestion.gap.stop +
        " 帧为放松动作，可留空不切给任何词。"
      : "两个建议帧段首尾相接，没有放松帧。";
    renderEntries();
    say("已给出两个建议帧段，教师可修改任一段的范围或词义。");
  }

  function renderEntries() {
    conflictLine.hidden = true;
    entriesRoot.replaceChildren(...entries.map((entry, position) => {
      const card = node("article");
      card.className = "rehearsal-entry";
      const wordSelect = node("select");
      wordSelect.setAttribute("aria-label", "第 " + (position + 1) + " 段词义");
      wordSelect.replaceChildren(...vocabulary.map((word) => {
        const option = node("option", word.label);
        option.value = word.id;
        return option;
      }));
      wordSelect.value = entry.wordId;
      wordSelect.addEventListener("change", () => {
        entry.wordId = wordSelect.value;
        refreshConflict();
      });

      const startInput = frameInput("起始帧", entry.start + 1, (value) => {
        entry.start = value - 1;
        refreshConflict();
      });
      const stopInput = frameInput("结束帧", entry.stop, (value) => {
        entry.stop = value;
        refreshConflict();
      });
      const play = button("播放该段", () => {
        if (entry.start < entry.stop) player.restrict(entry.start, entry.stop);
      });

      const candidateLine = node("p");
      candidateLine.className = "note";
      const ranked = candidatesByEntry[position] ?? [];
      candidateLine.textContent = ranked.length
        ? "建议匹配：" + ranked.slice(0, 3).map((row) =>
            row.word.label + "（距离 " + row.distance + "）").join("，")
        : "";

      const fields = node("div");
      fields.className = "class-controls";
      const wordLabel = node("label");
      wordLabel.append("词义", wordSelect);
      const startLabel = node("label");
      startLabel.append("起始帧（从 1 起算）", startInput);
      const stopLabel = node("label");
      stopLabel.append("结束帧", stopInput);
      fields.append(wordLabel, startLabel, stopLabel, play);
      card.append(node("h3", "第 " + (position + 1) + " 段"), fields, candidateLine);
      return card;
    }));
    refreshConflict();
  }

  function frameInput(labelText, value, onChange) {
    const input = node("input");
    input.type = "number";
    input.min = 1;
    input.max = frameCount;
    input.value = value;
    input.addEventListener("change", () => {
      const value = Number(input.value);
      if (Number.isInteger(value)) onChange(value);
    });
    input.setAttribute("aria-label", labelText);
    return input;
  }

  function localValidation() {
    for (const entry of entries) {
      if (!Number.isInteger(entry.start) || !Number.isInteger(entry.stop) ||
          !(0 <= entry.start && entry.start < entry.stop && entry.stop <= frameCount)) {
        return "第 " + (entry.index + 1) + " 段帧段无效，需在 1 至 " + frameCount + " 帧内且至少包含一帧。";
      }
    }
    return null;
  }

  function refreshConflict() {
    const collision = overlap(entries[0], entries[1]);
    const cards = entriesRoot.querySelectorAll(".rehearsal-entry");
    if (collision) {
      conflictLine.hidden = false;
      conflictLine.textContent = "冲突：两个范围同时占到第 " + (collision.start + 1) + "–" +
        collision.stop + " 帧（共 " + collision.frames + " 帧），请调整后再确认。";
      confirmBtn.disabled = true;
      cards.forEach((card) => card.classList.add("in-conflict"));
    } else {
      conflictLine.hidden = true;
      confirmBtn.disabled = false;
      cards.forEach((card) => card.classList.remove("in-conflict"));
    }
  }

  async function confirm() {
    const invalid = localValidation();
    if (invalid) {
      say(invalid, true);
      return;
    }
    confirmBtn.disabled = true;
    try {
      const record = await post("/rehearsal-reviews", {
        clip_id: clipId,
        entries: entries.map((entry) => ({
          word_id: entry.wordId, start: entry.start, stop: entry.stop,
        })),
      });
      const words = record.entries.map((entry) => entry.word.label).join(" → ");
      say("已确认连排词段：" + words);
      onConfirmed?.();
    } catch (error) {
      if (error.status === 409 && error.data.conflict) {
        const c = error.data.conflict;
        conflictLine.hidden = false;
        conflictLine.textContent = "冲突：两个范围同时占到第 " + (c.start + 1) + "–" +
          c.stop + " 帧（共 " + c.frames + " 帧），请调整后再确认。";
      }
      say(error.message, true);
    } finally {
      refreshConflict();
    }
  }
}
