// node mux.mjs : video/raw.webm + video/timeline.json + voice/narr/*.wav -> out/
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const root = "C:/Users/ACER/Downloads/aether_media";
const tl = JSON.parse(fs.readFileSync(`${root}/video/timeline.json`, "utf8"));
const out = `${root}/out`;
fs.mkdirSync(`${out}/modules`, { recursive: true });
const clips = tl.filter((t) => fs.existsSync(`${root}/voice/narr/${t.id}.wav`));
const LEAD = 0.4; // narration starts slightly after the step begins

// 1. narration track
const args = ["-y"];
for (const c of clips) args.push("-i", `${root}/voice/narr/${c.id}.wav`);
const f = clips.map((c, i) => `[${i}]adelay=${Math.round((c.at + LEAD) * 1000)}:all=1[a${i}]`).join(";")
  + ";" + clips.map((_, i) => `[a${i}]`).join("") + `amix=inputs=${clips.length}:normalize=0,loudnorm=I=-16:TP=-1.5[out]`;
fs.writeFileSync(`${out}/filter.txt`, f);
args.push("-/filter_complex", `${out}/filter.txt`, "-map", "[out]", "-ar", "48000", `${out}/narration.wav`);
execFileSync("ffmpeg", args, { stdio: "inherit" });

// 2. full video
const full = `${out}/Lastrivon-ERP-Full-Walkthrough.mp4`;
execFileSync("ffmpeg", ["-y", "-i", `${root}/video/raw.webm`, "-i", `${out}/narration.wav`, "-map", "0:v", "-map", "1:a",
  "-c:v", "libx264", "-preset", "medium", "-crf", "22", "-pix_fmt", "yuv420p", "-r", "30", "-c:a", "aac", "-b:a", "160k",
  "-movflags", "+faststart", "-shortest", full], { stdio: "inherit" });

// 3. chapters + per-module clips (consecutive steps of one module merged)
const groups = [];
for (let i = 0; i < tl.length - 1; i++) {
  const g = groups.at(-1);
  if (g && g.module === tl[i].module) g.end = tl[i + 1].at;
  else groups.push({ module: tl[i].module, start: tl[i].at, end: tl[i + 1].at });
}
const ts = (s) => new Date(s * 1000).toISOString().slice(11, 19);
fs.writeFileSync(`${out}/chapters.txt`, groups.map((g) => `${ts(g.start)} ${g.module}`).join("\n") + "\n");
groups.forEach((g, i) => {
  const name = `${String(i + 1).padStart(2, "0")}-${g.module.replace(/[^A-Za-z0-9]+/g, "-")}.mp4`;
  execFileSync("ffmpeg", ["-y", "-v", "error", "-ss", String(g.start), "-to", String(g.end), "-i", full,
    "-c:v", "libx264", "-preset", "fast", "-crf", "22", "-c:a", "aac", `${out}/modules/${name}`]);
});
console.log(`full: ${full}\nmodules: ${groups.length}`);
