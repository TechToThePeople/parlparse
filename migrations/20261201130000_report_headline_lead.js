// A summary opens with `# headline`, then `## lead` (the one-sentence page
// description, at most 200 characters), then the bullets. The two headings are
// worth their own columns — `reports.title` is the EP's own title and must stay
// that — and `reports.summary` keeps the rest.
exports.up = async function (knex) {
  await knex.schema.table("reports", function (table) {
    table.string("headline", 255).nullable();
    table.string("lead", 200).nullable();
  });
};

exports.down = async function (knex) {
  await knex.schema.table("reports", function (table) {
    table.dropColumn("headline");
    table.dropColumn("lead");
  });
};
