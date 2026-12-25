"use strict";

/**
 * Full-text search index over the vote texts and report summaries.
 *
 * The index is a SQLite FTS5 virtual table inside term10.db, rebuilt by
 * `node ai/search.js` (and populated by the subject-layer migration). The MCP
 * server opens the database read-only and only queries it.
 */

const SEARCH_INDEX_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(
  kind UNINDEXED,
  item_id UNINDEXED,
  ref UNINDEXED,
  day UNINDEXED,
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
)`;

const INDEX_FROM_REPORTS = `INSERT INTO search_index (kind, item_id, ref, day, title, body)
  SELECT 'report',
         r.reference,
         r.reference,
         substr(r.date, 1, 10),
         coalesce(nullif(r.headline, ''), nullif(r.title, ''), r.reference),
         trim(
           coalesce(r.title, '') || ' ' ||
           coalesce(r.lead, '') || ' ' ||
           coalesce(r.summary, '')
         )
  FROM reports r
  WHERE r.reference IS NOT NULL`;

const INDEX_FROM_TEXTS = `INSERT INTO search_index (kind, item_id, ref, day, title, body)
  SELECT t.kind,
         r.id,
         r.ref,
         substr(r.date, 1, 10),
         r.name,
         trim(coalesce(t.text, '') || ' ' || coalesce(t.context, ''))
  FROM rollcall_texts t
  JOIN rollcalls r ON r.id = t.rollcall
  WHERE t.text IS NOT NULL AND trim(t.text) <> ''`;

const REBUILD_STATEMENTS = [
  "DELETE FROM search_index",
  INDEX_FROM_REPORTS,
  INDEX_FROM_TEXTS,
];

/** Rebuild the index on a write connection (node:sqlite DatabaseSync). */
function rebuildSearchIndex(db) {
  db.exec(SEARCH_INDEX_DDL);
  db.exec("BEGIN");
  try {
    for (const sql of REBUILD_STATEMENTS) db.exec(sql);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Rebuild the index through a knex connection (used by tests/migrations). */
async function rebuildSearchIndexKnex(knex) {
  await knex.raw(SEARCH_INDEX_DDL);
  for (const sql of REBUILD_STATEMENTS) await knex.raw(sql);
}

/** Split a user query into quoted FTS tokens joined with OR. */
function ftsQuery(query) {
  const tokens = String(query || "")
    .split(/[^\p{L}\p{N}]+/u)
    .map((t) => t.trim())
    .filter(Boolean);
  if (!tokens.length) return null;
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(" OR ");
}

/**
 * Search the index. Returns snippets with kind, item id, report reference and
 * date. `params`: { query, kind?, ref?, date_from?, date_to?, limit? }.
 */
function searchText(db, params = {}) {
  const match = ftsQuery(params.query);
  if (!match) return [];
  const limit = Math.min(Math.max(Number(params.limit) || 10, 1), 50);
  const where = ["search_index MATCH ?"];
  const args = [match];
  if (params.kind) {
    where.push("kind = ?");
    args.push(String(params.kind));
  }
  if (params.ref) {
    where.push("ref = ?");
    args.push(String(params.ref));
  }
  if (params.date_from) {
    where.push("day >= ?");
    args.push(String(params.date_from));
  }
  if (params.date_to) {
    where.push("day <= ?");
    args.push(String(params.date_to));
  }
  args.push(limit);
  const sql = `SELECT kind, item_id, ref, day, title,
    snippet(search_index, 5, '[', ']', '…', 16) AS snippet,
    bm25(search_index) AS score
    FROM search_index
    WHERE ${where.join(" AND ")}
    ORDER BY score
    LIMIT ?`;
  return db
    .prepare(sql)
    .all(...args)
    .map((row) => ({ ...row }));
}

module.exports = {
  SEARCH_INDEX_DDL,
  REBUILD_STATEMENTS,
  rebuildSearchIndex,
  rebuildSearchIndexKnex,
  ftsQuery,
  searchText,
};
