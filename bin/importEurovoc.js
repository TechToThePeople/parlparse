#!/usr/bin/env node
/* eslint-env node */
/**
 * bin/importEurovoc.js — fetch the full EuroVoc thesaurus hierarchy once from
 * EU Vocabularies SPARQL, cache it outside SQLite, and populate
 * `subjects` (scheme='eurovoc'), `subjects.parent` and `subject_parents`.
 *
 * The cache is data/eurovoc/eurovoc.json (gitignored). Re-running uses the
 * cache unless --force; the DB write is idempotent.
 *
 * Usage:
 *   node bin/importEurovoc.js            # use cache, populate DB
 *   node bin/importEurovoc.js --force    # fetch from EU Vocabularies again
 *   node bin/importEurovoc.js --dry      # fetch/cache only, print counts
 */
"use strict";

const fs = require("fs");
const path = require("path");
const minimist = require("minimist");
const db = require("../lib/db");
const { decodeEntities } = require("../lib/html");
const {
  SPARQL,
  SCHEME,
  LABELS_QUERY,
  BROADER_QUERY,
  MICROTHESAURUS_QUERY,
  normalizeConcepts,
  normalizeMicrothesauri,
  canonicalParent,
} = require("../lib/eurovoc");

const ROOT = path.resolve(__dirname, "..");
const CACHE = path.join(ROOT, "data", "eurovoc", "eurovoc.json");

const argv = minimist(process.argv.slice(2), {
  boolean: ["force", "dry", "help"],
  alias: { h: "help" },
});

if (argv.help) {
  console.log(`
Usage: node bin/importEurovoc.js [options]

  --force      re-download from EU Vocabularies (default: use cache)
  --dry        fetch/cache only, do not write the database
  --help, -h
`);
  process.exit(0);
}

async function sparql(query) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(SPARQL, {
      method: "POST",
      headers: {
        Accept: "application/sparql-results+json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "mepwatch/1.0 (https://mepwatch.eu; data import)",
      },
      body: new URLSearchParams({ query }).toString(),
      signal: AbortSignal.timeout(180000),
    });
    if (res.ok) return res.json();
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 3000 * attempt));
      continue;
    }
    throw new Error(
      `SPARQL ${res.status}: ${(await res.text()).slice(0, 200)}`
    );
  }
  throw new Error("SPARQL failed after retries");
}

function decodeCache(cache) {
  cache.concepts = (cache.concepts || []).map((c) => ({
    ...c,
    label: c.label ? decodeEntities(c.label) : c.label,
  }));
  cache.microthesauri = (cache.microthesauri || []).map((m) => ({
    ...m,
    label: m.label ? decodeEntities(m.label) : m.label,
  }));
  return cache;
}

async function loadCache() {
  if (!argv.force && fs.existsSync(CACHE)) {
    const cache = decodeCache(JSON.parse(fs.readFileSync(CACHE, "utf8")));
    if (cache.microthesauri && cache.microthesauri.length) return cache;
    // older cache: only the microthesauri are missing, fetch those once
    console.log("fetching EuroVoc microthesauri from EU Vocabularies SPARQL…");
    cache.microthesauri = normalizeMicrothesauri(
      await sparql(MICROTHESAURUS_QUERY)
    );
    fs.writeFileSync(CACHE, JSON.stringify(cache));
    return cache;
  }
  console.log("fetching EuroVoc from EU Vocabularies SPARQL…");
  const labels = await sparql(LABELS_QUERY);
  const broader = await sparql(BROADER_QUERY);
  const concepts = normalizeConcepts(labels, broader);
  const microthesauri = normalizeMicrothesauri(
    await sparql(MICROTHESAURUS_QUERY)
  );
  const cache = {
    source: SPARQL,
    scheme: SCHEME,
    fetched_at: new Date().toISOString(),
    concepts,
    microthesauri,
  };
  fs.mkdirSync(path.dirname(CACHE), { recursive: true });
  fs.writeFileSync(CACHE, JSON.stringify(cache));
  console.log(
    `cached ${concepts.length} concepts and ${
      microthesauri.length
    } microthesauri to ${path.relative(ROOT, CACHE)}`
  );
  return cache;
}

