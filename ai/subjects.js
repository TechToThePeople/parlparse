#!/usr/bin/env node
/* eslint-env node */
/**
 * ai/subjects.js — give the votes their own `oeil` subjects with Jev.
 *
 * The report keeps its procedure subjects. Each RCV vote (main votes inherit
 * without a model call) is sent to TypeSafe Jev as a state: the
 * vote's own text/name/section/context plus the report title, headline, lead
 * and summary. Jev answers one Noul question per leaf `oeil` code; probabilities
 * at or above the threshold become the vote's subjects. If the primary
 * (highest-probability) assigned leaf is in the same top-level `oeil` chapter as
 * one of the report's subjects the vote is `same` and stores no rows (it
 * inherits the report live); otherwise it is `different` and stores its full
 * assigned leaf set.
 *
 * Usage:
 *   node ai/subjects.js --dry --limit 2     # show the state/questions only
 *   node ai/subjects.js --limit 50          # first 50 unchecked votes
 *   node ai/subjects.js --ref A10-0103/2026 # one report
 *   node ai/subjects.js --date 2026-05-20   # one sitting
 *   node ai/subjects.js --force             # redo already checked votes
 *   node ai/subjects.js                     # every unchecked vote
 *
 * Needs TYPESAFE_API_KEY in the environment or in .env.
 */

const fs = require("fs");
const path = require("path");
const minimist = require("minimist");
const db = require("../lib/db");
const { clause } = require("../lib/dates");
const {
  STATUS,
  DEFAULT_MODEL,
  DEFAULT_THRESHOLD,
  provenance,
  assignSubjects,
  classifyAssigned,
  buildState,
  buildQuestions,
} = require("../lib/subjects");

const ROOT = path.resolve(__dirname, "..");
const TYPESAFE_URL = "https://api.typesafe.ai/v1/systemone";

const argv = minimist(process.argv.slice(2), {
  boolean: ["dry", "force", "help"],
  string: ["model", "id", "ref", "date", "threshold", "concurrency"],
  alias: { h: "help", n: "limit", c: "concurrency" },
  default: { concurrency: "4" },
});

function loadEnv() {
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const value = m[2].replace(/^["']|["']$/g, "");
    if (!process.env[m[1]]) process.env[m[1]] = value;
  }
}
loadEnv();

if (require.main === module && argv.help) {
  console.log(`
Usage: node ai/subjects.js [options]

  --dry          print the state and question count, no API call, no write
  --limit, -n N  stop after N votes
  --id <id>      one rollcall id
  --ref <ref>    only votes of that report reference
  --date <day>   only votes of that sitting (YYYY-MM-DD)
  --force        redo votes that were already checked
  --model <id>   Jev model id (default ${DEFAULT_MODEL})
  --threshold T  Noul probability threshold (default ${DEFAULT_THRESHOLD})
  --concurrency, -c N  parallel API calls (default 4)
  --help, -h

Needs TYPESAFE_API_KEY.
`);
  process.exit(0);
}

async function leaves() {
  const rows = await db.raw(`
    SELECT s.id, s.code, s.label
      FROM subjects s
     WHERE s.scheme = 'oeil'
       AND NOT EXISTS (
         SELECT 1 FROM subjects c
          WHERE c.scheme = 'oeil' AND c.code LIKE s.code || '.%'
       )
     ORDER BY s.code`);
  return rows.map((r) => ({ ...r }));
}

async function reportSubjects() {
  const rows = await db.raw(`
    SELECT r.reference, s.code
      FROM reports r
      JOIN procedure_subjects ps ON ps.procedure = r.procedure
      JOIN subjects s ON s.id = ps.subject
     WHERE s.scheme = 'oeil'`);
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.reference)) map.set(row.reference, []);
    map.get(row.reference).push(row.code);
  }
  return map;
}

