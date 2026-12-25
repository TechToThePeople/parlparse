#!/usr/bin/env node
/* eslint-env node */
const { describe, it } = require("node:test");
const assert = require("node:assert");
const { normalizeConcepts, canonicalParent } = require("../../lib/eurovoc");

const bind = (vars) => ({ results: { bindings: vars } });

describe("EuroVoc hierarchy parsing", () => {
  it("merges labels and broader codes from the two SPARQL responses", () => {
    const labels = bind([
      {
        c: { value: "http://eurovoc.europa.eu/339" },
        label: { value: "deforestation" },
      },
      {
        c: { value: "http://eurovoc.europa.eu/371" },
        label: { value: "environmental degradation" },
      },
    ]);
    const broader = bind([
      {
        c: { value: "http://eurovoc.europa.eu/339" },
        b: { value: "http://eurovoc.europa.eu/371" },
      },
      {
        c: { value: "http://eurovoc.europa.eu/339" },
        b: { value: "http://eurovoc.europa.eu/2" },
      },
    ]);
    const concepts = normalizeConcepts(labels, broader);
    const deforest = concepts.find((c) => c.code === "339");
    assert.strictEqual(deforest.label, "deforestation");
    assert.deepStrictEqual(deforest.broader, ["2", "371"]);
    assert.strictEqual(canonicalParent(deforest), "2");
    assert.strictEqual(canonicalParent({ broader: [] }), null);
  });
});
