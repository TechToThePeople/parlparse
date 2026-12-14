#!/usr/bin/env node
/* eslint-env node */
/**
 * Which stored names the VOT import may replace. The rule is a comparison
 * against the English label, not a list of French words: the lexicon missed
 * "Décision d'engager des négociations interinstitutionnelles" (189597) and
 * "Demande du groupe PPE", and it would have restyled names that were right.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert");
const { sameName } = require("../vot-xml");

describe("sameName", () => {
  it("ignores the reference and the dash style", () => {
    assert.ok(
      sameName("– After § 1 – Am 1", "B10-0007/2024 – After § 1 – Am 1")
    );
    assert.ok(
      sameName(
        "Victor Negrescu - Motion for a resolution (as a whole)",
        "A10-0116/2025 – Victor Negrescu – Motion for a resolution (as a whole)"
      )
    );
    assert.ok(sameName("RC-B10-0533/2026 – § 1 – Am 2", "§ 1 – Am 2"));
  });

  it("sees the difference when the wording is another language", () => {
    // the two the lexicon could not catch
    assert.ok(
      !sameName(
        "Malik Azmani - Décision d'engager des négociations interinstitutionnelles",
        "A10-0048/2026 – Malik Azmani – Decision to enter into interinstitutional negotiations"
      )
    );
    assert.ok(
      !sameName(
        "Demande du groupe PPE",
        "Tuesday’s agenda – Request by the PPE Group"
      )
    );
  });

  it("sees a name that lost half of its words", () => {
    assert.ok(!sameName("After § 3", "After § 3 – 1"));
    assert.ok(
      !sameName(
        "Motion for adjournment of the vote",
        "Request by The Left Group – Motion for adjournment of the vote"
      )
    );
  });

  it("treats a name cut by the 255-character limit as the same name", () => {
    const long = "B10-0219/2024 (Verts/ALE) – " + "x".repeat(400);
    assert.ok(sameName(long.slice(0, 255), long));
    // but a genuinely shorter name is still a different name
    assert.ok(!sameName("After § 3", "After § 3 – 1"));
  });

  it("treats an empty name as no name at all", () => {
    assert.ok(sameName("", "anything"));
    assert.ok(sameName(null, "anything"));
  });
});
