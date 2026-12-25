// Subject labels came from HTML/XML sources with entities left in (e.g.
// dir-eu-legal-act 20 "People&#39;s Europe"). Decode them in place; new imports
// decode in openapi/subject.js and lib/eurovoc.js.
const { decodeEntities } = require("../lib/html");

exports.up = async function (knex) {
  const rows = await knex("subjects").select("id", "label");
  for (const row of rows) {
    if (!row.label) continue;
    const decoded = decodeEntities(row.label);
    if (decoded !== row.label) {
      await knex("subjects").where("id", row.id).update({ label: decoded });
    }
  }
};

exports.down = async function () {
  // labels cannot be restored to their source spelling reliably
};
