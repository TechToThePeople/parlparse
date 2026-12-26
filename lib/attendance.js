const fs = require("fs");
const zlib = require("zlib");
const xml2js = require("xml2js");
const db = require("./db.js");
const { isMep, addMep } = require("./mep.js");
const log = require("./log.js");
const term = 10;
const parser = new xml2js.Parser({
  //  tagNameProcessors:[d => (d.replaceAll(".","_").toLowerCase())],
  //  attrNameProcessors:[d => (d.replaceAll(".","_").toLowerCase())]
});

//knex('coords').insert([{x: 20}, {y: 30},  {x: 10, y: 20}])
//1|status|varchar(255)|0||0
//2|mep_id|INTEGER|0||0
//3|date|date|1||0

const addParticipant = async (participant, sittingId, status) => {
  await db("attendances").insert({
    sitting_id: sittingId,
    mep_id: participant,
    status: status,
  });
};

const rmParticipants = async (sittingId) => {
  await db("attendances").where("sitting_id", sittingId).del();
};

/** An attendance row only carries the id and the name: create a placeholder
 * MEP when unknown, like the roll-call importer does for a missing PersId. */
const ensureMep = async (node) => {
  const id = Number(node && node.$ && node.$["MEP.Identifier"]);
  if (!id) return null;
  if (!isMep(id)) {
    const name = String((node && node._) || "").trim() || null;
    await addMep({ ep_id: id, vote_id: id, name });
  }
  return id;
};

const processAttendanceList = async (plenary, options) => {
  const force = options.force;
  const folder = options.folder || "./data/LP/";
  let xml = "";
  const fileContents = fs.createReadStream(folder + plenary.date + ".xml.zip");
  const unzip = zlib.createGunzip();
  fileContents.pipe(unzip);
  return new Promise(async (resolve, reject) => {
    unzip
      .on("data", (d) => {
        xml += d.toString();
      })
      .on("end", () => {
        parser.parseString(xml, async (err, d) => {
          const rcvresult = d["PV.AttendanceRegister"];
          const sitting = {
            date: rcvresult.$["Sitting.Date"],
            id: +rcvresult.$["Sitting.Identifier"],
          };
          const plenary = await db("plenaries")
            .where("date", sitting.date)
            .select("id", "date", "sitting_id")
            .first();
          if (!plenary) {
            const err = new Error("sitting without RCVs: " + sitting.date);
            console.log(err.message);
            return reject(err);
          }
          if (plenary && plenary.sitting_id) {
            if (!force) {
              const err = new Error("already processed: " + sitting.date);
              console.log(err.message);
              return reject(err);
            } else {
              console.log("already processed, process again", sitting.date);
              await rmParticipants(sitting.id);
            }
          }
          const r =
            d["PV.AttendanceRegister"]["Attendance.Participant.Name"] || [];
          const participants = [];
          for (const node of r) {
            const participant = await ensureMep(node);
            if (!participant) continue;
            participants.push(participant);
            await addParticipant(participant, sitting.id, "attended");
          }
          const e = d["PV.AttendanceRegister"]["Attendance.Excused.Name"] || [];
          const excused = [];
          for (const node of e) {
            const participant = await ensureMep(node);
            if (!participant) continue;
            excused.push(participant);
            await addParticipant(participant, sitting.id, "excused");
          }
          await db("plenaries")
            .where("id", plenary.id)
            .update({ sitting_id: sitting.id });
          console.log("done");
          return resolve({
            participant: participants.length,
            excused: excused.length,
          });
        });
      });
  });
};

module.exports = processAttendanceList;
