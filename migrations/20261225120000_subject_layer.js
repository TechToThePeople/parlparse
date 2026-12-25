// Per-vote `oeil` subjects + the full-text search index for the MCP server.
// `topics`/`reports.topic` were never populated (0 rows) and are replaced by
// `subjects`/`rollcall_subjects`.
const { SEARCH_INDEX_DDL, REBUILD_STATEMENTS } = require("../lib/search");

const VIEWS = {
  report_subjects: `
CREATE VIEW report_subjects AS
SELECT r.reference AS ref,
       r.id AS report_id,
       s.id AS subject,
       s.code AS code,
       s.label AS label
FROM reports r
JOIN procedure_subjects ps ON ps.procedure = r.procedure
JOIN subjects s ON s.id = ps.subject
WHERE s.scheme = 'oeil'`,

  vote_subjects: `
CREATE VIEW vote_subjects AS
SELECT r.id AS rollcall,
       r.ref AS ref,
       cs.subject AS subject,
       s.code AS code,
       s.label AS label,
       'ai' AS source,
       cs.probability AS probability,
       r.subjects_status AS subjects_status,
       r.subjects_model AS subjects_model,
       r.subjects_checked_at AS subjects_checked_at
FROM rollcalls r
JOIN rollcall_subjects cs ON cs.rollcall = r.id
JOIN subjects s ON s.id = cs.subject
UNION ALL
SELECT r.id AS rollcall,
       r.ref AS ref,
       rs.subject AS subject,
       rs.code AS code,
       rs.label AS label,
       'report' AS source,
       NULL AS probability,
       r.subjects_status AS subjects_status,
       r.subjects_model AS subjects_model,
       r.subjects_checked_at AS subjects_checked_at
FROM rollcalls r
JOIN report_subjects rs ON rs.ref = r.ref
WHERE NOT EXISTS (
  SELECT 1 FROM rollcall_subjects cs WHERE cs.rollcall = r.id
)`,

  vote_subject_diff: `
CREATE VIEW vote_subject_diff AS
SELECT r.id AS rollcall,
       r.ref AS ref,
       r.subjects_status AS subjects_status,
       (SELECT count(*) FROM report_subjects rs WHERE rs.ref = r.ref) AS report_count,
       (SELECT count(*) FROM rollcall_subjects cs WHERE cs.rollcall = r.id) AS own_count,
       (SELECT count(*)
          FROM rollcall_subjects cs
          JOIN subjects s ON s.id = cs.subject
         WHERE cs.rollcall = r.id
           AND EXISTS (
             SELECT 1 FROM report_subjects rs
              WHERE rs.ref = r.ref
                AND (rs.code = s.code
                     OR s.code LIKE rs.code || '.%'
                     OR rs.code LIKE s.code || '.%')
           )) AS shared_count,
       (SELECT count(*)
          FROM rollcall_subjects cs
          JOIN subjects s ON s.id = cs.subject
         WHERE cs.rollcall = r.id
           AND NOT EXISTS (
             SELECT 1 FROM report_subjects rs
              WHERE rs.ref = r.ref
                AND (rs.code = s.code
                     OR s.code LIKE rs.code || '.%'
                     OR rs.code LIKE s.code || '.%')
           )) AS new_count,
       CASE
         WHEN r.subjects_status IS NULL THEN 'unprocessed'
         WHEN r.subjects_status = 'same' THEN 'same'
         WHEN r.subjects_status = 'different' THEN 'different'
         ELSE 'unknown'
       END AS relation
FROM rollcalls r`,
};

exports.up = async function (knex) {
  await knex.schema.dropTableIfExists("reports_topics__topics_reports");
  await knex.schema.dropTableIfExists("topics");
  if (await knex.schema.hasColumn("reports", "topic")) {
    await knex.schema.table("reports", (table) => {
      table.dropColumn("topic");
    });
  }

  await knex.schema.table("rollcalls", (table) => {
    table.datetime("subjects_checked_at").nullable();
    table.string("subjects_status", 30).nullable();
    table.string("subjects_model", 255).nullable();
    table.float("subjects_confidence").nullable();
  });

  await knex.schema.createTable("rollcall_subjects", (table) => {
    table.integer("rollcall").notNullable();
    table.integer("subject").notNullable();
    table.float("probability").notNullable();
    table.primary(["rollcall", "subject"]);
    table
      .foreign("rollcall")
      .references("id")
      .inTable("rollcalls")
      .onDelete("CASCADE");
    table.foreign("subject").references("id").inTable("subjects");
  });

  for (const sql of Object.values(VIEWS)) await knex.raw(sql);

  await knex.raw(SEARCH_INDEX_DDL);
  for (const sql of REBUILD_STATEMENTS) await knex.raw(sql);
};

exports.down = async function (knex) {
  await knex.raw("DROP TABLE IF EXISTS search_index");
  for (const name of Object.keys(VIEWS).reverse()) {
    await knex.raw(`DROP VIEW IF EXISTS ${name}`);
  }
  await knex.schema.dropTableIfExists("rollcall_subjects");
  await knex.schema.table("rollcalls", (table) => {
    table.dropColumn("subjects_checked_at");
    table.dropColumn("subjects_status");
    table.dropColumn("subjects_model");
    table.dropColumn("subjects_confidence");
  });
  await knex.schema.table("reports", (table) => {
    table.string("topic", 255).nullable();
  });
  await knex.schema.createTable("topics", (table) => {
    table.increments("id").primary();
    table.string("name", 255).notNullable().unique();
    table.integer("created_by");
    table.integer("updated_by");
    table.datetime("created_at");
    table.datetime("updated_at");
  });
  await knex.schema.createTable("reports_topics__topics_reports", (table) => {
    table.increments("id").primary();
    table.integer("topic_id");
    table.integer("report_id");
  });
};
