#!/usr/bin/env node
/* eslint-env node */
/**
 * openapi/parties.js — Seed the `parties` reference table from the site's
 * ../10/data/parties.csv, then fill the csv's empty acronym/twitter/picture
 * cells from Wikidata.
 *
 * There is no API for national parties, so the csv is the only identity source.
 * The table has no columns for the csv's qid, picture, twitter, acronym or
 * eugroup; only the party identity is imported.
 *
 * `code` is the table's UNIQUE key and the csv's `dxid` is neither unique nor
 * always present (15 empty, 7 repeated), so code is derived from country+name.
 * The csv also repeats a joint list once per European group (GroenLinks-PvdA
 * twice, for instance); parties are keyed by country+name here, so those
 * collapse into one row.
 *
 * The Wikidata pass only touches rows that already carry a `q` (a row without
 * one needs a human to say which party it is) and only fills cells that are
 * empty: P1813 short name, P2002 twitter, P154 logo on Commons. A run with
 * nothing to fill writes nothing.
 *
 * Usage:
 *   node openapi/parties.js --dry
 *   node openapi/parties.js [--file ../10/data/parties.csv] [--no-wikidata]
 */
const fs = require("fs");
const path = require("path");
const minimist = require("minimist");
const csv = require("@fast-csv/parse");
const db = require("../lib/db");

const argv = minimist(process.argv.slice(2), {
  boolean: ["dry", "help", "wikidata"],
  string: ["file"],
  default: {
    file: path.resolve(__dirname, "../../10/data/parties.csv"),
    wikidata: true,
  },
});
const TERM = 10;
const WDQS = "https://query.wikidata.org/sparql";
const UA = "mepwatch-parties/1.0 (https://mepwatch.eu; data enrichment)";

/** Wikidata label language to prefer for a country's short name. */
const LANG = {
  at: "de",
  be: "fr",
  bg: "bg",
  cy: "el",
  cz: "cs",
  de: "de",
  dk: "da",
  ee: "et",
  es: "es",
  fi: "fi",
  fr: "fr",
  gr: "el",
  hr: "hr",
  hu: "hu",
  ie: "en",
  it: "it",
  lt: "lt",
  lu: "fr",
  lv: "lv",
  nl: "nl",
  pl: "pl",
  pt: "pt",
  ro: "ro",
  se: "sv",
  si: "sl",
  sk: "sk",
};

const slug = (s) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

function readRows(file) {
  return new Promise((resolve, reject) => {
    const rows = [];
    csv
      .parseFile(file, { headers: true })
      .on("data", (r) => rows.push(r))
      .on("error", reject)
      .on("end", () => resolve(rows));
  });
}

/** csv rows → one row per (country, name), with a stable unique code. */
async function collect(file) {
  const rows = await readRows(file);
  const parties = new Map();
  for (const r of rows) {
    const name = (r.party || "").trim();
    const country = (r.country || "").trim().toLowerCase();
    if (name && country) parties.set(`${country}|${name}`, { name, country });
  }

  const codes = new Set();
  const items = [];
  for (const p of parties.values()) {
    const base = `${p.country}-${slug(p.name)}`;
    let code = base;
    for (let n = 2; codes.has(code); n++) code = `${base}-${n}`;
    codes.add(code);
    items.push({ ...p, code, term: TERM });
  }
  return items;
}

/** One CSV record → its fields, so a quoted "Venstre, Danmarks Liberale Parti"
 *  is not cut in half. */
function splitRecord(line) {
  const out = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (line[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      out.push(field);
      field = "";
    } else field += c;
  }
  out.push(field);
  return out;
}

