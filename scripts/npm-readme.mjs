// npm shows Mermaid blocks as plain code and cannot play GitHub videos. While
// packing, replace the diagrams with the rendered images in docs/images and the
// video with a linked thumbnail, then restore the original README afterwards.
// The demo link and thumbnail point to GitHub, so changing the video there does
// not need a new npm version.
// Re-render an image after editing its diagram.
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const readme = "README.md";
const backup = ".README.md.orig";
const images = [
  ["architecture-overview", "Architecture overview: you, the coding agent, the computer server and your apps"],
  ["architecture-core", "Inside the computer server: safety checks and the macOS helper"],
];
const video = /^https:\/\/github\.com\/user-attachments\/assets\/\S+$/gm;
const hosted = /https:\/\/jumpshare\.com\/share\/\w+/g;
const demo = "https://github.com/GreyyDaze/supervised-computer-use#readme";
const thumbnail =
  "https://raw.githubusercontent.com/GreyyDaze/supervised-computer-use/main/docs/images/demo-thumbnail.jpg";

function restore() {
  if (!existsSync(backup)) return;
  copyFileSync(backup, readme);
  rmSync(backup);
}

function swap() {
  restore();
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  const source = readFileSync(readme, "utf8");
  let count = 0;
  const imageUrl = (file) =>
    `https://unpkg.com/supervised-computer-use@${version}/docs/images/${file}`;
  const diagrams = source.replace(/^```mermaid\n[\s\S]*?^```$/gm, () => {
    const [name, alt] = images[count++] ?? [];
    return `![${alt}](${imageUrl(`${name}.png`)})`;
  });
  if (count !== images.length) {
    throw new Error(`Expected ${images.length} Mermaid blocks in ${readme}, found ${count}`);
  }
  const videos = source.match(video)?.length ?? 0;
  if (videos !== 1) throw new Error(`Expected 1 demo video in ${readme}, found ${videos}`);
  const output = diagrams
    .replace(video, `[![Watch the demo video](${thumbnail})](${demo})`)
    .replace(hosted, demo);
  copyFileSync(readme, backup);
  writeFileSync(readme, output);
}

const action = process.argv[2];
if (action === "swap") swap();
else if (action === "restore") restore();
else throw new Error("Usage: node scripts/npm-readme.mjs <swap|restore>");
