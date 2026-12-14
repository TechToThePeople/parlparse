#!/usr/bin/env node
/* eslint-env node */
/**
 * Test runner for `npm test`.
 *
 * The rcv/vot/att fingerprint tests call the EP API and can sit on it for
 * hours when the WAF is slow, which made `npm test` hang. They are opt-in:
 *
 *   node openapi/test/run.js              local tests only (what npm test runs)
 *   node openapi/test/run.js --remote      also the live API fingerprint tests
 *
 * `--remote` is a flag rather than an env var so `npm test -- --remote` works;
 * it sets LIVE=1 for the child, which the three live suites read.
 */
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const args = process.argv.slice(2);
const remote = args.includes("--remote");
const files = args.filter((a) => !a.startsWith("-"));
if (!files.length) {
  const dir = __dirname;
  for (const f of fs.readdirSync(dir).sort())
    if (f.endsWith(".test.js")) files.push(path.join(dir, f));
}

// 60 s per file: a live call that hangs fails instead of blocking the run
const nodeArgs = ["--test", "--test-timeout=60000", ...files];
const run = spawnSync(process.execPath, nodeArgs, {
  stdio: "inherit",
  env: { ...process.env, LIVE: remote ? "1" : "" },
});
process.exit(run.status ?? 1);
