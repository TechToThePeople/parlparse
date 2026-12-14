#!/usr/bin/env node
/* eslint-env node */
/**
 * sql/gaps.js — `mep_sitting_gaps`: where a MEP was missing from a sitting's
 * roll-calls, not whether (`sql/mep-attendance.sql` counts held vs voted).
 *
 * The votes are ranked by `rollcalls.date`, which carries the vote time: the ids
 * are not monotonic within a sitting (555 inversions across the term), so they
 * cannot order it. Three counts then name the three shapes, and no flags are
 * stored beside them:
 *
 *   missed_start > 0     late arrival — the opening votes are missing
 *   missed_between > 0   unplugged — a hole between two votes that were cast
 *   missed_end > 0       early checkout — the closing votes are missing
 *
 * Only RCV publishes per-MEP positions, so only RCV counts, and `held` is every
 * RCV of that sitting (`mep_sitting_stats.rcv_held`): voted = held - the sum of
 * the three, which is why none of them is a column here. A MEP who cast no vote
 * at all was absent, not gapped, and writes no row.
 *
 * Rebuilt from scratch for the sittings in scope, so re-running is the same as
 * running once:
 *   node sql/gaps.js 2026-11-25      one sitting (~60 ms)
 *   node sql/gaps.js --all           every sitting (~3 s)
 */

const minimist = require("minimist");
const { clause } = require("../lib/dates");

const TERM = 10;

const argv = minimist(process.argv.slice(2), {
  boolean: ["all", "dry", "help"],
  alias: { a: "all", h: "help" },
});

if (require.main === module && argv.help) {
  console.log(`
Usage: node sql/gaps.js [<date> … | --all] [--dry]

Arguments:
  <date>     YYYY-MM-DD, one or more sittings (~60 ms each)

Options:
  --all, -a   every sitting with roll-call votes (~3 s)
  --dry       count the rows that would be written, write nothing
  --help, -h  Show this help
`);
  process.exit(0);
}

/**
 * The statements and their bindings; `dates` empty means every sitting. Kept
 * apart from `run` so a test can see what a scoped run would do without a
 * database — a date that reaches one statement but not the other either wipes
 * rows it does not refill or refills rows it never wiped.
 */
function sqlFor(dates) {
  const del = clause("p.date", dates);
  const rcv = clause("r.date", dates);
  const remove = [
    `DELETE FROM mep_sitting_gaps
      WHERE plenary IN (SELECT p.id FROM plenaries p WHERE 1 = 1${del.sql})`,
    del.bindings,
  ];
  // `voted < n.n` keeps out the MEPs who missed nothing, `voted > 0` the ones who
  // were not there at all: this table is only the "some but not all" middle.
  const body = `
  WITH v AS (
    SELECT r.plenary, r.id,
           row_number() OVER (PARTITION BY r.plenary ORDER BY r.date, r.id) AS rn
      FROM rollcalls r
     WHERE r.method = 'RCV'${rcv.sql}
  ), n AS (SELECT plenary, count(*) AS n FROM v GROUP BY plenary),
  c AS (
    SELECT v.plenary, p.mep_vote,
           min(v.rn) AS first_rn, max(v.rn) AS last_rn, count(*) AS voted
      FROM positions p JOIN v ON v.id = p.rollcall
     GROUP BY v.plenary, p.mep_vote
  )
  SELECT m.id, c.plenary,
         c.first_rn - 1 AS missed_start,
         (c.last_rn - c.first_rn + 1) - c.voted AS missed_between,
         n.n - c.last_rn AS missed_end
    FROM c
    JOIN n ON n.plenary = c.plenary
    JOIN plenaries pl ON pl.id = c.plenary
    JOIN meps m ON m.ep_id = c.mep_vote
               AND m.term = ${TERM}
               AND m.start <= pl.date
               AND (m.end IS NULL OR m.end >= pl.date)
   WHERE c.voted > 0 AND c.voted < n.n`;
  const insert = [
    `INSERT INTO mep_sitting_gaps
       (mep, plenary, missed_start, missed_between, missed_end)${body}`,
    rcv.bindings,
  ];
  const planned = [`SELECT count(*) AS n FROM (${body}) g`, rcv.bindings];
  const count = [
    `SELECT count(*) AS n FROM mep_sitting_gaps
      WHERE plenary IN (SELECT p.id FROM plenaries p WHERE 1 = 1${del.sql})`,
    del.bindings,
  ];
  return { remove, insert, planned, count };
}

/** sqlite returns { rows }, pg returns the rows: one shape for both. */
function rowsOf(result) {
  return result && result.rows ? result.rows : result || [];
}

/** A number from a one-row, one-column raw() result. */
function number(sql, bindings, conn) {
  return conn.raw(sql, bindings).then((r) => Number(rowsOf(r)[0].n || 0));
}

/**
 * Rebuild the rows of `dates` (every sitting when it is empty). `db` is
 * injectable so the test runs against its own database — requiring lib/db here
 * would open the real one.
 */
async function run({ dates = [], dry = false, db } = {}) {
  const conn = db || require("../lib/db");
  const { remove, insert, planned, count } = sqlFor(dates);
  if (dry)
    return {
      dates: dates.length ? dates : "all",
      gaps: await number(...planned, conn),
    };
  await conn.raw(remove[0], remove[1]);
  await conn.raw(insert[0], insert[1]);
  const gaps = await number(...count, conn);
  return { dates: dates.length ? dates : "all", gaps };
}

async function main() {
  const dates = argv.all ? [] : argv._;
  const out = await run({ dates, dry: argv.dry });
  const where =
    out.dates === "all" ? "every sitting" : `${dates.length} sitting(s)`;
  console.log(
    `${argv.dry ? "would write" : "wrote"} ${out.gaps} gap row(s) for ${where}`
  );
  return out;
}

module.exports = { run, main, sqlFor };

if (require.main === module) {
  if (!argv.all && argv._.length === 0) {
    console.error("Error: give a date, or --all (see --help)");
    process.exit(1);
  }
  main()
    .then(async () => {
      if (!argv.dry) await require("../lib/db").destroy();
      process.exit(0);
    })
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
