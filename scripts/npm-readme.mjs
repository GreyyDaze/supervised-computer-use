// npm shows Mermaid blocks as plain code. While packing, replace them with the
// rendered images in docs/images, then restore the original README afterwards.
// Re-render an image after editing its diagram.
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const readme = "README.md";
const backup = ".README.md.orig";
const images = [
  ["architecture-overview", "Architecture overview: you, the coding agent, the computer server and your apps"],
  ["architecture-core", "Inside the computer server: safety checks and the macOS helper"],
];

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
  const output = source.replace(/^```mermaid\n[\s\S]*?^```$/gm, () => {
    const [name, alt] = images[count++] ?? [];
    return `![${alt}](https://unpkg.com/supervised-computer-use@${version}/docs/images/${name}.png)`;
  });
  if (count !== images.length) {
    throw new Error(`Expected ${images.length} Mermaid blocks in ${readme}, found ${count}`);
  }
  copyFileSync(readme, backup);
  writeFileSync(readme, output);
}

const action = process.argv[2];
if (action === "swap") swap();
else if (action === "restore") restore();
else throw new Error("Usage: node scripts/npm-readme.mjs <swap|restore>");
