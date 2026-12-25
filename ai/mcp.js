#!/usr/bin/env node
/* eslint-env node */
/**
 * Read-only MCP server (stdio, newline-delimited JSON-RPC) over term10.db.
 *
 * Typed tools return JSON strings; `query_sql` allows SELECT/WITH only with a
 * row cap. Facts (counts, positions, subjects) come from SQL; prose comes from
 * `search_text` (SQLite FTS5) and the records it points at.
 *
 * Usage in an MCP client:
 *   command: node
 *   args: ["/var/www/mepwatch/parlparse/ai/mcp.js"]
 * Optional MEPWATCH_DB overrides the database path.
 */

const path = require("path");
const readline = require("readline");
const { DatabaseSync } = require("node:sqlite");
const { searchText } = require("../lib/search");

const DB_PATH =
  process.env.MEPWATCH_DB || path.join(__dirname, "..", "data", "term10.db");
const ROW_CAP = 500;
const SERVER_INFO = { name: "mepwatch", version: "1.0.0" };

const TOOLS = [
  {
    name: "search_text",
    description:
      "Full-text keyword search (SQLite FTS5) over report summaries/headlines, amendment texts and vote texts. Returns snippets with the kind, rollcall id or report reference and date.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keywords, e.g. abortion budget",
        },
        kind: {
          type: "string",
          description:
            "Optional text kind: report, amendment, summary, paragraph, recital, citation, quoted, words, without-words, other",
        },
        ref: { type: "string", description: "Optional report reference" },
        date_from: { type: "string", description: "YYYY-MM-DD" },
        date_to: { type: "string", description: "YYYY-MM-DD" },
        limit: { type: "integer", default: 10 },
      },
      required: ["query"],
    },
  },
  {
    name: "get_vote",
    description:
      "One rollcall vote with its own text, report metadata, effective subjects (AI or inherited from the report) and subject-diff counts.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "integer", description: "rollcalls.id" } },
      required: ["id"],
    },
  },
  {
    name: "get_amendment",
    description:
      "An amendment/split/part vote (same payload as get_vote) with its own text and effective subjects. Checks the vote carries a text row.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "integer", description: "rollcalls.id" } },
      required: ["id"],
    },
  },
  {
    name: "get_report",
    description:
      "A report by reference (e.g. A10-0103/2026): title, headline, lead, summary, oeil subjects and its rollcalls.",
    inputSchema: {
      type: "object",
      properties: { ref: { type: "string", description: "reports.reference" } },
      required: ["ref"],
    },
  },
  {
    name: "get_report_subjects",
    description:
      "The oeil subjects of a report (the subjects its votes inherit unless classified different).",
    inputSchema: {
      type: "object",
      properties: { ref: { type: "string" } },
      required: ["ref"],
    },
  },
  {
    name: "get_vote_subjects",
    description:
      "Effective subjects of one vote with provenance: source='ai' rows have a probability, source='report' rows are inherited. Also returns the diff vs the report's subjects.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "integer", description: "rollcalls.id" } },
      required: ["id"],
    },
  },
  {
    name: "get_mep_votes",
    description:
      "Recent recorded positions of one MEP (by EP id) with the vote date, reference and name.",
    inputSchema: {
      type: "object",
      properties: {
        ep_id: { type: "integer", description: "meps.ep_id" },
        limit: { type: "integer", default: 20 },
      },
      required: ["ep_id"],
    },
  },
  {
    name: "compare_positions",
    description:
      "Compare positions on one vote: aggregate by country/eugroup/party/mep, or pass mep_ids to get those MEPs' individual positions.",
    inputSchema: {
      type: "object",
      properties: {
        vote_id: { type: "integer", description: "rollcalls.id" },
        by: {
          type: "string",
          enum: ["country", "eugroup", "party", "mep"],
          default: "country",
        },
        mep_ids: {
          type: "array",
          items: { type: "integer" },
          description: "Optional EP ids for an individual comparison",
        },
      },
      required: ["vote_id"],
    },
  },
  {
    name: "query_sql",
    description:
      "Run one read-only SELECT/WITH query against term10.db (max 500 rows). Useful for counts and joins not covered by the typed tools. Tables/views include rollcalls, reports, rollcall_texts, subjects, procedure_subjects, report_subjects, vote_subjects, vote_subject_diff, positions, meps, parties, groupmajority, search_index.",
    inputSchema: {
      type: "object",
      properties: { sql: { type: "string" } },
      required: ["sql"],
    },
  },
];

function plain(row) {
  return row ? { ...row } : row;
}
function all(db, sql, ...args) {
  return db
    .prepare(sql)
    .all(...args)
    .map(plain);
}

