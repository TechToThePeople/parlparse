#!/usr/bin/env node
/* eslint-env node */
/**
 * `mep_sitting_gaps` — the classification is decided entirely by where the holes
 * sit relative to the first and the last vote a MEP cast, so it is tested on a
 * throwaway sqlite database with a hand-built sitting rather than on the real one.
 *
 * The migration is run as it will be run in production; the four tables it reads
 * are created here with only the columns it uses.
 */

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert");
const knex = require("knex");
const migration = require("../../migrations/20261201150000_mep_sitting_gaps");
const { run, sqlFor } = require("../../sql/gaps");

// Two sittings: five RCV and one show of hands on the first, two RCV on the second.
const DAY = "2026-11-25";
const NEXT = "2026-11-26";

const VOTES = [
  // [id, plenary, date, method]
  [1, 1, `${DAY} 12:00:00`, "RCV"],
  [2, 1, `${DAY} 12:05:00`, "RCV"],
  [3, 1, `${DAY} 12:10:00`, "RCV"],
  [4, 1, `${DAY} 12:15:00`, "RCV"],
  [5, 1, `${DAY} 12:20:00`, "RCV"],
  [6, 1, `${DAY} 12:25:00`, "HAND"], // no positions: must not count as held
  [7, 2, `${NEXT} 12:00:00`, "RCV"],
  [8, 2, `${NEXT} 12:05:00`, "RCV"],
];

const MEPS = [
  // [id, ep_id]
  [1, 100],
  [2, 200],
  [3, 300],
  [4, 400],
  [5, 500],
];

// One MEP per shape, on the first sitting (5 votes held):
//   mep 1 (ep 100) voted 3,4,5  -> start 2, between 0, end 0   late arrival
//   mep 2 (ep 200) voted 1,4,5  -> start 0, between 2, end 0   unplugged
//   mep 3 (ep 300) voted 1,2,3  -> start 0, between 0, end 2   early checkout
//   mep 4 (ep 400) voted all 5  -> no row (missed nothing)
//   mep 5 (ep 500) voted none   -> no row (absent, not gapped)
// And on the second sitting (2 held): mep 1 voted the first only -> end 1.
// positions.mep_vote is the EP id (`meps.ep_id`), not `meps.id`.
const POSITIONS = [
  [3, 100],
  [4, 100],
  [5, 100],
  [1, 200],
  [4, 200],
  [5, 200],
  [1, 300],
  [2, 300],
  [3, 300],
  [1, 400],
  [2, 400],
  [3, 400],
  [4, 400],
  [5, 400],
  [7, 100],
];

const EXPECTED = {
  [`${DAY}|1`]: [2, 0, 0],
  [`${DAY}|2`]: [0, 2, 0],
  [`${DAY}|3`]: [0, 0, 2],
  [`${NEXT}|1`]: [0, 0, 1],
};

describe("mep_sitting_gaps", () => {
  let db;

  before(async () => {
    db = knex({
      client: "sqlite3",
      connection: { filename: ":memory:" },
      useNullAsDefault: true,
    });
    await db.schema.createTable("plenaries", (t) => {
      t.integer("id").primary();
      t.string("date", 30);
    });
    await db.schema.createTable("rollcalls", (t) => {
      t.integer("id").primary();
      t.integer("plenary");
      t.string("date", 30);
      t.string("method", 20);
    });
    await db.schema.createTable("positions", (t) => {
      t.integer("rollcall");
      t.integer("mep_vote");
    });
    await db.schema.createTable("meps", (t) => {
      t.integer("id").primary();
      t.integer("ep_id");
      t.integer("term");
      t.string("start", 30).defaultTo("2024-07-16");
      t.string("end", 30).nullable();
    });
    await migration.up(db);
    await db("plenaries").insert([
      { id: 1, date: DAY },
      { id: 2, date: NEXT },
    ]);
    await db("rollcalls").insert(
      VOTES.map(([id, plenary, date, method]) => ({
        id,
        plenary,
        date,
        method,
      }))
    );
    await db("positions").insert(
      POSITIONS.map(([rollcall, mep_vote]) => ({ rollcall, mep_vote }))
    );
    await db("meps").insert(
      MEPS.map(([id, ep_id]) => ({ id, ep_id, term: 10 }))
    );
  });

  after(async () => {
    await db.destroy();
  });

  const read = async () => {
    const rows = await db("mep_sitting_gaps").orderBy(["plenary", "mep"]);
    const seen = {};
    for (const r of rows)
      seen[`${r.plenary === 1 ? DAY : NEXT}|${r.mep}`] = [
        r.missed_start,
        r.missed_between,
        r.missed_end,
      ];
    return seen;
  };

  it("names the three shapes and writes no row for all or nothing", async () => {
    const out = await run({ dates: [DAY], db });
    assert.strictEqual(out.gaps, 3);
    assert.deepStrictEqual(await read(), {
      [`${DAY}|1`]: EXPECTED[`${DAY}|1`], // late arrival
      [`${DAY}|2`]: EXPECTED[`${DAY}|2`], // unplugged
      [`${DAY}|3`]: EXPECTED[`${DAY}|3`], // early checkout
    });
  });

  it("leaves the sittings out of scope alone", async () => {
    await run({ dates: [NEXT], db });
    const seen = await read();
    assert.strictEqual(seen[`${NEXT}|1`].join(), "0,0,1");
    assert.ok(seen[`${DAY}|1`], "the first sitting survived");
    assert.strictEqual(Object.keys(seen).length, 4);
  });

  it("rebuilds rather than appends when run twice", async () => {
    await run({ dates: [DAY], db });
    const twice = await run({ dates: [DAY], db });
    assert.strictEqual(twice.gaps, 3);
    assert.strictEqual(
      await db("mep_sitting_gaps")
        .count("* as n")
        .first()
        .then((r) => r.n),
      4
    );
  });

  it("--all covers every sitting", async () => {
    await db("mep_sitting_gaps").del();
    const out = await run({ db });
    assert.strictEqual(out.dates, "all");
    assert.strictEqual(out.gaps, 4);
    assert.deepStrictEqual(await read(), EXPECTED);
  });

  it("--dry counts and writes nothing", async () => {
    await db("mep_sitting_gaps").del();
    const out = await run({ dates: [DAY], dry: true, db });
    assert.strictEqual(out.gaps, 3);
    assert.strictEqual(
      await db("mep_sitting_gaps")
        .count("* as n")
        .first()
        .then((r) => r.n),
      0
    );
  });

  it("dates reach both the delete and the insert, or neither", async () => {
    assert.deepStrictEqual(sqlFor([]).remove[1], []);
    assert.deepStrictEqual(sqlFor([]).insert[1], []);
    assert.ok(!sqlFor([]).remove[0].includes("substr("));
    for (const stmt of ["remove", "insert"]) {
      assert.deepStrictEqual(sqlFor([DAY])[stmt][1], [DAY]);
      assert.deepStrictEqual(sqlFor([DAY, NEXT])[stmt][1], [DAY, NEXT]);
    }
  });
});
