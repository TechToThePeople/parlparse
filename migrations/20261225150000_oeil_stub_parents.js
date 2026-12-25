// 20261225130000_subject_parents created the 19 OEIL ancestor stubs but only
// linked the rows that existed before the insert. Link the 14 nested stubs to
// their parents too (the 5 top-level stubs 1, 3, 6, 8, 9 stay roots).
const STUBS = [
  "3.10.04",
  "3.10.08",
  "3.20",
  "3.20.15",
  "3.30",
  "3.30.03",
  "3.45",
  "3.50.02",
  "4.60.04",
  "4.70",
  "5.10",
  "5.20",
  "6.40.04",
  "8.30",
];

exports.up = async function (knex) {
  const rows = await knex("subjects")
    .where({ scheme: "oeil" })
    .select("id", "code");
  const ids = new Map(rows.map((r) => [r.code, r.id]));
  for (const { id, code } of rows) {
    const parts = String(code).split(".");
    if (parts.length < 2) continue;
    const parentCode = parts.slice(0, -1).join(".");
    const parentId = ids.get(parentCode);
    if (!parentId) continue;
    await knex("subjects").where("id", id).update({ parent: parentId });
    await knex("subject_parents")
      .insert({ subject: id, parent: parentId })
      .onConflict(["subject", "parent"])
      .ignore();
  }
};

exports.down = async function (knex) {
  for (const code of STUBS) {
    const row = await knex("subjects")
      .where({ scheme: "oeil", code })
      .first("id");
    if (!row) continue;
    await knex("subject_parents").where("subject", row.id).del();
    await knex("subjects").where("id", row.id).update({ parent: null });
  }
};
