// Parent links between subjects: `subjects.parent` is the canonical parent
// (one per tree), `subject_parents` keeps every broader relation because
// EuroVoc is polyhierarchical. OEIL parents come from the dotted codes (with
// stub rows for the 19 missing ancestors); EuroVoc is filled by
// bin/importEurovoc.js.
exports.up = async function (knex) {
  await knex.schema.table("subjects", function (table) {
    table.integer("parent").nullable();
    table.index(["scheme", "parent"], "subjects_scheme_parent");
  });

  await knex.schema.createTable("subject_parents", function (table) {
    table.integer("subject").notNullable();
    table.integer("parent").notNullable();
    table.primary(["subject", "parent"]);
    table
      .foreign("subject")
      .references("id")
      .inTable("subjects")
      .onDelete("CASCADE");
    table
      .foreign("parent")
      .references("id")
      .inTable("subjects")
      .onDelete("CASCADE");
    table.index(["parent"], "subject_parents_parent");
  });

  // OEIL: close the tree by adding the missing ancestor codes as stubs
  const rows = await knex("subjects")
    .where({ scheme: "oeil" })
    .select("id", "code");
  const codes = new Map(rows.map((r) => [r.code, r.id]));
  const missing = new Set();
  for (const { code } of rows) {
    const parts = String(code).split(".");
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join(".");
      if (!codes.has(prefix)) missing.add(prefix);
    }
  }
  for (const code of [...missing].sort()) {
    const existing = await knex("subjects")
      .where({ scheme: "oeil", code })
      .first("id");
    if (existing) {
      codes.set(code, existing.id);
    } else {
      const [id] = await knex("subjects").insert({
        scheme: "oeil",
        code,
        label: null,
      });
      codes.set(code, id);
    }
  }

  for (const { id, code } of rows) {
    const parts = String(code).split(".");
    if (parts.length < 2) continue;
    const parentCode = parts.slice(0, -1).join(".");
    const parentId = codes.get(parentCode);
    if (!parentId) continue;
    await knex("subjects").where("id", id).update({ parent: parentId });
    await knex("subject_parents")
      .insert({ subject: id, parent: parentId })
      .onConflict(["subject", "parent"])
      .ignore();
  }
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists("subject_parents");
  await knex("subjects").where({ scheme: "oeil" }).whereNull("label").del();
  await knex.schema.table("subjects", function (table) {
    table.dropIndex(["scheme", "parent"], "subjects_scheme_parent");
    table.dropColumn("parent");
  });
};
