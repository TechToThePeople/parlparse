"use strict";

/**
 * EuroVoc hierarchy import helpers.
 *
 * The full thesaurus is fetched from the EU Vocabularies SPARQL endpoint and
 * cached outside SQLite (data/eurovoc/eurovoc.json); bin/importEurovoc.js
 * populates `subjects.parent` and `subject_parents` from that cache.
 */

const { decodeEntities } = require("./html");

const SPARQL = "https://publications.europa.eu/webapi/rdf/sparql";
const SCHEME = "http://eurovoc.europa.eu/100141";

const LABELS_QUERY = `PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
SELECT ?c ?label WHERE {
  ?c a skos:Concept ;
     skos:inScheme <${SCHEME}> .
  OPTIONAL { ?c skos:prefLabel ?label . FILTER(lang(?label) = "en") }
}`;

const BROADER_QUERY = `PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
SELECT ?c ?b WHERE {
  ?c a skos:Concept ;
     skos:inScheme <${SCHEME}> ;
     skos:broader ?b .
}`;

const MICROTHESAURUS_QUERY = `PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
SELECT ?c ?m ?label WHERE {
  ?c a skos:Concept ;
     skos:inScheme <${SCHEME}> ;
     skos:inScheme ?m .
  FILTER(?m != <${SCHEME}> && ?m != <http://eurovoc.europa.eu>)
  OPTIONAL { ?m skos:prefLabel ?label . FILTER(lang(?label) = "en") }
}`;

const codeOf = (uri) => String(uri).split("/").pop();

/** Turn the two SPARQL JSON responses into [{code, label, broader:[code]}] . */
function normalizeConcepts(labelsJson, broaderJson) {
  const map = new Map();
  for (const row of (labelsJson &&
    labelsJson.results &&
    labelsJson.results.bindings) ||
    []) {
    const code = codeOf(row.c.value);
    if (!map.has(code)) {
      map.set(code, { code, label: null, broader: [] });
    }
    if (row.label && row.label.value)
      map.get(code).label = decodeEntities(row.label.value);
  }
  for (const row of (broaderJson &&
    broaderJson.results &&
    broaderJson.results.bindings) ||
    []) {
    const code = codeOf(row.c.value);
    if (!map.has(code)) {
      map.set(code, { code, label: null, broader: [] });
    }
    const parent = codeOf(row.b.value);
    if (!map.get(code).broader.includes(parent))
      map.get(code).broader.push(parent);
  }
  return [...map.values()]
    .map((c) => ({ ...c, broader: c.broader.sort() }))
    .sort((a, b) => a.code.localeCompare(b.code));
}

/**
 * The EuroVoc microthesauri (domains), each with the concept codes filed under
 * it. A concept can sit in several microthesauri; the first (lowest notation,
 * e.g. 7206 Europe before 7231 economic geography) is the canonical one.
 */
function normalizeMicrothesauri(json) {
  const map = new Map();
  for (const row of (json && json.results && json.results.bindings) || []) {
    const uri = codeOf(row.m.value);
    const concept = codeOf(row.c.value);
    const pref =
      row.label && row.label.value ? decodeEntities(row.label.value) : null;
    let domain = map.get(uri);
    if (!domain) {
      // the English label carries the notation: "0406 political framework"
      const match = pref ? /^(\d+)\s+(.*)$/.exec(pref) : null;
      domain = {
        uri,
        code: match ? match[1] : uri,
        label: match ? match[2] : pref || null,
        concepts: [],
      };
      map.set(uri, domain);
    }
    domain.concepts.push(concept);
  }
  return [...map.values()]
    .map((d) => ({ ...d, concepts: [...new Set(d.concepts)].sort() }))
    .sort((a, b) => a.code.localeCompare(b.code));
}

/** One canonical parent per concept (EuroVoc is polyhierarchical). */
function canonicalParent(concept) {
  if (!concept.broader || !concept.broader.length) return null;
  return [...concept.broader].sort()[0];
}

module.exports = {
  SPARQL,
  SCHEME,
  LABELS_QUERY,
  BROADER_QUERY,
  MICROTHESAURUS_QUERY,
  normalizeConcepts,
  normalizeMicrothesauri,
  canonicalParent,
};
