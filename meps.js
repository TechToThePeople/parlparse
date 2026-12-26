#!/usr/bin/env node
/* eslint-env node */
"use strict";
/**
 * meps.js — sync the `meps` table with the upstream MEP data
 * (../ep/data/meps.json + inout.json, symlinked in data/).
 *
 * Inserts MEPs missing from the database, fills missing countries, closes
 * outgoing mandates from inout.json, and follows group/party changes for the
 * rows already there. Importable: openapi/update.js runs it in the derived
 * pass; new MEPs also get a placeholder row from attendance/rollcall imports.
 */
const fs = require("fs");
const path = require("path");
const csv = require("d3-dsv");
const mep = require("./lib/mep.js");

const DATA = path.join(__dirname, "data");
const fixgroups = { "The Left": "GUE/NGL", NI: "NA" };

/** Read the upstream sources into the shape the rest of the script uses. */
function loadData() {
  const file = (name) => path.join(DATA, name);
  const meps = JSON.parse(fs.readFileSync(file("meps.json"), "utf8")).map(
    function (r) {
      if (!(r.last_name || "").trim()) {
        const names = { first: [], last: [] };
        r.first_name.split(/\s+/g).forEach(function (n) {
          const c = n.replace(/Mc/g, "MC").replace(/ß/g, "SS");
          names[c === c.toUpperCase() ? "last" : "first"].push(n);
        });
        r.last_name = names.last.join(" ");
        r.first_name = names.first.join(" ");
      }
      return r;
    }
  );

  const inout = JSON.parse(fs.readFileSync(file("inout.json"), "utf8"));
  const pushMEP = (d) => {
    d.epid = d.id;
    d.first_name = [];
    d.last_name = [];
    const names = String(d.fullName || "").split(" ");
    names.forEach((n) => {
      const c = n.replace(/Mc/g, "MC").replace(/ß/g, "SS");
      d[c === c.toUpperCase() ? "last_name" : "first_name"].push(n);
    });
    d.first_name = d.first_name.join(" ");
    d.last_name = d.last_name.join(" ");
    if (!d.constituency) {
      d.constituency = {
        country: String(d.country || "").toLowerCase(),
        party: d.party || "",
        start: d.start,
      };
    }
    if (!d.Birth) d.Birth = {};
    meps.push(d);
  };

  for (const id of Object.keys(inout)) {
    const entry = inout[id];
    const found = meps.find((element) => element.epid === +id);
    if (!entry.end) {
      if (!found) pushMEP(entry);
    } else if (found) {
      found.end = entry.end;
    } else {
      pushMEP(entry);
    }
  }

  const allMeps = csv.csvParse(fs.readFileSync(file("meps.all.csv"), "utf8"));
  return { meps, inout, allMeps };
}

function find(name, eugroup, epid, { meps, inout, allMeps }) {
  let r;
  if (epid) r = meps.find((element) => epid == element.epid);
  if (!r) {
    r = meps.find((element) => {
      if (!element.last_name) return false;
      if (element.last_name.toLowerCase() === name) {
        if (element.eugroup !== eugroup) {
          console.error("active Missmatch group", element.eugroup, eugroup);
        }
        return true;
      }
      return false;
    });
  }
  if (!r) {
    const t = allMeps.find((element) => {
      if (!element.start10) return false;
      if (element.lastname.toLowerCase() === name) return true;
      return (
        name.includes(" ") &&
        element.lastname.toLowerCase() +
          " " +
          element.firstname.toLowerCase() ===
          name
      );
    });
    if (!t) return false;
    r = {
      epid: t.epid,
      first_name: t.firstname,
      last_name: t.lastname,
      term: 10,
      start: t.start10,
      Birth: { date: t.birthdate || null },
      end: t.end || null,
      eugroup: t.eugroup,
      constituency: { party: t.party, country: t.country },
    };
  }
  if (!inout[r.epid]) r.start = "2024-07-02";
  return r;
}

async function run(options = {}) {
  const data = loadData();
  const stats = {
    inserted: 0,
    updated: 0,
    ended: 0,
    unmatched: 0,
  };

  // insert new MEPs from the source; existing ep_ids are ignored by the
  // unique constraint and handled by the updates below
  for (const d of data.meps) {
    if (!d.epid) continue;
    let inserted = false;
    try {
      inserted = await mep.insert(d);
    } catch (e) {
      console.warn("meps insert failed", d.epid, e.message);
    }
    if (inserted) stats.inserted++;
  }

  for (const incomplete of await mep.missingCountry()) {
    const found = data.meps.find(
      (element) => element.epid === incomplete.ep_id
    );
    if (found) {
      await mep.update(incomplete.ep_id, found);
      stats.updated++;
    }
  }

  const dbRows = await mep.fetch(10);
  for (const io of Object.values(data.inout)) {
    const found = dbRows.find(
      (element) => Number(element.epid) === Number(io.id)
    );
    if (io.file === "outgoing" && found && !found.end && io.end) {
      await mep.end(io.id, io.end);
      stats.ended++;
    }
  }

  const all = await mep.all();
  for (const m of all) {
    const found = find((m.name || "").toLowerCase(), m.eugroup, +m.ep_id, data);
    if (!found) {
      stats.unmatched++;
      console.warn("mep not in upstream data", m.ep_id, m.name);
      continue;
    }
    if (found.Birth && found.Birth.date === "") found.Birth.date = null;
    if (fixgroups[found.eugroup]) found.eugroup = fixgroups[found.eugroup];
    if (fixgroups[m.eugroup]) m.eugroup = fixgroups[m.eugroup];
    const foundParty =
      found.party || (found.constituency && found.constituency.party) || "";
    if (found.eugroup != m.eugroup || foundParty != (m.party || "")) {
      console.log(
        "need to fix",
        m.ep_id,
        found.last_name,
        `${m.eugroup} / ${m.party}`,
        "->",
        `${found.eugroup} / ${foundParty}`
      );
      await mep.update(m.ep_id, found);
      stats.updated++;
    }
  }

  if (options.parties !== false) {
    await require("./openapi/parties").run();
  }
  return stats;
}

module.exports = { run, main: run };

if (require.main === module) {
  run()
    .then((stats) => {
      console.log(JSON.stringify(stats));
      process.exit(0);
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