const quote = (v) => (/[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** Party names vary in case, accents and punctuation between the csv and
 *  Wikidata labels; compare them without. A row whose label shares no
 *  distinctive word with the party name is a wrong qid (Motoristé sobě once
 *  pointed at Přísaha) and is left alone. */
const STOP = new Set(
  "party partito partij partei partid stranka strana democratic democratique demokratische social socialist socialistische movement alliance union the and for".split(
    " "
  )
);
const tokens = (s, keepCommon = false) =>
  new Set(
    s
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 4 && (keepCommon || !STOP.has(t)))
  );
/** Names like "Democratic Party" are all common words: when the strict tokens
 *  are empty, compare on those words too instead of never matching. */
const sameParty = (labels, name) => {
  const strict = tokens(name);
  const want = strict.size ? strict : tokens(name, true);
  const words = (l) => tokens(l, !strict.size);
  return labels.some((l) => [...words(l)].some((t) => want.has(t)));
};

/** Wikidata values per QID: { acronym, twitter, picture }. */
async function wikidata(qids) {
  const found = new Map();
  for (let i = 0; i < qids.length; i += 50) {
    const batch = qids.slice(i, i + 50);
    const query = `SELECT ?p ?short ?shortLang ?tw ?logo ?label WHERE {
      VALUES ?p { ${batch.map((q) => `wd:${q}`).join(" ")} }
      OPTIONAL { ?p wdt:P1813 ?short . BIND(LANG(?short) AS ?shortLang) }
      OPTIONAL { ?p wdt:P2002 ?tw }
      OPTIONAL { ?p wdt:P154 ?logo }
      OPTIONAL { ?p rdfs:label ?label }
    }`;
    const res = await fetch(WDQS, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/sparql-results+json",
        "User-Agent": UA,
      },
      body: new URLSearchParams({ query }).toString(),
    });
    if (!res.ok)
      throw new Error(`wikidata ${res.status} ${res.statusText} (batch ${i})`);
    const { results } = await res.json();
    for (const b of results.bindings) {
      const qid = b.p.value.split("/").pop();
      const m = found.get(qid) || { shorts: [], labels: [] };
      if (b.short)
        m.shorts.push({ lang: b.shortLang.value, value: b.short.value });
      if (b.tw) m.twitter = b.tw.value;
      if (b.logo && !m.logo) m.logo = b.logo.value;
      if (b.label) m.labels.push(b.label.value);
      found.set(qid, m);
    }
  }
  return found;
}

/** Special:FilePath redirects to the file itself; store where it lands. The
 *  redirect appends utm_* parameters, and a slow CDN must not abort the run. */
async function resolveLogo(url) {
  if (!url) return "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, {
        redirect: "follow",
        headers: { "User-Agent": UA },
      });
      if (!res.ok) continue;
      const u = new URL(res.url);
      u.search = "";
      return u.toString();
    } catch {
      if (attempt === 2) return "";
    }
  }
  return "";
}

/** Fill the empty cells of the csv rows that have a qid; returns the new text. */
async function enrich(text) {
  const lines = text.split("\n");
  const head = splitRecord(lines[0]);
  const col = (name) => head.indexOf(name);
  const at = {
    party: col("party"),
    country: col("country"),
    q: col("q"),
    acronym: col("acronym"),
    twitter: col("twitter"),
    picture: col("picture"),
  };

  const rows = lines.map((line, i) => (i ? splitRecord(line) : null));
  const todo = rows
    .map((f, i) => ({ i, f }))
    .filter(
      (r) =>
        r.f &&
        r.f.length === head.length &&
        /^Q\d+$/.test(r.f[at.q]) &&
        (!r.f[at.acronym] || !r.f[at.twitter] || !r.f[at.picture])
    );
  if (!todo.length) return { text, filled: {} };

  const qids = [...new Set(todo.map((r) => r.f[at.q]))];
  const found = await wikidata(qids);
  const filled = { acronym: 0, twitter: 0, picture: 0 };
  const unverified = [];
  let noLogo = 0;

  for (const { i, f } of todo) {
    const m = found.get(f[at.q]);
    if (!m) continue;
    // a wrong qid (Motoristé sobě pointed at Přísaha) would fill the row with
    // another party's name and logo: warn, and fill nothing
    if (!sameParty(m.labels, f[at.party])) {
      unverified.push(`${f[at.party]} (${f[at.q]})`);
      continue;
    }
    const country = f[at.country].toLowerCase();
    // "de-at" on the ÖVP: compare the base language only
    const want = LANG[country];
    const short =
      (
        m.shorts.find((s) => want && s.lang.split("-")[0] === want) ||
        m.shorts.find((s) => s.lang === "en") ||
        m.shorts[0] ||
        {}
      ).value || "";

    if (!f[at.acronym] && short) {
      f[at.acronym] = short;
      filled.acronym++;
    }
    if (!f[at.twitter] && m.twitter) {
      f[at.twitter] = m.twitter;
      filled.twitter++;
    }
    if (!f[at.picture] && m.logo) {
      const url = await resolveLogo(m.logo);
      if (url) {
        f[at.picture] = url;
        filled.picture++;
      } else noLogo++;
    }
    lines[i] = f.map(quote).join(",");
  }
  return { text: lines.join("\n"), filled, noLogo, unverified };
}

