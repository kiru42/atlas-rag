/**
 * Guards docs/SNIPPETS.md against drift: every `file:start-end` range must
 * exist, and its first and last lines must not be blank. Run in CI
 * (`npm run docs:check`). It cannot tell whether a range still shows the
 * right construct, only that it did not fall off the file or onto blank lines.
 */
import { readFileSync } from "node:fs";

const doc = readFileSync("docs/SNIPPETS.md", "utf8");
const ranges = [...doc.matchAll(/\[`([^`:]+):(\d+)-(\d+)`\]/g)];
const errors = [];
for (const [, file, s, e] of ranges) {
  const start = Number(s);
  const end = Number(e);
  let lines;
  try {
    lines = readFileSync(file, "utf8").split("\n");
  } catch {
    errors.push(`${file}: missing`);
    continue;
  }
  if (start < 1 || end < start || end > lines.length)
    errors.push(`${file}:${start}-${end}: out of range (${lines.length} lines)`);
  else if (!lines[start - 1].trim() || !lines[end - 1].trim())
    errors.push(`${file}:${start}-${end}: starts or ends on a blank line`);
}
if (ranges.length === 0) errors.push("no ranges found");
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`docs/SNIPPETS.md: ${ranges.length} ranges OK`);
