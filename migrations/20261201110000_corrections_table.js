// An RCV document carries <Intentions> blocks beside the results: members whose
// vote was corrected after the count (wanted) against what the lists recorded
// (voted). Keeping them in `positions` was wrong — a correction is not a vote, and
// writing one there created a per-MEP row for a vote the member may not have taken
// part in. They get their own table.
//
// `positions.correction` was never filled before this work (0 rows) and is replaced
// by `corrections`, so it goes.
exports.up = async function (knex) {
  await knex.schema.createTable("corrections", function (table) {
    table.integer("rollcall").notNullable();
    table.integer("mep_vote").notNullable(); // positions.mep_vote — the PersId
    table.string("wanted", 20); // what the EP corrected the vote to
    table.string("voted", 20); // what the result lists recorded, null if absent
    table.string("eugroup", 50);
    table.string("created_at", 30);
    table.primary(["rollcall", "mep_vote"]);
  });
  await knex.schema.table("positions", function (table) {
    table.dropColumn("correction");
  });
};

exports.down = async function (knex) {
  await knex.schema.table("positions", function (table) {
    table.string("correction", 255).nullable();
  });
  await knex.schema.dropTable("corrections");
};