/** One transaction: 219 separate commits take 5 s, this takes 0.2 s. A busy
 *  database (the site's astro builds read it) is retried, not fatal. */
async function upsert(items) {
  for (let attempt = 1; ; attempt++) {
    try {
      await db.transaction(async (trx) => {
        for (const item of items)
          await trx("parties").insert(item).onConflict("code").merge();
      });
      return;
    } catch (e) {
      if (!/SQLITE_BUSY/.test(e.message) || attempt === 3) throw e;
      // sqlite stays inside the transaction when its COMMIT is refused
      try {
        await db.raw("ROLLBACK");
      } catch {}
      console.warn(`parties: database busy, retry ${attempt}/3`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

async function main() {
  if (argv.help) {
    console.log(
      "usage: node openapi/parties.js [--dry] [--no-wikidata] [--file ../10/data/parties.csv]"
    );
    return;
  }
  const items = await collect(argv.file);
  if (!items.length) throw new Error(`no parties in ${argv.file}`);

  if (argv.dry) {
    console.log(`dry: would upsert ${items.length} parties from ${argv.file}`);
    console.log("  sample:", items.slice(0, 3));
  } else {
    // the site's astro builds read this database: wait for their read lock
    // (COMMIT fails with SQLITE_BUSY at once otherwise)
    await db.raw("PRAGMA busy_timeout = 10000");
    await upsert(items);
    const [{ n }] = await db("parties").count({ n: "*" });
    console.log(`parties: ${items.length} from ${argv.file} (table now ${n})`);
  }

  if (!argv.wikidata) return { parties: items.length, written: 0 };

  const out = await enrich(fs.readFileSync(argv.file, "utf8"));
  if (out.unverified?.length)
    console.warn(
      `wikidata: ${out.unverified.length} row(s) skipped, the qid's label does not match the party: ` +
        out.unverified.join("; ")
    );
  const { acronym = 0, twitter = 0, picture = 0 } = out.filled || {};
  if (!acronym && !twitter && !picture) {
    console.log("wikidata: nothing to fill");
    return { parties: items.length, filled: out.filled };
  }
  console.log(
    `wikidata: filled acronym ${acronym}, twitter ${twitter}, picture ${picture}` +
      (out.noLogo ? ` (${out.noLogo} logo url(s) did not resolve)` : "")
  );
  if (!argv.dry) fs.writeFileSync(argv.file, out.text);
  else console.log(`dry: would rewrite ${argv.file}`);
  return { parties: items.length, filled: out.filled };
}

async function run(options = {}) {
  Object.assign(argv, options);
  return main();
}

module.exports = { run, main, argv, splitRecord, enrich };

if (require.main === module) {
  run()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("❌", err.message);
      process.exit(1);
    });
}
