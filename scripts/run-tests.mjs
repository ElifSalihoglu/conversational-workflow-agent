// Runs every *.test.ts file under src/ with the Node test runner and tsx.
//
// A shell glob such as `src/**/*.test.ts` behaves differently across shells
// and Node versions (no globstar in sh, no glob support in `node --test` on
// Node 20), so files could be skipped silently. This script discovers the
// files itself, so discovery is identical on every OS and Node version, and
// it fails when no test file is found.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(import.meta.url), "..", "..");

function findTests(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return findTests(path);
    return entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

const files = findTests(join(root, "src")).map((file) => relative(root, file)).sort();
if (files.length === 0) {
  console.error("No test files found under src/.");
  process.exit(1);
}
console.log(`Running ${files.length} test files`);

const result = spawnSync(process.execPath, ["--import", "tsx", "--test", ...files], {
  cwd: root,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
