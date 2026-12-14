// `method` says how a vote was taken. A vote with outcome LAPSED (the amendment
// was never put to the ballot — superseded or the text fell first) or WITHDRAWN
// (the group pulled its request) was never taken, so the method is a lie: 425 roll
// calls carried `RCV` with no positions, no counts and no time, because the RCV
// document only lists votes that happened.
//
// The outcome keeps the reason. `openapi/decisions.js` and `openapi/vot-xml.js`
// apply the same rule on the way in now.
const UNHELD = ["LAPSED", "WITHDRAWN"];

exports.up = async function (knex) {
  const rows = await knex("rollcalls")
    .where("method", "RCV")
    .whereIn("outcome", UNHELD)
    .update({ method: null });
  console.log(
    `rollcalls.method: ${rows} lapsed/withdrawn roll call(s) cleared`
  );
};

exports.down = function (knex) {
  return knex("rollcalls")
    .whereNull("method")
    .whereIn("outcome", UNHELD)
    .update({ method: "RCV" });
};
