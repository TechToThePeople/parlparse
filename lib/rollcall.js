const fs = require("fs");
const zlib = require("zlib");
const xml2js = require("xml2js");
const db = require("./db.js");
const { cleanRef } = require("./refs");
const { isMep, addMep } = require("./mep.js");
const log = require("./log.js");
const { getWeek } = require("date-fns");

const term = 10;
const parser = new xml2js.Parser({
  //  tagNameProcessors:[d => (d.replaceAll(".","_").toLowerCase())],
  //  attrNameProcessors:[d => (d.replaceAll(".","_").toLowerCase())]
});

/** The members of one <Intentions.Result.X> side. xml2js nests them one array
 *  deep — [{ "Member.Name": [m, m] }] — so taking [0]["Member.Name"][0] keeps
 *  only the first correction of each side. */
const intentionMembers = (side) =>
  (side || []).flatMap((x) => x["Member.Name"] || []);

const processRollCall = async (plenary, options) => {
  const force = options.force;
  const forcePosition = options.position;
  const folder = options.folder || "./data/RCV/";
  const formatPosition = async (vote, result, group, d) => {
    //const id = +d.$.MepId; we don't match on the vote id but on the ep_id
    const id = +d.$.PersId;
    if (!isMep(id)) {
      log.warn("missing MEP", id, d._);
      await addMep({
        eugroup: group,
        name: d._,
        ep_id: d.$.PersId ? parseInt(d.$.PersId, 10) : null,
        vote_id: id,
      });
    }
    return {
      rollcall: vote,
      position: result,
      eugroup: group,
      mep_vote: id,
    };
  };

  /**
   * The amendment number as the vote's name states it — only when the name says
   * "Am", because a number anywhere else is the paragraph or recital the amendment
   * targets ("After § 3" is about amendment 5). The VOT document later overwrites
   * this with its own, authoritative value.
   */
  function amendmentNumberFromName(name) {
    const m = String(name || "").match(/\bAm\b\s*([^–—−|]*)$/i);
    if (!m) return null;
    // "Am 11/1" is amendment 11, first part
    const tail = m[1].replace(/\/\d+\s*/g, " ").trim();
    return tail ? tail.slice(0, 100) : null;
  }

  const position = async (vote, result, group, d) => {
    //const id = +d.$.MepId;
    const id = +d.$.PersId;
    if (!isMep(id)) {
      log.warn("missing MEP", id, d._);
      await addMep({
        eugroup: group,
        name: d._,
        ep_id: d.$.PersId ? d.$.PersId : null,
        vote_id: id,
      });
    }

    const r = {
      rollcall: vote,
      position: result,
      eugroup: group,
      mep_vote: id,
    };
    try {
      await db("positions").insert(r);
    } catch (e) {
      log.error(e);
      if (db.errors && e.code === db.errors.unique_failure) {
        //TODO Log duplicates and skip
        return;
      } else {
        log.error(e.code, e);
        process.exit(1);
      }
    }
  };

  /**
   * An <Intentions> entry says a member's vote was corrected to that side after the
   * count. It is not a vote: writing it into `positions` gave a per-MEP row to
   * everyone the EP corrected, so it goes to `corrections` instead —
   * rollcall, mep_vote, wanted (the corrected side), voted (what the lists said,
   * null when the member is absent from them).
   */
  const intention = async (d, rollcall) => {
    let processed = 0;
    const save = async (persId, rollcall, intend) => {
      const wanted = intend.toLowerCase();
      const voted = await db("positions")
        .where({ mep_vote: +persId, rollcall })
        .first("position", "eugroup");
      const eugroup =
        (voted && voted.eugroup) ||
        (
          (await db("positions")
            .where("mep_vote", +persId)
            .whereNotNull("eugroup")
            .first("eugroup")) || {}
        ).eugroup ||
        null;
      return db("corrections")
        .insert({
          rollcall,
          mep_vote: +persId,
          wanted,
          voted: voted ? voted.position : null,
          eugroup,
          created_at: new Date().toISOString(),
        })
        .onConflict(["rollcall", "mep_vote"])
        .merge();
    };

    await Promise.all(
      "For,Against,Abstention".split(",").map(async (p) => {
        const k = "Intentions.Result." + p;
        if (!d[k]) return null;
        await Promise.all(
          intentionMembers(d[k]).map(async (m) => {
            processed++;
            console.info("correcting " + p, m._);
            // PersId, not MepId: that is what `positions.mep_vote` holds (see
            // `position()` below, where the MepId line is commented out)
            await save(m.$.PersId, rollcall, p);
            return null;
          })
        );
        return null;
      })
    );
    return processed;
  };

  const group = async (vote, result, g) => {
    let p = [];
    for (const d of g) {
      let key = "PoliticalGroup.Member.Name";
      if (!d[key] && d["Member.Name"]) {
        //formatting fuckup from the EP TOTALK
        key = "Member.Name";
      }
      for (const e of d[key]) {
        const f = await formatPosition(vote, result, d.$.Identifier, e);
        p.push(f);
      }
    }
    try {
      if (p.length === 0) return;
      await db.batchInsert("positions", p, 200);
    } catch (e) {
      if (db.errors && e.code === db.errors.unique_failure) {
        //TODO Log duplicates and skip
        log.warn("already inserted", d.$.Identifier);
        process.exit();
        return;
      }
      console.log(e);
      process.exit();
    }
  };

  const vote = async (d) => {
    let name,
      ref = null;
    if (d["RollCallVote.Description.Text"][0]._) {
      //normal ref
      name = d["RollCallVote.Description.Text"][0]._;
      ref = d["RollCallVote.Description.Text"][0].a[0]._;
    } else {
      name = d["RollCallVote.Description.Text"][0];
      if (
        name.startsWith("202") ||
        name.startsWith("C10-") ||
        name.startsWith("A10-") ||
        name.startsWith("B10-") ||
        name.startsWith("RC-B10-") ||
        name.startsWith("COM")
      ) {
        const pos = d["RollCallVote.Description.Text"][0].indexOf(" ");
        ref = d["RollCallVote.Description.Text"][0].substr(0, pos);
        name = d["RollCallVote.Description.Text"][0].substr(pos + 1);
      } else {
        // the ep isn't able to put the ref in the right field
        let r = name.match(/(.*) - ([A|B|C]\10-\d{4}\/20\d\d) - (.*)/);
        if (r) {
          ref = r[2];
          name = r[3];
          log.warn("rescue ref", +d.$.Identifier, ref, name);
        } else {
          // scrapping the bottom
          let r = name.match(/(.*)([A|B|C]\10-\d{4}\/20\d\d)(.*)/);
          if (r) {
            ref = r[2];
            name = r[1] + r[3];
            log.warn("super rescue ref", +d.$.Identifier, ref, name);
          }
        }
        if (name.includes("Ordre du jour") || name.includes(" agenda")) {
          ref = "agenda week " + getWeek(new Date(d.$.Date));
        }
        let split = name.split(" – ");
        if (split.length === 1) split = name.split(" - ");
        if (split.length > 1) {
          ref = split.shift().trim();
          name = split.join("-").trim();
        }
        //console.log("nothing at the bottom");
      }
    }
    // the RCV label mixes en dashes into the reference ("A10–0008/2024")
    ref = ref ? cleanRef(ref) : ref;
    if (name.trim().indexOf("-") === 0)
      name = name.trim().replace("-", "").trim();
    if (d["Result.Secret"]) {
      // special case of secret votes
      log.note("secret vote");
      await db("rollcalls")
        .insert({
          id: +d.$.Identifier,
          plenary: plenary.id,
          date: d.$.Date,
          name: name,
          ref: ref,
          term: term,
        })
        .onConflict("id")
        .ignore();
      return 0; // we processed, but it's not a rollcall
    }
    const v = {
      id: +d.$.Identifier,
      plenary: plenary.id,
      date: d.$.Date,
      name: name,
      ref: ref,
      term: term,
      amendment_number: amendmentNumberFromName(name),
      for: d["Result.For"] ? +d["Result.For"][0].$.Number : 0,
      against: d["Result.Against"] ? +d["Result.Against"][0]["$"]["Number"] : 0,
      abstention: d["Result.Abstention"]
        ? +d["Result.Abstention"][0]["$"]["Number"]
        : 0,
    };
    if (!ref) {
      console.error("ref missing", v, d);
      v.ref = "EP error";
      //      process.exit(1);
    }
    try {
      const dd = await db("rollcalls").count().where("id", v.id);
      if (dd[0]["count(*)"]) {
        dd[0].count = dd[0]["count(*)"];
      }
      if (parseInt(dd[0].count) === 1) {
        if (force) {
          await db("rollcalls").update(v).where({ id: v.id }); //.onConflict("id").merge();
        } else {
          // decisions.js creates the row before the RCV arrives and leaves name
          // and ref empty when the API publishes no label for that vote (it does
          // for some roll-calls): fill only the gaps, never overwrite.
          const existing = await db("rollcalls")
            .where("id", v.id)
            .first("name", "ref", "amendment_number", "date");
          const fill = {};
          if (!existing.name && v.name) fill.name = v.name;
          if (
            (!existing.ref || existing.ref === "EP error") &&
            v.ref &&
            v.ref !== "EP error"
          )
            fill.ref = v.ref;
          if (!existing.amendment_number && v.amendment_number)
            fill.amendment_number = v.amendment_number;
          // an ordinary re-import used to leave the time out: the RCV has it
          if (
            v.date &&
            String(v.date).includes(":") &&
            !String(existing.date || "").includes(":")
          )
            fill.date = v.date;
          if (Object.keys(fill).length)
            await db("rollcalls").update(fill).where({ id: v.id });
        }
        log.complete(ref || "vote", +d.$.Identifier, name);
        const positions = await db("positions")
          .count("*")
          .where("rollcall", v.id);
        positions[0].count = parseInt(
          positions[0].count || positions[0]["count(*)"]
        );
        if (positions[0].count === v.for + v.against + v.abstention) {
          log.debug(
            "already processed",
            v.for + v.against + v.abstention,
            "positions"
          );
          if (!forcePosition) return 0;
        }
        log.warn(
          "partial processing... expected",
          v.for + v.against + v.abstention,
          "instead of",
          positions[0].count
        );
        await db.delete().from("positions").where("rollcall", v.id);
        log.warn("deleted");
      } else {
        await db("rollcalls").insert(v, ["id"]); //.onConflict("id").merge();
      }
    } catch (e) {
      log.error(e);
    }

    log.watch(ref || "vote", +d.$.Identifier, name);
    try {
      if (d["Result.For"])
        await group(
          v.id,
          "for",
          d["Result.For"][0]["Result.PoliticalGroup.List"]
        );
      if (d["Result.Against"])
        await group(
          v.id,
          "against",
          d["Result.Against"][0]["Result.PoliticalGroup.List"]
        );
      if (d["Result.Abstention"])
        await group(
          v.id,
          "abstention",
          d["Result.Abstention"][0]["Result.PoliticalGroup.List"]
        );
      // only now: the corrected members are exactly the ones the lists above do
      // not contain, and the upsert needs the rows they did insert to exist
      if (d["Intentions"]) await intention(d["Intentions"][0], +d.$.Identifier);
    } catch (e) {
      log.error(e);
    }
    return 1;
  };

  return new Promise((resolve) => {
    let xml = "";
    const fileContents = fs.createReadStream(
      folder + plenary.date + ".xml.zip"
    );
    const unzip = zlib.createGunzip();
    fileContents.pipe(unzip);
    unzip
      .on("data", (d) => {
        xml += d.toString();
      })
      .on("end", () => {
        parser.parseString(xml, async (_err, d) => {
          const r = d["PV.RollCallVoteResults"]["RollCallVote.Result"];
          let processed = 0;
          let corrected = 0;
          for (const d of r) {
            if (options.correction) {
              if (d["Intentions"]) {
                corrected += await intention(
                  d["Intentions"][0],
                  +d.$.Identifier
                );
              }
              continue;
            }
            processed += await vote(d);
          }

          resolve({ votes: r.length, added: processed, corrected: corrected });
        });
      });
  });
};

module.exports = processRollCall;
module.exports.intentionMembers = intentionMembers;
