#!/usr/bin/env node
/* eslint-env node */
const { describe, it } = require("node:test");
const assert = require("node:assert");
const { DatabaseSync } = require("node:sqlite");
const subjects = require("../../lib/subjects");
const search = require("../../lib/search");
const { createServer, TOOLS } = require("../../ai/mcp");

const leaves = [
  { id: 1, code: "4.10.09", label: "Women condition and rights" },
  { id: 2, code: "8.70.54", label: "2024 budget" },
  { id: 3, code: "6.10.08", label: "Fundamental freedoms" },
];

describe("subject coverage", () => {
  it("matches exact codes and ancestors/descendants", () => {
    assert.strictEqual(subjects.isCovered("3.70.11", ["3.70.11"]), true);
    assert.strictEqual(subjects.isCovered("3.70.11", ["3.70"]), true);
    assert.strictEqual(subjects.isCovered("3.70", ["3.70.11"]), true);
    assert.strictEqual(subjects.isCovered("3.70.11", ["3.70.1"]), false);
    assert.strictEqual(subjects.isCovered("3.70.11", ["8.70.54"]), false);
  });

  it("keeps the most specific code", () => {
    assert.deepStrictEqual(
      subjects.collapseMostSpecific(["3.70", "3.70.11", "3.70.11", "1.10"]),
      ["3.70.11", "1.10"]
    );
  });
});

describe("assignSubjects", () => {
  it("thresholds, sorts by probability and caps", () => {
    const answers = {
      s1: { noul: 0.9 },
      s2: { noul: 0.6 },
      s3: { noul: 0.49 },
    };
    const assigned = subjects.assignSubjects(answers, leaves, {
      threshold: 0.5,
      cap: 1,
    });
    assert.strictEqual(assigned.length, 1);
    assert.strictEqual(assigned[0].subject_id, 1);
    assert.strictEqual(assigned[0].probability, 0.9);
  });

  it("drops answers below threshold and keeps missing ones out", () => {
    const assigned = subjects.assignSubjects({ s1: { noul: 0.2 } }, leaves, {
      threshold: 0.5,
    });
    assert.deepStrictEqual(assigned, []);
  });
});

describe("classifyAssigned", () => {
  it("is same when the primary label shares the report's top-level chapter", () => {
    const assigned = [{ code: "6.10.08", probability: 0.9 }];
    const result = subjects.classifyAssigned(assigned, ["6.10.09"]);
    assert.strictEqual(result.different, false);
    assert.strictEqual(result.primary.code, "6.10.08");
  });

  it("is different when the primary label is in another chapter", () => {
    const assigned = [
      { code: "8.20.01", probability: 0.99 },
      { code: "6.10.04", probability: 0.9 },
    ];
    const result = subjects.classifyAssigned(assigned, ["6.10.04"]);
    assert.strictEqual(result.different, true);
    assert.strictEqual(result.primary.code, "8.20.01");
    assert.strictEqual(result.sharedCount, 1);
  });

  it("uses the highest-probability label as primary", () => {
    const assigned = [
      { code: "6.10.04", probability: 0.7 },
      { code: "4.10.09", probability: 0.95 },
    ];
    const result = subjects.classifyAssigned(assigned, ["6.10.04"]);
    assert.strictEqual(result.different, true);
    assert.strictEqual(result.primary.code, "4.10.09");
  });
});

describe("state and questions", () => {
  it("builds a state from vote text and report metadata", () => {
    const state = subjects.buildState({
      rollcall: { id: 7, ref: "A10-0103/2026", vote_type: "amendment" },
      text: { text: "The vote is about abortion access.", section: "§ 3" },
      report: {
        title: "Budget 2026",
        headline: "Budget 2026",
        summary: "The report sets the EU budget.",
      },
    });
    assert.match(state, /Vote id: 7/);
    assert.match(state, /Vote text: The vote is about abortion access\./);
    assert.match(state, /Report summary: The report sets the EU budget\./);
    assert.doesNotMatch(state, /Report lead:/);
  });

  it("asks one Noul question per leaf with s<id> keys", () => {
    const questions = subjects.buildQuestions(leaves);
    assert.deepStrictEqual(Object.keys(questions), ["s1", "s2", "s3"]);
    assert.strictEqual(questions.s1.type, "noul");
    assert.match(questions.s1.instructions, /Women condition and rights/);
    assert.match(questions.s1.instructions, /not the subject of the report/);
  });
});

describe("full-text search", () => {
  it("returns matching rows with kind/ref filters", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(search.SEARCH_INDEX_DDL);
    db.prepare(
      "INSERT INTO search_index (kind, item_id, ref, day, title, body) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
      "amendment",
      7,
      "A10-0103/2026",
      "2026-05-20",
      "Amendment 27",
      "The vote is about abortion access and sexual health."
    );
    db.prepare(
      "INSERT INTO search_index (kind, item_id, ref, day, title, body) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
      "report",
      "A10-0002/2024",
      "A10-0002/2024",
      "2024-07-17",
      "Regional aid",
      "The report sets the EU budget."
    );
    const rows = search.searchText(db, { query: "abortion budget" });
    assert.strictEqual(rows.length, 2);
    const only = search.searchText(db, {
      query: "abortion",
      kind: "amendment",
      ref: "A10-0103/2026",
    });
    assert.strictEqual(only.length, 1);
    assert.strictEqual(only[0].item_id, 7);
    db.close();
  });
});

describe("MCP protocol surface", () => {
  function server() {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE t (x INTEGER)");
    db.exec("INSERT INTO t VALUES (1), (2)");
    return { db, handle: createServer(db) };
  }

  it("lists tools and initializes", () => {
    const { db, handle } = server();
    const init = handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    assert.strictEqual(init.result.serverInfo.name, "mepwatch");
    const list = handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.strictEqual(list.result.tools.length, TOOLS.length);
    assert.ok(TOOLS.some((t) => t.name === "query_sql"));
    db.close();
  });

  it("runs SELECT and refuses writes", () => {
    const { db, handle } = server();
    const good = handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "query_sql",
        arguments: { sql: "SELECT x FROM t ORDER BY x" },
      },
    });
    const payload = JSON.parse(good.result.content[0].text);
    assert.deepStrictEqual(payload.rows, [{ x: 1 }, { x: 2 }]);
    const bad = handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "query_sql", arguments: { sql: "DELETE FROM t" } },
    });
    assert.strictEqual(bad.result.isError, true);
    const multi = handle({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "query_sql",
        arguments: { sql: "SELECT 1; DROP TABLE t" },
      },
    });
    assert.strictEqual(multi.result.isError, true);
    db.close();
  });
});