async function populate(concepts, microthesauri = []) {
  const rows = await db("subjects")
    .where({ scheme: "eurovoc" })
    .select("id", "code", "label");
  const existing = new Map(rows.map((r) => [r.code, r]));
  // the microthesauri are the parent level of the EuroVoc tree: one subjects
  // row each in its own scheme (their 4-digit notations collide with concept
  // codes like 5606), code = the notation, label = the name
  const domainRows = await db("subjects")
    .where({ scheme: "eurovoc-domain" })
    .select("id", "code", "label");
  const domains = new Map(domainRows.map((r) => [r.code, r]));
  for (const domain of microthesauri) {
    const row = domains.get(domain.code);
    if (row) {
      if (domain.label && row.label !== domain.label) {
        await db("subjects")
          .where("id", row.id)
          .update({ label: domain.label });
      }
    } else {
      const [id] = await db("subjects").insert({
        scheme: "eurovoc-domain",
        code: domain.code,
        label: domain.label,
      });
      domains.set(domain.code, { id, code: domain.code, label: domain.label });
    }
  }
  const missing = concepts.filter((c) => !existing.has(c.code));
  for (let i = 0; i < missing.length; i += 500) {
    await db("subjects").insert(
      missing.slice(i, i + 500).map((c) => ({
        scheme: "eurovoc",
        code: c.code,
        label: c.label,
      }))
    );
  }
  let updated = 0;
  for (const c of concepts) {
    const row = existing.get(c.code);
    if (row && c.label && row.label !== c.label) {
      await db("subjects").where("id", row.id).update({ label: c.label });
      updated++;
    }
  }

  const all = await db("subjects")
    .where({ scheme: "eurovoc" })
    .select("id", "code");
  const ids = new Map(all.map((r) => [r.code, r.id]));

  const subjectIds = all.map((r) => r.id);
  await db("subject_parents")
    .whereIn("subject", subjectIds)
    .orWhereIn("parent", subjectIds)
    .del();

  const edges = [];
  let missingParents = 0;
  for (const c of concepts) {
    const id = ids.get(c.code);
    if (!id) continue;
    for (const parentCode of c.broader) {
      const parentId = ids.get(parentCode);
      if (!parentId) {
        missingParents++;
        continue;
      }
      edges.push({ subject: id, parent: parentId });
    }
  }
  for (let i = 0; i < edges.length; i += 500) {
    await db("subject_parents")
      .insert(edges.slice(i, i + 500))
      .onConflict(["subject", "parent"])
      .ignore();
  }

  // parent: the microthesaurus (lowest notation when a concept sits in several,
  // e.g. 7206 Europe before 7231 economic geography). The broader links stay in
  // subject_parents for anything that needs the full thesaurus graph.
  await db("subjects")
    .whereIn("scheme", ["eurovoc", "eurovoc-domain"])
    .update({ parent: null });
  const parentOf = new Map();
  for (const domain of microthesauri) {
    const domainId = domains.get(domain.code)?.id;
    if (!domainId) continue;
    for (const code of domain.concepts) {
      if (!parentOf.has(code)) parentOf.set(code, domainId);
    }
  }
  const byParent = new Map();
  for (const [code, parentId] of parentOf) {
    const id = existing.get(code)?.id;
    if (!id) continue;
    if (!byParent.has(parentId)) byParent.set(parentId, []);
    byParent.get(parentId).push(id);
  }
  for (const [parentId, ids] of byParent) {
    for (let i = 0; i < ids.length; i += 500) {
      await db("subjects")
        .whereIn("id", ids.slice(i, i + 500))
        .update({ parent: parentId });
    }
  }

  return {
    concepts: concepts.length,
    inserted: missing.length,
    updated,
    edges: edges.length,
    missingParents,
    polyhierarchical: concepts.filter((c) => c.broader.length > 1).length,
    noLabel: concepts.filter((c) => !c.label).length,
    microthesauri: microthesauri.length,
    conceptsWithMicrothesaurus: parentOf.size,
  };
}

async function run() {
  const cache = await loadCache();
  const concepts = cache.concepts || [];
  const withoutCanonical = concepts.filter((c) => canonicalParent(c)).length;
  if (argv.dry) {
    console.log(
      JSON.stringify(
        {
          dry: true,
          concepts: concepts.length,
          withParent: withoutCanonical,
          microthesauri: (cache.microthesauri || []).length,
        },
        null,
        1
      )
    );
    return;
  }
  const stats = await populate(concepts, cache.microthesauri || []);
  console.log(JSON.stringify(stats, null, 1));
}

module.exports = { run, populate, loadCache };

if (require.main === module) {
  run()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