function getVote(db, id) {
  const vote = db
    .prepare(
      `SELECT r.*,
              t.section, t.part, t.kind AS text_kind, t.text,
              t.source AS text_source, t.context, t.source_url,
              rep.title AS report_title, rep.headline AS report_headline,
              rep.lead AS report_lead, rep.summary AS report_summary,
              rep.url AS report_url
         FROM rollcalls r
         LEFT JOIN rollcall_texts t ON t.rollcall = r.id
         LEFT JOIN reports rep ON rep.reference = r.ref
        WHERE r.id = ?`
    )
    .get(Number(id));
  if (!vote) throw new Error(`unknown vote ${id}`);
  return {
    ...plain(vote),
    subjects: all(
      db,
      `SELECT subject, code, label, source, probability,
              subjects_status, subjects_model
         FROM vote_subjects WHERE rollcall = ? ORDER BY source, code`,
      Number(id)
    ),
    subject_diff: plain(
      db
        .prepare("SELECT * FROM vote_subject_diff WHERE rollcall = ?")
        .get(Number(id))
    ),
  };
}

const handlers = {
  search_text(db, args) {
    return searchText(db, args);
  },
  get_vote(db, args) {
    return getVote(db, args.id);
  },
  get_amendment(db, args) {
    const vote = getVote(db, args.id);
    const kinds = [
      "amendment",
      "quoted",
      "words",
      "without-words",
      "paragraph",
      "recital",
      "citation",
      "other",
    ];
    const isTextVote =
      kinds.includes(vote.text_kind) ||
      ["amendment", "split"].includes(vote.vote_type);
    if (!isTextVote) {
      throw new Error(`vote ${args.id} carries no amendment/split text`);
    }
    return vote;
  },
  get_report(db, args) {
    const ref = String(args.ref || "");
    const report = db
      .prepare(
        "SELECT id, reference, title, date, url, procedure, headline, lead, summary FROM reports WHERE reference = ?"
      )
      .get(ref);
    if (!report) throw new Error(`unknown report ${ref}`);
    return {
      ...plain(report),
      subjects: all(
        db,
        "SELECT subject, code, label FROM report_subjects WHERE ref = ? ORDER BY code",
        ref
      ),
      rollcalls: all(
        db,
        `SELECT id, date, name, ref, vote_type, subjects_status
           FROM rollcalls WHERE ref = ? ORDER BY date, id`,
        ref
      ),
    };
  },
  get_report_subjects(db, args) {
    return all(
      db,
      "SELECT subject, code, label FROM report_subjects WHERE ref = ? ORDER BY code",
      String(args.ref || "")
    );
  },
  get_vote_subjects(db, args) {
    const id = Number(args.id);
    const vote = db
      .prepare(
        "SELECT id, ref, subjects_checked_at, subjects_status, subjects_model, subjects_confidence FROM rollcalls WHERE id = ?"
      )
      .get(id);
    if (!vote) throw new Error(`unknown vote ${id}`);
    return {
      ...plain(vote),
      subjects: all(
        db,
        `SELECT subject, code, label, source, probability, subjects_status, subjects_model
           FROM vote_subjects WHERE rollcall = ? ORDER BY source, code`,
        id
      ),
      diff: plain(
        db.prepare("SELECT * FROM vote_subject_diff WHERE rollcall = ?").get(id)
      ),
    };
  },
  get_mep_votes(db, args) {
    const epId = Number(args.ep_id);
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
    const mep = db
      .prepare(
        "SELECT ep_id, name, first_name, last_name, country, party, eugroup FROM meps WHERE ep_id = ?"
      )
      .get(epId);
    if (!mep) throw new Error(`unknown MEP ${epId}`);
    return {
      mep: plain(mep),
      votes: all(
        db,
        `SELECT r.id AS rollcall, r.date, r.ref, r.name, r.vote_type,
                p.position, p.eugroup
           FROM positions p
           JOIN rollcalls r ON r.id = p.rollcall
           JOIN meps m ON m.vote_id = p.mep_vote
          WHERE m.ep_id = ?
          ORDER BY r.date DESC, r.id DESC
          LIMIT ?`,
        epId,
        limit
      ),
    };
  },
  compare_positions(db, args) {
    const id = Number(args.vote_id);
    const vote = db
      .prepare(
        "SELECT id, date, ref, name, for, against, abstention FROM rollcalls WHERE id = ?"
      )
      .get(id);
    if (!vote) throw new Error(`unknown vote ${id}`);
    if (Array.isArray(args.mep_ids) && args.mep_ids.length) {
      const ids = args.mep_ids.map(Number);
      const rows = db
        .prepare(
          `SELECT m.ep_id, m.name, m.country, m.party, m.eugroup, p.position, p.eugroup AS vote_eugroup
           FROM positions p
           JOIN meps m ON m.vote_id = p.mep_vote
          WHERE p.rollcall = ? AND m.ep_id IN (${ids.map(() => "?").join(", ")})
          ORDER BY m.name`
        )
        .all(id, ...ids);
      return { vote: plain(vote), positions: rows.map(plain) };
    }
    const dims = {
      country: "m.country",
      eugroup: "coalesce(p.eugroup, m.eugroup)",
      party: "m.party",
      mep: "m.ep_id",
    };
    const dim = dims[args.by || "country"];
    if (!dim) throw new Error("by must be country, eugroup, party or mep");
    return {
      vote: plain(vote),
      by: args.by || "country",
      groups: all(
        db,
        `SELECT ${dim} AS key,
                sum(p.position = 'for') AS "for",
                sum(p.position = 'against') AS against,
                sum(p.position = 'abstention') AS abstention,
                count(*) AS total
           FROM positions p
           JOIN meps m ON m.vote_id = p.mep_vote
          WHERE p.rollcall = ?
          GROUP BY 1 ORDER BY 1`,
        id
      ),
    };
  },
  query_sql(db, args) {
    let sql = String(args.sql || "").trim();
    sql = sql.replace(/;+\s*$/, "");
    if (!sql) throw new Error("sql is required");
    if (!/^(select|with)\b/i.test(sql)) {
      throw new Error("only SELECT/WITH queries are allowed");
    }
    if (sql.includes(";")) throw new Error("one statement at a time");
    if (
      /\b(insert|update|delete|drop|alter|create|replace|attach|detach|vacuum|pragma|reindex|analyze)\b/i.test(
        sql
      )
    ) {
      throw new Error("write keywords are not allowed");
    }
    const stmt = db.prepare(sql);
    const rows = [];
    let truncated = false;
    for (const row of stmt.iterate()) {
      if (rows.length >= ROW_CAP) {
        truncated = true;
        break;
      }
      rows.push(plain(row));
    }
    return { rows, count: rows.length, truncated, row_cap: ROW_CAP };
  },
};

