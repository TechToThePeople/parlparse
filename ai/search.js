#!/usr/bin/env node
/* eslint-env node */
/**
 * Rebuild the SQLite FTS5 search index used by the MCP server (`ai/mcp.js`).
 *
 * Usage:
 *   node ai/search.js
 */

const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { rebuildSearchIndex } = require("../lib/search");

const DB_PATH =
  process.env.MEPWATCH_DB || path.join(__dirname, "..", "data", "term10.db");

function main() {
  const db = new DatabaseSync(DB_PATH);
  try {
    rebuildSearchIndex(db);
    const count = db.prepare("SELECT count(*) AS n FROM search_index").get().n;
    console.log(`search index rebuilt: ${count} rows`);
  } finally {
    db.close();
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}

module.exports = { main };
