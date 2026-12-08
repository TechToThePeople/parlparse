// Where a MEP was missing from a sitting's roll-calls, not whether:
// `mep_sitting_stats` counts held vs voted, this says where the hole was.
// The votes are ranked by `rollcalls.date` (the vote time) — the ids are not
// monotonic within a sitting (555 inversions across the term), the timestamps
// are unique.
//
// Three counts name the three shapes, and no flags are stored beside them:
//   missed_start > 0     late arrival (missed the opening votes)
//   missed_between > 0   unplugged (a hole between two votes cast)
//   missed_end > 0       early checkout (missed the closing votes)
// `voted` = held - their sum, and the sitting's `held` is already
// `mep_sitting_stats.rcv_held`, so the only facts here are the three holes.
exports.up = async function (knex) {
  await knex.schema.createTable("mep_sitting_gaps", function (table) {
    table.integer("mep").notNullable(); // meps.id, as in mep_sitting_stats
    table.integer("plenary").notNullable();
    table.integer("missed_start").notNullable().defaultTo(0);
    table.integer("missed_between").notNullable().defaultTo(0);
    table.integer("missed_end").notNullable().defaultTo(0);
    table.datetime("updated_at").defaultTo(knex.fn.now());
    table.primary(["mep", "plenary"]);
    table.index(["plenary"], "mep_sitting_gaps_plenary_index");
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTable("mep_sitting_gaps");
};
