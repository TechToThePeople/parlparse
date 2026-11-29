// Who tabled the text being voted: the author groups in the VOT XML
// (`amendmentAuthor`: "PPE, ECR, ESN") or the decisions API's
// responsible_organization_label. requested_by is a different fact — the group
// that asked for the vote (roll-call, separate, split) — and one column cannot
// hold both, so a roll-call vote on a PPE amendment used to lose its author.
exports.up = async function (knex) {
  await knex.schema.table("rollcalls", function (table) {
    table.string("tabled_by", 255).nullable();
  });
};

exports.down = async function (knex) {
  await knex.schema.table("rollcalls", function (table) {
    table.dropColumn("tabled_by");
  });
};