async function candidates() {
  // only roll-call votes publish per-MEP positions; the other methods cannot be
  // checked against a per-MEP record and are out of scope for this pass
  const where = ["r.method = 'RCV'"];
  const bindings = [];
  if (argv.id) {
    where.push("r.id = ?");
    bindings.push(Number(argv.id));
  }
  if (argv.ref) {
    where.push("r.ref = ?");
    bindings.push(String(argv.ref));
  }
  const dates = clause("r.date", argv.date);
  if (dates.sql) {
    where.push(dates.sql.replace(/^ and /, ""));
    bindings.push(...dates.bindings);
  }
  if (!argv.force && !argv.id && !argv.ref) {
    where.push("r.subjects_checked_at IS NULL");
  }
  const rows = await db.raw(
    `
    SELECT r.id, r.date, r.name, r.ref, r.vote_type,
           r.subjects_checked_at,
           t.section, t.part, t.kind AS text_kind, t.text, t.context,
           rep.id AS report_id, rep.reference AS report_reference,
           rep.title, rep.headline, rep.lead, rep.summary
      FROM rollcalls r
      LEFT JOIN rollcall_texts t ON t.rollcall = r.id
      LEFT JOIN reports rep ON rep.reference = r.ref
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
     ORDER BY r.id`,
    bindings
  );
  let list = rows.map((r) => ({ ...r }));
  const limit = Number(argv.limit || 0);
  if (limit > 0) list = list.slice(0, limit);
  return list;
}

async function jev(state, questions, model) {
  const key = process.env.TYPESAFE_API_KEY;
  if (!key) throw new Error("TYPESAFE_API_KEY is not set");
  const body = JSON.stringify({ model, state, questions });
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(TYPESAFE_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body,
    });
    if (res.ok) return res.json();
    if (res.status === 429 || res.status >= 500) {
      const wait = Number(res.headers.get("retry-after") || 0);
      const ms = wait ? wait * 1000 : 500 * 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, ms));
      continue;
    }
    const text = await res.text().catch(() => "");
    throw new Error(`TypeSafe ${res.status}: ${text.slice(0, 200)}`);
  }
  throw new Error("TypeSafe failed after retries");
}

async function processOne(row, ctx) {
  const now = new Date().toISOString();
  const write = async (...args) => {
    if (!argv.dry) await save(...args);
  };
  const reportCodes = ctx.reportSubjects.get(row.ref) || [];
  const hasReport = Boolean(row.report_id);
  const text = (row.text || "").trim();
  const base = {
    subjects_checked_at: now,
    subjects_confidence: null,
  };

  // no model call for votes that cannot be classified
  if (!hasReport) {
    if (argv.dry)
      console.log(`--- vote ${row.id} (${row.ref || "-"}) status no_report`);
    await write(
      row.id,
      [],
      { ...base, subjects_status: STATUS.NO_REPORT },
      true
    );
    return STATUS.NO_REPORT;
  }
  if (row.vote_type === "main") {
    const status = reportCodes.length ? STATUS.SAME : STATUS.NO_REPORT_SUBJECTS;
    if (argv.dry)
      console.log(
        `--- vote ${row.id} (${row.ref || "-"}) status ${status} (inherited)`
      );
    await write(
      row.id,
      [],
      {
        ...base,
        subjects_status: status,
        subjects_model: "inherited",
      },
      true
    );
    return status;
  }
  if (!text) {
    if (argv.dry)
      console.log(`--- vote ${row.id} (${row.ref || "-"}) status no_text`);
    await write(row.id, [], { ...base, subjects_status: STATUS.NO_TEXT }, true);
    return STATUS.NO_TEXT;
  }

  const state = buildState({
    rollcall: row,
    text: row,
    report: {
      reference: row.report_reference,
      title: row.title,
      headline: row.headline,
      lead: row.lead,
      summary: row.summary,
    },
  });

  if (argv.dry) {
    const questions = buildQuestions(ctx.leaves);
    console.log(
      `--- vote ${row.id} (${row.ref || "-"}) ${
        Object.keys(questions).length
      } questions`
    );
    console.log(state);
    return "dry";
  }

  let response;
  try {
    response = await jev(state, ctx.questions, ctx.model);
  } catch (error) {
    await write(row.id, null, {
      ...base,
      subjects_status: STATUS.FAILED,
      subjects_model: ctx.provenance,
    });
    ctx.failed++;
    console.error(`vote ${row.id}: ${error.message}`);
    return STATUS.FAILED;
  }

  const assigned = assignSubjects(response.answers, ctx.leaves, {
    threshold: ctx.threshold,
  });
  const modelString = provenance({
    model: response.model || ctx.model,
    threshold: ctx.threshold,
  });

  if (!assigned.length) {
    await write(row.id, null, {
      ...base,
      subjects_status: STATUS.FAILED,
      subjects_model: modelString,
    });
    ctx.failed++;
    return STATUS.FAILED;
  }

  const confidence = Math.min(...assigned.map((a) => a.probability));
  if (!reportCodes.length) {
    await write(
      row.id,
      assigned,
      {
        ...base,
        subjects_confidence: confidence,
        subjects_status: STATUS.NO_REPORT_SUBJECTS,
        subjects_model: modelString,
      },
      true
    );
    return STATUS.NO_REPORT_SUBJECTS;
  }

  const compared = classifyAssigned(assigned, reportCodes);
  if (!compared.different) {
    await write(
      row.id,
      [],
      {
        ...base,
        subjects_confidence: confidence,
        subjects_status: STATUS.SAME,
        subjects_model: modelString,
      },
      true
    );
    return STATUS.SAME;
  }
  await write(
    row.id,
    assigned,
    {
      ...base,
      subjects_confidence: confidence,
      subjects_status: STATUS.DIFFERENT,
      subjects_model: modelString,
    },
    true
  );
  return STATUS.DIFFERENT;
}

