"use strict";

/**
 * EuroVoc hierarchy import helpers.
 *
 * The full thesaurus is fetched from the EU Vocabularies SPARQL endpoint and
 * cached outside SQLite (data/eurovoc/eurovoc.json); bin/importEurovoc.js
 * populates `subjects.parent` and `subject_parents` from that cache.
 */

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
    if (row.label && row.label.value) map.get(code).label = row.label.value;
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
  normalizeConcepts,
  canonicalParent,
};
