"use strict";

/**
 * Per-vote `oeil` subject assignment (ai/subjects.js).
 *
 * The report keeps its procedure subjects; a vote only gets its own subjects
 * when Jev finds one the report does not have. The pure helpers here are shared
 * by the batch script, the tests and the MCP server.
 */

const STATUS = {
  SAME: "same",
  DIFFERENT: "different",
  NO_REPORT_SUBJECTS: "no_report_subjects",
  NO_TEXT: "no_text",
  NO_REPORT: "no_report",
  FAILED: "failed",
};

const DEFAULT_MODEL = "jev-1.16.0";
const DEFAULT_THRESHOLD = 0.5;
const DEFAULT_CAP = 5;
const PROMPT_VERSION = "subjects-1";
const INPUT_VARIANT = "text+title+headline+lead+summary";

/**
 * Provenance stored in `rollcalls.subjects_model`. The threshold is part of the
 * string so a re-run with another cut is distinguishable from the old rows.
 */
function provenance({
  model = DEFAULT_MODEL,
  threshold = DEFAULT_THRESHOLD,
  input = INPUT_VARIANT,
  prompt = PROMPT_VERSION,
} = {}) {
  return `${model}|input=${input}|noul-thr=${threshold}|prompt=${prompt}`;
}

/** A code is covered by the report's subjects when either is an ancestor of the other. */
function isCovered(code, reportCodes) {
  const c = String(code);
  return (reportCodes || []).some((raw) => {
    const r = String(raw);
    return r === c || c.startsWith(r + ".") || r.startsWith(c + ".");
  });
}

/** Keep only the most specific code of each ancestor/descendant pair. */
function collapseMostSpecific(codes) {
  const unique = [...new Set(codes.map(String))];
  return unique.filter(
    (code) =>
      !unique.some((other) => other !== code && other.startsWith(code + "."))
  );
}

/**
 * Turn Jev's Noul answers into the assigned leaf subjects.
 *
 * `leaves` are `{ id, code, label }` from `subjects` (scheme `oeil`), `answers`
 * is the `answers` map of the API response (`{ "s<id>": { noul: 0.83 } }`).
 * Assignments at or above the threshold are kept, collapsed to the most
 * specific code, sorted by probability and capped.
 */
function assignSubjects(answers, leaves, options = {}) {
  const threshold =
    options.threshold === undefined ? DEFAULT_THRESHOLD : options.threshold;
  const cap = options.cap === undefined ? DEFAULT_CAP : options.cap;
  const assigned = [];
  for (const leaf of leaves) {
    const answer = answers && answers[`s${leaf.id}`];
    const probability = answer && Number(answer.noul);
    if (!Number.isFinite(probability) || probability < threshold) continue;
    assigned.push({
      subject_id: leaf.id,
      code: leaf.code,
      label: leaf.label,
      probability,
    });
  }
  // collapse: if two assigned leaves were ever nested, keep the deepest
  const specific = collapseMostSpecific(assigned.map((a) => a.code));
  return assigned
    .filter((a) => specific.includes(a.code))
    .sort(
      (a, b) => b.probability - a.probability || a.code.localeCompare(b.code)
    )
    .slice(0, cap);
}

/** Top-level oeil chapter: `6.10.04` → `6`. */
function chapter(code) {
  return String(code).split(".")[0];
}

/**
 * Compare the vote's primary (highest-probability) assigned leaf with the
 * report's subjects at the top-level oeil chapter. Leaf-level siblings under the
 * same chapter (6.10.08 vs 6.10.09) are the same topic; a different chapter
 * (budget 8.70 vs abortion 4.10) is the mismatch we want to surface.
 */
function classifyAssigned(assigned, reportCodes) {
  const report = (reportCodes || []).map(String);
  const fresh = assigned.filter((a) => !isCovered(a.code, report));
  const primary = assigned.length
    ? assigned.reduce((best, a) =>
        a.probability > best.probability ? a : best
      )
    : null;
  const reportChapters = new Set(report.map(chapter));
  const different =
    Boolean(primary) && !reportChapters.has(chapter(primary.code));
  return {
    different,
    primary,
    sharedCount: assigned.length - fresh.length,
    newSubjects: fresh,
  };
}

/**
 * The state sent to Jev: the vote's own wording first, then the report metadata
 * (never the report's subjects). Missing fields are skipped.
 */
function buildState({ rollcall = {}, text = {}, report = {} } = {}) {
  const lines = [];
  const add = (label, value) => {
    const v = value === null || value === undefined ? "" : String(value).trim();
    if (v) lines.push(`${label}: ${v}`);
  };
  lines.push(`Vote id: ${rollcall.id ?? ""}`);
  add("Vote type", rollcall.vote_type);
  add("Vote name", rollcall.name);
  add("Section", text.section);
  if (text.part !== null && text.part !== undefined) {
    add("Part", text.part);
  }
  add("Vote text", text.text);
  add("Context", text.context);
  add("Report reference", report.reference || rollcall.ref);
  add("Report title", report.title);
  add("Report headline", report.headline);
  add("Report lead", report.lead);
  add("Report summary", report.summary);
  return lines.join("\n");
}

/**
 * One Noul question per leaf `oeil` code. The instructions insist on the vote's
 * own subject so the report text in the state does not pull the answer towards
 * the report's topics.
 */
function buildQuestions(leaves) {
  const questions = {};
  for (const leaf of leaves) {
    questions[`s${leaf.id}`] = {
      type: "noul",
      instructions:
        `The state is a European Parliament vote: the vote's own wording, ` +
        `plus the title and summary of the report it belongs to. Does this ` +
        `vote itself concern the topic "${leaf.label}" (EP subject ${leaf.code})? ` +
        `Judge the subject of the vote, not the subject of the report.`,
    };
  }
  return questions;
}

module.exports = {
  STATUS,
  DEFAULT_MODEL,
  DEFAULT_THRESHOLD,
  DEFAULT_CAP,
  PROMPT_VERSION,
  INPUT_VARIANT,
  provenance,
  chapter,
  isCovered,
  collapseMostSpecific,
  assignSubjects,
  classifyAssigned,
  buildState,
  buildQuestions,
};