/**
 * Write a result for one vote. `rows` null keeps existing rollcall_subjects
 * rows (a failed re-run must not wipe a previous answer); `replace` clears them
 * for a successful classification.
 */
async function save(rollcall, rows, fields, replace = false) {
  await db.transaction(async (trx) => {
    if (replace) {
      await trx("rollcall_subjects").where({ rollcall }).del();
      if (rows && rows.length) {
        await trx("rollcall_subjects").insert(
          rows.map((a) => ({
            rollcall,
            subject: a.subject_id,
            probability: a.probability,
          }))
        );
      }
    }
    await trx("rollcalls").where({ id: rollcall }).update(fields);
  });
}

async function run(options = {}) {
  Object.assign(argv, options);
  const key = process.env.TYPESAFE_API_KEY;
  if (!argv.dry && !key) {
    throw new Error(
      "TYPESAFE_API_KEY is not set (add it to parlparse/.env or the environment)"
    );
  }
  const model = argv.model || DEFAULT_MODEL;
  const threshold = Number(argv.threshold || DEFAULT_THRESHOLD);
  const ctx = {
    leaves: await leaves(),
    reportSubjects: await reportSubjects(),
    threshold,
    model,
    provenance: provenance({ model, threshold }),
    failed: 0,
  };
  ctx.questions = buildQuestions(ctx.leaves);
  const list = await candidates();
  console.log(
    `subjects: ${list.length} vote(s), ${ctx.leaves.length} leaf oeil codes, model ${model}, threshold ${threshold}`
  );
  const stats = {};
  if (argv.dry) {
    for (const row of list.slice(0, 2)) await processOne(row, ctx);
    return { dry: true, total: list.length };
  }
  let next = 0;
  const workers = Math.max(1, Number(argv.concurrency || 4));
  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= list.length) return;
      const status = await processOne(list[index], ctx);
      stats[status] = (stats[status] || 0) + 1;
      if ((index + 1) % 25 === 0 || index + 1 === list.length) {
        console.log(
          `  ${index + 1}/${list.length} ` +
            Object.entries(stats)
              .map(([k, v]) => `${k}=${v}`)
              .join(" ")
        );
      }
    }
  }
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return { total: list.length, ...stats };
}

module.exports = { run, main: run, argv };

if (require.main === module) {
  run()
    .then((result) => {
      console.log(JSON.stringify(result));
      process.exit(0);
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
