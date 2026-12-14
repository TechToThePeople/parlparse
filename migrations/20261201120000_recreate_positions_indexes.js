// `positions` held 4.2 million rows with no index on it, and `rollcalls` had
// none on `date`, even though knex_migrations lists 20261115191617 and
// 20261118190000 as applied — the indexes are not in data/term10.db, so the
// file was rebuilt from a dump after those ran.
//
// Without positions_rollcall, `where rollcall = ?` scans the whole table: the
// day pages on the site asked three times per page and took ~750ms each. The
// covering `positions_mep_vote` is the other half: one MEP across every
// roll-call (the loyalty and rebel queries) is a scan without it.
//
// `rollcalls_date` is cheap at 14.5k rows and serves the `date >= date('now')`
// and `order by date` filters. Note the site's day pages filter on
// `substr(date, 1, 10)`; a plain column index cannot serve that, and it does not
// need to once positions is indexed.
exports.up = async function (knex) {
  await knex.raw(
    "CREATE INDEX IF NOT EXISTS positions_rollcall ON positions (rollcall)"
  );
  await knex.raw(
    "CREATE INDEX IF NOT EXISTS positions_mep_vote ON positions (mep_vote, rollcall, eugroup, position)"
  );
  await knex.raw(
    "CREATE INDEX IF NOT EXISTS rollcalls_date ON rollcalls (date)"
  );
};

exports.down = async function (knex) {
  await knex.raw("DROP INDEX IF EXISTS rollcalls_date");
  await knex.raw("DROP INDEX IF EXISTS positions_mep_vote");
  await knex.raw("DROP INDEX IF EXISTS positions_rollcall");
};
