// Shared skeleton player used by the studio and the rehearsal desk.

const LINKS = [
  ["left_shoulder", "right_shoulder"], ["left_shoulder", "left_elbow"],
  ["right_shoulder", "right_elbow"], ["left_elbow", "left_wrist"],
  ["right_elbow", "right_wrist"], ["left_shoulder", "hip"], ["right_shoulder", "hip"],
];

export function node(tag, text) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  return el;
}

export function button(text, action) {
  const el = node("button", text);
  el.type = "button";
  el.addEventListener("click", action);
  return el;
}

export class Player {
  constructor(container, label) {
    this.canvas = node("canvas");
    this.canvas.width = 640;
    this.canvas.height = 360;
    this.canvas.setAttribute("aria-label", label);
    this.play = button("播放", () => this.toggle());
    this.slider = node("input");
    this.slider.type = "range";
    this.slider.min = 0;
    this.slider.setAttribute("aria-label", label + "帧");
    this.slider.addEventListener("input", () => {
      this.pause();
      this.window = [0, this.frames.length];
      this.restricted = false;
      this.seek(Number(this.slider.value));
    });
    this.readout = node("output");
    this.controls = node("div");
    this.controls.className = "controls";
    this.controls.append(this.play, this.slider, this.readout);
    this.mount = document.getElementById(container);
    this.mount.hidden = true;
    this.mount.append(this.canvas, this.controls);
  }

  load(clip) {
    this.pause();
    this.frames = clip.frames;
    this.slider.max = this.frames.length - 1;
    this.window = [0, this.frames.length];
    this.restricted = false;
    const points = this.frames.flatMap((frame) => Object.values(frame.joints));
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    const left = Math.min(...xs);
    const right = Math.max(...xs);
    const top = Math.min(...ys);
    const bottom = Math.max(...ys);
    const scale = Math.min(520 / Math.max(1, right - left), 270 / Math.max(1, bottom - top));
    this.project = ([x, y]) => [320 + (x - (left + right) / 2) * scale,
                               180 + (y - (top + bottom) / 2) * scale];
    this.mount.hidden = false;
    this.seek(0);
  }

  segment(start, stop) {
    this.pause();
    this.window = [start, stop];
    this.restricted = false;
    this.seek(start);
  }

  // Restricted playback can only show the frames of one confirmed word.
  restrict(start, stop) {
    this.pause();
    this.window = [start, stop];
    this.restricted = true;
    this.seek(start);
  }

  seek(index) {
    this.index = index;
    this.slider.value = index;
    const frame = this.frames[index];
    this.readout.textContent = (index + 1) + "/" + this.frames.length + " · " + frame.at + " ms";
    const context = this.canvas.getContext("2d");
    context.fillStyle = "#143239";
    context.fillRect(0, 0, 640, 360);
    context.lineWidth = 1;
    context.strokeStyle = "#2c4b50";
    for (let x = 40; x < 640; x += 40) {
      context.beginPath();
      context.moveTo(x, 0);
      context.lineTo(x, 360);
      context.stroke();
    }
    for (const [a, b] of LINKS) {
      context.beginPath();
      context.moveTo(...this.project(frame.joints[a]));
      context.lineTo(...this.project(frame.joints[b]));
      context.strokeStyle = b === "right_wrist" ? "#fbc994" : "#a0ddcd";
      context.lineWidth = 7;
      context.lineCap = "round";
      context.stroke();
    }
    for (const [name, point] of Object.entries(frame.joints)) {
      context.fillStyle = name === "right_wrist" ? "#fbc994" : "#d3fff0";
      context.beginPath();
      context.arc(...this.project(point), name.endsWith("wrist") ? 9 : 5, 0, Math.PI * 2);
      context.fill();
    }
  }

  pause() {
    clearTimeout(this.timer);
    this.timer = null;
    this.play.textContent = "播放";
  }

  toggle() {
    if (this.timer) return this.pause();
    if (this.index >= this.window[1] - 1) this.seek(this.window[0]);
    this.play.textContent = "暂停";
    this.tick();
  }

  tick() {
    const next = this.index + 1;
    if (next >= this.window[1]) return this.pause();
    const delay = this.frames[next].at - this.frames[this.index].at;
    this.timer = setTimeout(() => {
      this.seek(next);
      this.tick();
    }, delay);
  }
}