function schemaText(db) {
  const rows = all(
    db,
    `SELECT type, name, sql FROM sqlite_master
      WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
      ORDER BY type DESC, name`
  );
  const notes = [
    "-- MEP Watch term10.db schema",
    "-- vote_subjects: effective subjects per rollcall (source 'ai' or inherited 'report')",
    "-- vote_subject_diff: subjects_status/relation, report_count, own_count, shared_count, new_count",
    "-- subjects_status: same | different | no_report_subjects | no_text | no_report | failed",
    "-- search_text uses the search_index FTS5 table",
    "",
  ];
  return notes.join("\n") + rows.map((r) => r.sql + ";").join("\n\n");
}

function createServer(db) {
  let schemaCache = null;
  return function handle(message) {
    const { id, method, params } = message;
    const ok = (result) => ({ jsonrpc: "2.0", id, result });
    const fail = (code, message) => ({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });
    if (method === "initialize") {
      const version = (params && params.protocolVersion) || "2024-11-05";
      return ok({
        protocolVersion: version,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: SERVER_INFO,
      });
    }
    if (method === "notifications/initialized") return null;
    if (method === "ping") return ok({});
    if (method === "tools/list") return ok({ tools: TOOLS });
    if (method === "resources/list") {
      return ok({
        resources: [
          {
            uri: "mepwatch://schema",
            name: "SQLite schema and views",
            mimeType: "text/plain",
          },
        ],
      });
    }
    if (method === "resources/read") {
      if (!params || params.uri !== "mepwatch://schema") {
        return fail(-32602, "unknown resource");
      }
      if (!schemaCache) schemaCache = schemaText(db);
      return ok({
        contents: [
          {
            uri: "mepwatch://schema",
            mimeType: "text/plain",
            text: schemaCache,
          },
        ],
      });
    }
    if (method === "tools/call") {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      const handler = handlers[name];
      if (!handler) return fail(-32602, `unknown tool ${name}`);
      try {
        const result = handler(db, args);
        return ok({
          content: [{ type: "text", text: JSON.stringify(result, null, 1) }],
        });
      } catch (error) {
        return ok({
          isError: true,
          content: [{ type: "text", text: error.message }],
        });
      }
    }
    if (id === undefined) return null;
    return fail(-32601, `unknown method ${method}`);
  };
}

function main() {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const handle = createServer(db);
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "parse error" },
        }) + "\n"
      );
      return;
    }
    const response = handle(message);
    if (response) process.stdout.write(JSON.stringify(response) + "\n");
  });
  rl.on("close", () => {
    db.close();
  });
}

if (require.main === module) main();

module.exports = { createServer, TOOLS, handlers, DB_PATH };
