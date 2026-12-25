// Labels for the 19 OEIL ancestor stubs created by 20261225130000_subject_parents,
// taken from the OEIL search facets tree
// (https://oeil.europarl.europa.eu/oeil/en/search/facets, field "subject").
const LABELS = {
  1: "European citizenship",
  3: "Community policies",
  "3.10.04": "Livestock farming",
  "3.10.08": "Animal health requirements, veterinary legislation and pharmacy",
  "3.20": "Transport policy in general",
  "3.20.15": "Transport agreements and cooperation",
  "3.30": "Information and communications in general",
  "3.30.03": "Telecommunications, data transmission, telephone",
  3.45: "Enterprise policy, inter-company cooperation",
  "3.50.02": "Framework programme and research programmes",
  "4.60.04": "Consumer health",
  "4.70": "Regional policy",
  "5.10": "Economic union",
  "5.20": "Monetary union",
  6: "External relations of the Union",
  "6.40.04": "Relations with the Commonwealth of Independent States (CIS)",
  8: "State and evolution of the Union",
  "8.30": "Treaties in general",
  9: "Other topics",
};

exports.up = async function (knex) {
  for (const [code, label] of Object.entries(LABELS)) {
    await knex("subjects")
      .where({ scheme: "oeil", code })
      .whereNull("label")
      .update({ label });
  }
};

exports.down = async function (knex) {
  for (const code of Object.keys(LABELS)) {
    await knex("subjects")
      .where({ scheme: "oeil", code })
      .where("label", LABELS[code])
      .update({ label: null });
  }
};
