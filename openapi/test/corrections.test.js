#!/usr/bin/env node
/* eslint-env node */
/**
 * The members of an <Intentions> side. xml2js nests them one array deep —
 * [{ "Member.Name": [m, m] }] — and reading that as the member list kept only
 * the first correction of each side (33 of 68 for 2024-07-17, 8581 of the
 * 14088 the cached documents hold).
 */

const { describe, it, after } = require("node:test");
const assert = require("node:assert");
const { intentionMembers } = require("../../lib/rollcall");
// lib/rollcall pulls in lib/db, whose knex pool keeps the test process alive
const db = require("../../lib/db");
after(() => db.destroy());

const member = (persId, name) => ({ $: { PersId: String(persId) }, _: name });

describe("intentionMembers", () => {
  it("returns every member of a side, not the first", () => {
    const side = [
      { "Member.Name": [member(256929, "Aust"), member(25758, "Firmenich")] },
    ];
    assert.deepEqual(
      intentionMembers(side).map((m) => m._),
      ["Aust", "Firmenich"]
    );
  });

  it("keeps the PersId the corrections table is keyed on", () => {
    const side = [{ "Member.Name": [member(257151, "Moratti")] }];
    assert.equal(intentionMembers(side)[0].$.PersId, "257151");
  });

  it("is empty for a side without members", () => {
    assert.deepEqual(intentionMembers(undefined), []);
    assert.deepEqual(intentionMembers([]), []);
    assert.deepEqual(intentionMembers([{}]), []);
  });
});
