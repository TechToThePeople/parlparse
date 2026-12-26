#!/usr/bin/env node
/* eslint-env node */
/**
 * ai/amendments.js — fill `rollcall_texts` for amendments, from the amendment
 * documents the EP publishes on doceo.
 *
 * The OpenAPI does not publish amendments (`/documents/…-AM-4` is a 404, there is
 * no amendment work type) and the per-amendment URLs on doceo are 404 as well.
 * What exists is the report's page, which lists the amendments **grouped in
 * ranges**:
 *
 *   /doceo/document/A-10-2026-0271-AM-333-334_EN.docx
 *
 * Each of those contains the amendments as blocks:
 *
 *   <Amend>…<NumAm>333</NumAm>
 *   <Article>Article 5 – paragraph 1 a (new)</Article>
 *   | Text proposed by the Commission | Amendment |
 *   |                                 | ***Under no circumstances shall …*** |
 *   </Amend>
 *
 * doceo is behind the WAF, so this uses the browser helper and its binary
 * download; the markdown of each range is cached under data/content/amendments/.
 *
 * Usage:
 *   node ai/amendments.js --dry --ref A10-0271/2026   # what it would write
 *   node ai/amendments.js --ref A10-0271/2026         # one report
 *   node ai/amendments.js                             # every report with votes
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const minimist = require("minimist");
const db = require("../lib/db");
const { toRules } = require("../lib/markdown");
const { isDocumentRef } = require("../lib/refs");
const { clause } = require("../lib/dates");
const { apiFetch } = require("../openapi/lib");

const ROOT = path.resolve(__dirname, "..");
const AMEND_DIR = path.join(ROOT, "data", "content", "amendments");
const TMP_DIR = path.join(ROOT, "data", "tmp");
const DOCEO = "https://www.europarl.europa.eu/doceo/document";
// the open data host: the amendment lists live here, not behind the WAF
// the files themselves are served from redmapl3: data.europarl.europa.eu answers
// 302 to curl but 500 to node's fetch, so the media host is used directly
const MEDIA = "https://redmapl3.europarl.europa.eu/RedmapFront/media";
// the container depends on the document: reports live in reds_iPlRp_Amd, motions
// in reds_iPlRe_Amd. The identifier and the file name are the same in each.
const DIST_AMEND = [
  "reds_iPlRp_Amd",
  "reds_iPlRe_Amd",
  "reds_iPlRc_Amd",
  "reds_iCmDoc_Amd",
];

/** One file from the open data host; no browser, a browser-ish Accept. */
async function download(url) {
  try {
    const res = await fetch(url, {
      headers: {
        Accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(120000),
    });
    return { status: res.status, buffer: Buffer.from(await res.arrayBuffer()) };
  } catch {
    return { status: 0, buffer: null };
  }
}

const argv = minimist(process.argv.slice(2), {
  boolean: ["dry", "force", "authors", "redline", "help"],
  string: ["ref"],
  alias: { h: "help", n: "limit" },
});

if (argv.help) {
  console.log(`
Usage: node ai/amendments.js [options]

  --ref <ref>  only that report (e.g. A10-0271/2026)
  --limit, -n  stop after N reports
  --dry        show what would be written
  --force      ignore the saved markdown and fetch the documents again
  --authors    only fill tabled_by from the cached amendment author lists
  --redline    rebuild amendment text from cached markdown with *** and <strike>
  --help, -h
`);
  process.exit(0);
}

/** A10-0271/2026 → A-10-2026-0271; /REV suffixes are not part of the ELI id */
function eliId(reference) {
  const m = String(reference)
    .replace(/\/REV\d+$/, "")
    .match(/^(RC-)?([ABC])(\d+)-(\d+)\/(\d{4})$/);
  if (!m) return null;
  return m[1]
    ? `RC-${m[3]}-${m[5]}-${m[4]}`
    : `${m[2]}-${m[3]}-${m[5]}-${m[4]}`;
}

/**
 * The amendments a vote is about. Names look like "Article 5, § 1, point a – 135",
 * "… - Am 337S", "… - Am 338S= 352S=", "Article 26 – 255-261 263-264" (a block
 * vote) and "Am 9/2" (a split part). Numbers can carry a suffix letter, so the
 * key is "355D", with the plain number as a fallback.
 */
function amendmentKeys(vote) {
  // the VOT XML gives the authoritative list ("4= 7=", "274D", "9-14", "1/REV")
  const column = String(vote.amendment_number || "");
  if (column) {
    const keys = [];
    for (const token of column.split(/[\s,]+/).filter(Boolean)) {
      const range = token.match(/^(\d{1,3})-(\d{1,3})$/);
      if (range) {
        // "1-18" is amendments 1 to 18, all of them voted in one go
        const [from, to] = [Number(range[1]), Number(range[2])];
        if (to >= from && to - from < 60)
          for (let n = from; n <= to; n++) keys.push(String(n));
        continue;
      }
      const number = token.match(/^(\d{1,3})([A-Z]*)/);
      if (number) keys.push(number[1] + number[2]);
    }
    if (keys.length) return keys;
  }

  // otherwise the name, whose suffix is unreliable (S where the XML says D)
  const name = String(vote.name || "");
  // everything after the last separator is the amendment reference
  // "Am 20/1" is amendment 20, second part: the part is not an amendment number
  const tail = (name.split(/\s[–-]\s|\bAm\b/i).pop() || "").replace(
    /\/\d+\s*$/,
    ""
  );
  const named = [...tail.matchAll(/(\d{1,3})([A-Z]*)/g)].map(
    (m) => m[1] + m[2]
  );
  if (named.length) return named;
  const fromDocRef = String(vote.doc_ref || "").match(/-AM-(\d+)/);
  return fromDocRef ? [fromDocRef[1]] : [];
}

/** The PDF of a range document, from the name of the file we parsed. */
const rangePdf = (name) =>
  `${DOCEO}/${String(name).replace(/_EN\.(docx|pdf)$/i, "_EN.pdf")}`;

/** data/content/oeil/<ref>.md — the report as markitdown saved it */
const OEIL_DIR = path.join(ROOT, "data", "content", "oeil");
const reportMarkdown = (reference) =>
  path.join(OEIL_DIR, String(reference).replace(/\//g, "_") + ".md");

const stats = {
  reports: 0,
  ranges: 0,
  amendments: 0,
  written: 0,
  missing: 0,
  parked: 0,
  failed: 0,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// a vote is retried this many times, then parked for a human
const MAX_ATTEMPTS = 3;

/** The AM-<from>-<to> documents linked from a report's doceo page. */
/** The range documents already saved for this report. */
function cachedDocuments(eli) {
  if (!fs.existsSync(AMEND_DIR)) return [];
  const prefix = `${eli}-AM-`;
  return fs
    .readdirSync(AMEND_DIR)
    .filter((f) => f.startsWith(prefix) && f.endsWith(".md"))
    .sort()
    .map((f) => ({ name: f.slice(0, -3), cached: true }));
}

/** null when the WAF kept answering, an empty list when nothing is published. */
/**
 * The AMENDMENT_LIST documents of a year, cached for the run: the API publishes
 * every range (`A-10-2026-0271-AM-340-346`, AMENDMENT_LIST) with a DOCX in
 * `distribution/reds_iPlRp_Amd/`, so neither the doceo page nor the browser is
 * needed to find them.
 */
const yearLists = new Map();

async function amendmentList(year) {
  if (yearLists.has(year)) return yearLists.get(year);
  // asked again on every run: the disk file used to be the answer for good, so a
  // range published after it was written stayed invisible (am 261 of
  // A10-0272/2025, voted three weeks after AM-259-260 had been saved). It is now
  // only what comes back when the API cannot be reached.
  const cache = path.join(AMEND_DIR, `list-${year}.json`);
  const ids = [];
  try {
    for (let offset = 0; ; offset += 500) {
      const json = await apiFetch("/documents", {
        "work-type": "AMENDMENT_LIST",
        year,
        limit: 500,
        offset,
      });
      const batch = (json && json.data) || [];
      for (const doc of batch) if (doc.identifier) ids.push(doc.identifier);
      if (batch.length < 500) break;
    }
  } catch (e) {
    // a cached list is better than none
    let cached = [];
    try {
      cached = JSON.parse(fs.readFileSync(cache, "utf8"));
    } catch {
      cached = [];
    }
    if (!cached.length) throw e;
    console.warn(
      `   ⚠️  ${year}: list unavailable (${e.message}), using the cache`
    );
    yearLists.set(year, cached);
    return cached;
  }
  if (!ids.length)
    throw new Error(`${year}: the API returned no amendment list`);
  console.log(`   📚 ${year}: ${ids.length} amendment list(s)`);
  fs.mkdirSync(AMEND_DIR, { recursive: true });
  fs.writeFileSync(cache, JSON.stringify(ids));
  yearLists.set(year, ids);
  return ids;
}

/** The range documents of one report, from the API's list. */
async function amendmentDocuments(eli) {
  const year = String(eli).match(/-(\d{4})-/);
  if (!year) return [];
  const ids = await amendmentList(year[1]);
  const prefix = `${eli}-AM-`;
  return ids
    .filter((id) => id.startsWith(prefix))
    .sort()
    .map((id) => ({
      // the cache file's name, not the download URL's: the markdown on disk is
      // keyed on this and the files already saved before this fix use _EN
      name: `${id}_EN.docx`,
      urls: DIST_AMEND.map((dir) => `${MEDIA}/${dir}/${id}/${id}_en.docx`),
    }));
}

/** Remove markdown formatting except tracked-change `***…***` spans. */
function keepTracked(cell) {
  const cleaned = String(cell || "")
    .replace(/\[\[?\d+\]\]\(#[^)]*\)/g, "")
    .replace(/<[^>]+>/g, " ");
  return cleaned
    .split(/(\*\*\*[\s\S]*?\*\*\*)/g)
    .map((part) =>
      part.startsWith("***")
        ? part.replace(/\s+/g, " ")
        : part.replace(/\*{2,}/g, "").replace(/\s+/g, " ")
    )
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

const cleanPlain = (cell) =>
  keepTracked(cell).replace(/\*+/g, "").replace(/\s+/g, " ").trim();

const tokenize = (text) =>
  String(text || "").match(
    /\s+|[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*|[^\s\p{L}\p{N}]/gu
  ) || [];

/** Word-level diff → text with deletions <strike> and insertions ***. */
function redline(oldCell, newCell) {
  const a = cleanPlain(oldCell);
  const b = cleanPlain(newCell);
  if (!a && !b) return "";
  if (!a) return `***${b}***`;
  if (!b) return `<strike>${a}</strike>`;
  if (a === b) return b;
  const ta = tokenize(a);
  const tb = tokenize(b);
  let start = 0;
  while (start < ta.length && start < tb.length && ta[start] === tb[start])
    start++;
  let endA = ta.length;
  let endB = tb.length;
  while (endA > start && endB > start && ta[endA - 1] === tb[endB - 1]) {
    endA--;
    endB--;
  }
  const ma = ta.slice(start, endA);
  const mb = tb.slice(start, endB);
  const ops = [];
  const push = (type, text) => {
    if (!text) return;
    const last = ops[ops.length - 1];
    if (last && last.type === type) last.text += text;
    else ops.push({ type, text });
  };
  for (let i = 0; i < start; i++) push("eq", ta[i]);
  if (ma.length * mb.length <= 1000000) {
    const n = ma.length;
    const m = mb.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        dp[i][j] =
          ma[i] === mb[j]
            ? 1 + dp[i + 1][j + 1]
            : Math.max(dp[i + 1][j], dp[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (ma[i] === mb[j]) {
        push("eq", ma[i]);
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        push("del", ma[i++]);
      } else {
        push("ins", mb[j++]);
      }
    }
    while (i < n) push("del", ma[i++]);
    while (j < m) push("ins", mb[j++]);
  } else {
    if (ma.length) push("del", ma.join(""));
    if (mb.length) push("ins", mb.join(""));
  }
  for (let i = endA; i < ta.length; i++) push("eq", ta[i]);
  let out = "";
  for (const op of ops) {
    if (op.type === "eq") {
      out += op.text;
      continue;
    }
    const m = op.text.match(/^(\s*)([\s\S]*?)(\s*)$/);
    if (!m || !m[2]) {
      out += op.text;
    } else if (op.type === "del") {
      out += `${m[1]}<strike>${m[2]}</strike>${m[3]}`;
    } else {
      out += `${m[1]}***${m[2]}***${m[3]}`;
    }
  }
  let text = out.replace(/\s+/g, " ").trim();
  // merge adjacent marked spans separated only by a space (the diff can split
  // "Takes note of" into "Takes" + space + "note of" when the space matched)
  let prev;
  do {
    prev = text;
    text = text
      .replace(
        /\*\*\*([\s\S]*?)\*\*\*(\s+)\*\*\*([\s\S]*?)\*\*\*/g,
        "***$1$2$3***"
      )
      .replace(
        /<strike>([\s\S]*?)<\/strike>(\s+)<strike>([\s\S]*?)<\/strike>/g,
        "<strike>$1$2$3</strike>"
      );
  } while (text !== prev);
  return text;
}

function amendmentText(block) {
  const { rows, twoColumns } = tableRows(block);
  if (twoColumns) {
    const out = [];
    for (const { cells } of rows) {
      if (cells.length < 2) {
        const text = keepTracked(cells[0]);
        if (text && !/^_+$/.test(text)) out.push(text);
        continue;
      }
      const text = redline(cells[0], cells[cells.length - 1]);
      if (text && !/^_+$/.test(text)) out.push(text);
    }
    return out.join(" ").replace(/\s+/g, " ").trim();
  }

  const lines = block.split("\n");
  const separator = lines.findIndex((l) => /^\|?[\s|:-]*-{3,}/.test(l));
  const header = lines.findIndex(
    (l) => /Text proposed by the Commission/i.test(l) && l.includes("|")
  );
  const start = separator >= 0 ? separator + 1 : header + 1;
  const cells = [];
  for (const line of lines.slice(start)) {
    if (line.includes("</Amend>")) break;
    if (!line.trim().startsWith("|")) continue;
    const parts = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim())
      .filter((c) => c && !/^-+$/.test(c));
    if (!parts.length) continue;
    if (
      parts.every((c) =>
        /^(amendment|text proposed by the (commission|council)|(joint )?motion for a resolution|proposal for (a )?(regulation|directive|decision)|council position)$/i.test(
          c.replace(/\*+/g, "").trim()
        )
      )
    )
      continue;
    const text = keepTracked(parts.at(-1));
    if (text && !/^_+$/.test(text)) cells.push(text);
  }
  return cells.join(" ").replace(/\s+/g, " ").trim();
}

/** What the amendment targets: <Article> when wrapped, else the line above the table. */
function amendmentTarget(block) {
  const article = block.match(/<Article>([^<]*)<\/Article>/);
  if (article) return article[1].trim();
  const lines = block.split("\n").map((l) => l.trim());
  const table = lines.findIndex((l) => l.startsWith("|"));
  const before = (table >= 0 ? lines.slice(0, table) : lines).filter(
    (l) =>
      l &&
      !l.startsWith("<") &&
      !/^_+$/.test(l) &&
      !/^Amendment\s+\d+$/i.test(l) &&
      !/^(Proposal for a regulation|Report|MOTION|Proposition)/i.test(l)
  );
  return before.length ? before[before.length - 1] : null;
}

/**
 * A provisional-agreement amendment is the whole amended text, not a table:
 * "AMENDMENTS BY THE EUROPEAN PARLIAMENT … to the Commission proposal" followed
 * by the consolidated regulation. Keep the opening of it rather than nothing.
 */
function wholeTextAmendment(block) {
  const start = block.search(/AMENDMENTS BY THE EUROPEAN PARLIAMENT/i);
  if (start < 0) return "";
  const text = block
    .slice(start)
    .split("\n")
    .filter(
      (l) => l.trim() && !/^\s*<[^>]+>\s*$/.test(l) && !/^-{5,}\s*$/.test(l)
    )
    .join(" ")
    .replace(/\[\[?\d+\]\]?\(#[^)]*\)/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\*{2,}/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // a whole regulation is long: the opening is what a reader can use
  return text.length > 200 ? text.slice(0, 2500) : "";
}

/**
 * One range document → Map(number -> {article, text}). Two layouts exist:
 * the per-amendment documents wrap each block in <Amend>…<NumAm>N</NumAm>, the
 * big "AMENDMENTS 001-332" ones just head each block with "Amendment 1".
 */
const GROUP_ORDER = [
  "The Left",
  "Greens/EFA",
  "S&D",
  "Renew",
  "EPP",
  "ECR",
  "Patriots",
  "ESN",
  "NA",
];

const GROUP_ALIAS = {
  "GUE/NGL": "The Left",
  "Verts/ALE": "Greens/EFA",
  PPE: "EPP",
  PfE: "Patriots",
  PATRIOTS: "Patriots",
  NI: "NA",
};

const canonicalGroup = (group) => GROUP_ALIAS[group] || group;

/** Names in <RepeatBlock-By> blocks: <Members>a, b, c</Members>. */
function amendmentAuthors(block) {
  const names = [];
  for (const m of block.matchAll(/<Members>([\s\S]*?)<\/Members>/g)) {
    for (const name of m[1].split(",")) {
      const n = name.trim();
      if (n && !names.includes(n)) names.push(n);
    }
  }
  return names;
}

const nameKey = (value) =>
  String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Name -> canonical group for the MEPs whose names resolve unambiguously. */
function buildGroupLookup(rows) {
  const map = new Map();
  for (const row of rows) {
    const group = canonicalGroup(row.eugroup);
    if (!GROUP_ORDER.includes(group)) continue;
    const keys = new Set();
    if (row.first_name || row.last_name) {
      keys.add(nameKey(`${row.first_name || ""} ${row.last_name || ""}`));
      keys.add(nameKey(`${row.last_name || ""} ${row.first_name || ""}`));
    }
    if (row.name) keys.add(nameKey(row.name));
    for (const key of keys) {
      if (!key) continue;
      if (!map.has(key)) map.set(key, group);
      else if (map.get(key) !== group) map.set(key, null); // ambiguous
    }
  }
  return map;
}

function groupsForAuthors(names, lookup) {
  const counts = new Map();
  for (const name of names) {
    const group = lookup.get(nameKey(name));
    if (!group) continue;
    counts.set(group, (counts.get(group) || 0) + 1);
  }
  return GROUP_ORDER.filter((group) => counts.has(group));
}

const stripCellLabel = (cell) =>
  String(cell || "")
    .replace(/\*+/g, "")
    .replace(/_+/g, "")
    .trim();

const LABEL_CELL = /^(amendment|text proposed by (the )?(commission|council)|(joint )?motion for a resolution|proposal for (a )?(regulation|directive|decision)|council position|report|recommendation|opinion)$/i;

/** Table rows of an amendment block, without separators or column headers. */
function tableRows(block) {
  const rows = [];
  let header = null;
  for (const line of block.split("\n")) {
    if (!line.trim().startsWith("|")) continue;
    if (/^\s*\|?[\s|:-]*-{3,}/.test(line)) continue;
    const cells = line
      .trim()
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim());
    if (!cells.some(Boolean)) continue;
    const labels = cells.map(stripCellLabel);
    if (
      !header &&
      cells.length >= 2 &&
      labels.some((c) => /^amendment$/i.test(c))
    ) {
      header = cells;
      continue;
    }
    if (labels.every((c) => !c || LABEL_CELL.test(c))) continue;
    rows.push({ cells, labels });
  }
  return { rows, twoColumns: Boolean(header) };
}

function parseAmendmentDocument(markdown) {
  const amendments = new Map();

  for (const block of markdown.split(/<Amend>/).slice(1)) {
    const num = block.match(/<NumAm>(\d+)<\/NumAm>/);
    if (!num) continue;
    const text = amendmentText(block) || wholeTextAmendment(block);
    if (!text) continue;
    amendments.set(Number(num[1]), {
      article: amendmentTarget(block),
      text,
      authors: amendmentAuthors(block),
    });
  }

  const parts = markdown.split(/^Amendment\s+(\d+)\s*$/m);
  for (let i = 1; i < parts.length; i += 2) {
    const n = Number(parts[i]);
    if (amendments.has(n)) continue;
    const block = parts[i + 1] || "";
    const text = amendmentText(block) || wholeTextAmendment(block);
    if (!text) continue;
    amendments.set(n, {
      article: amendmentTarget(block),
      text,
      authors: amendmentAuthors(block),
    });
  }
  return amendments;
}

/** Download (or reuse) the markdown of one range document. */
async function rangeMarkdown(doc) {
  fs.mkdirSync(AMEND_DIR, { recursive: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });
  // the name keeps the extension: a pdf and a docx of one range used to share
  // a cache file, so a stale pdf parse hid the docx
  const cache = path.join(AMEND_DIR, `${doc.name}.md`);
  if (fs.existsSync(cache) && !argv.force)
    return fs.readFileSync(cache, "utf8");
  if (doc.cached) throw new Error(`no cached markdown for ${doc.name}`);

  const binary = path.join(
    TMP_DIR,
    String(doc.url).split("/").pop() || "am.doc"
  );
  let res = { status: 0, buffer: null };
  for (const url of doc.urls || [doc.url]) {
    res = await download(url);
    if (res.buffer && res.status === 200) break;
  }
  if ((!res.buffer || res.status !== 200) && doc.name) {
    // the container can change (reds_iPlRp_Amd, reds_iCmDoc_Amd): ask the
    // document itself where its DOCX is
    const id = String(doc.name).replace(/_en\.docx$/, "");
    const json = await apiFetch(`/documents/${id}`).catch(() => null);
    const record = json && (json.data || [json])[0];
    for (const expression of (record && record.is_realized_by) || []) {
      if (!String(expression.id || "").endsWith("/en")) continue;
      for (const m of expression.is_embodied_by || []) {
        if (!/docx$/i.test(m.is_exemplified_by || "")) continue;
        res = await download(
          `${MEDIA}/${String(m.is_exemplified_by).replace(
            /^distribution\//,
            ""
          )}`
        );
        if (res.buffer && res.status === 200) break;
      }
    }
  }
  if (res.status !== 200 || !res.buffer)
    throw new Error(`HTTP ${res.status} for ${doc.name}`);
  fs.writeFileSync(binary, res.buffer);

  const md = spawnSync("markitdown", [binary], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (md.status !== 0 || !md.stdout || !md.stdout.trim())
    throw new Error(`markitdown failed for ${doc.name}`);
  fs.writeFileSync(cache, md.stdout);
  stats.ranges++;
  return md.stdout;
}

async function processReport(reference, votes) {
  const eli = eliId(reference);
  if (!eli) return;
  const index = new Map();

  // 1. the amendments tabled in plenary are published as range documents, and
  //    they carry the numbering the vote names use ("Après le § 64 - Am 25")
  // the ranges on disk are a cache of the API's list, not a substitute for it:
  // using them alone is why a range published after the first download of a
  // report was never fetched
  const cached = argv.force ? [] : cachedDocuments(eli);
  let list = [];
  try {
    list = await amendmentDocuments(eli);
  } catch (e) {
    if (!cached.length) throw e;
    console.warn(
      `   ⚠️  ${reference}: ${e.message}, using ${cached.length} range(s) on disk`
    );
    list = cached;
  }
  const known = new Set(list.map((d) => d.name.toLowerCase()));
  for (const doc of cached)
    if (!known.has(doc.name.toLowerCase())) list.push(doc);
  if (list.length)
    console.log(`   📑 ${reference}: ${list.length} amendment document(s)`);
  for (const doc of list) {
    try {
      const amendments = parseAmendmentDocument(await rangeMarkdown(doc));
      const url = rangePdf(doc.name);
      for (const [n, a] of amendments)
        if (!index.has(n)) index.set(n, { ...a, url });
      await sleep(300);
    } catch (e) {
      console.warn(`   ⚠️  ${doc.name}: ${e.message}`);
      stats.failed++;
    }
  }

  // 2. the report's own document: the committee amendments, numbered 1..N in their
  //    own sequence — only the numbers the tabled amendments do not cover
  const local = reportMarkdown(reference);
  if (fs.existsSync(local)) {
    const fromReport = parseAmendmentDocument(fs.readFileSync(local, "utf8"));
    const stored = await db("reports")
      .where("reference", reference)
      .first("url");
    const url = stored && stored.url ? stored.url : `${DOCEO}/${eli}_EN.html`;
    let added = 0;
    for (const [n, a] of fromReport)
      if (!index.has(n)) {
        index.set(n, { ...a, url });
        added++;
      }
    if (added)
      console.log(`   📄 ${reference}: ${added} only in the report itself`);
  }

  if (!index.size) {
    console.log(`   ⚠️  ${reference}: no amendment document published`);
    if (!argv.dry)
      await db("rollcalls")
        .whereIn(
          "id",
          votes.map((v) => v.id)
        )
        .update({ amendment_status: "unavailable" });
    stats.parked += votes.length;
    return;
  }
  stats.amendments += index.size;

  for (const vote of votes) {
    const keys = amendmentKeys(vote);
    // all of them, or nothing: a block vote carries several amendments
    // the index is keyed by number; the names may add a suffix ("355D")
    const found = keys.map(
      (k) => index.get(Number(k)) || index.get(Number(k.replace(/[A-Z]+$/, "")))
    );
    if (!keys.length || found.some((f) => !f || !f.text)) {
      stats.missing++;
      if (!argv.dry)
        await db("rollcalls")
          .where("id", vote.id)
          .increment("amendment_attempts", 1);
      if (stats.missing <= 10)
        console.log(
          `   · ${vote.id} "${(vote.name || "").slice(0, 60)}" keys ${
            keys.join("+") || "(none)"
          } not in the ${index.size} amendments found`
        );
      continue;
    }
    // a block vote can carry dozens of amendments: keep the page readable, the
    // text stays verbatim up to the cut
    let text = toRules(found.map((f) => f.text).join(" / "));
    if (text.length > 4000)
      text = text.slice(0, text.lastIndexOf(" ", 4000)) + " …";
    const section =
      found
        .map((f) => f.article)
        .filter(Boolean)
        .join(" | ") || null;
    if (argv.dry) {
      console.log(
        `   ${vote.id} Am ${keys.join("+")} (${section || "?"}) → "${text.slice(
          0,
          70
        )}…"`
      );
      stats.written++;
      continue;
    }
    await db("rollcall_texts")
      .insert({
        rollcall: vote.id,
        section,
        part: null,
        text,
        kind: "amendment",
        source: "doceo",
        source_url: found[0].url || null,
        chars: text.length,
        updated_at: new Date().toISOString(),
      })
      .onConflict("rollcall")
      .merge();
    stats.written++;
  }
}

/**
 * Fill `rollcalls.tabled_by` for amendments authored by "Members": the VOT XML
 * only says Members, while the cached amendment documents carry the individual
 * author names; resolve them to their MEP group and keep the distinct groups in
 * display order. `requested_by` is left alone (the remark names only Members).
 */
async function syncAmendmentAuthors(options = {}) {
  const dry = options.dry !== undefined ? options.dry : argv.dry;
  const ref = options.ref !== undefined ? options.ref : argv.ref;
  const dayFilter = clause("r.date", options.dates || argv.dates);
  const rows = await db.raw(
    `SELECT r.id, r.ref, r.name, r.doc_ref, r.amendment_number,
            r.requested_by, r.tabled_by
       FROM rollcalls r
      WHERE (r.requested_by LIKE '%Members%' OR r.tabled_by LIKE '%Members%')
        AND (r.tabled_by IS NULL OR r.tabled_by = '')
        ${ref ? "AND r.ref = ?" : ""}
        ${dayFilter.sql}
      ORDER BY r.date DESC, r.id DESC`,
    [...(ref ? [ref] : []), ...dayFilter.bindings]
  );
  if (!rows.length) return { checked: 0, updated: 0 };

  const lookup = buildGroupLookup(
    await db("meps").select(
      "ep_id",
      "first_name",
      "last_name",
      "name",
      "party",
      "eugroup"
    )
  );
  const byRef = new Map();
  for (const row of rows) {
    if (!isDocumentRef(row.ref || row.doc_ref)) continue;
    if (!byRef.has(row.ref)) byRef.set(row.ref, []);
    byRef.get(row.ref).push(row);
  }

  let updated = 0;
  let checked = 0;
  for (const [reference, votes] of byRef) {
    const eli = eliId(reference);
    if (!eli) continue;
    const index = new Map();
    const docs = cachedDocuments(eli);
    for (const doc of docs) {
      try {
        const amendments = parseAmendmentDocument(
          fs.readFileSync(path.join(AMEND_DIR, `${doc.name}.md`), "utf8")
        );
        for (const [n, a] of amendments)
          if (!index.has(n) && a.authors && a.authors.length) index.set(n, a);
      } catch {
        // unreadable cache: leave the row alone
      }
    }
    const local = reportMarkdown(reference);
    if (fs.existsSync(local)) {
      for (const [n, a] of parseAmendmentDocument(
        fs.readFileSync(local, "utf8")
      ))
        if (!index.has(n) && a.authors && a.authors.length) index.set(n, a);
    }
    if (!index.size) continue;

    for (const vote of votes) {
      checked++;
      const keys = amendmentKeys(vote);
      const found = keys
        .map(
          (k) =>
            index.get(Number(String(k).replace(/[A-Z]+$/, ""))) ||
            index.get(Number(k))
        )
        .filter(Boolean);
      if (!found.length) continue;
      const names = [...new Set(found.flatMap((a) => a.authors || []))];
      const groups = groupsForAuthors(names, lookup);
      if (!groups.length) continue;
      const value = groups.join(", ").slice(0, 255);
      if (dry) {
        console.log(`   ${vote.id} Am ${keys.join("+")}: ${value}`);
      } else {
        await db("rollcalls").where("id", vote.id).update({ tabled_by: value });
      }
      updated++;
    }
  }
  return { checked, updated };
}

/**
 * Rebuild `rollcall_texts.text` for existing amendments from the cached
 * markdown, so tracked insertions (***) and deletions (<strike>) are in the
 * stored wording.
 */
async function syncAmendmentText(options = {}) {
  const dry = options.dry !== undefined ? options.dry : argv.dry;
  const ref = options.ref !== undefined ? options.ref : argv.ref;
  const dayFilter = clause("r.date", options.dates || argv.dates);
  const rows = await db.raw(
    `SELECT r.id, r.ref, r.name, r.doc_ref, r.amendment_number, t.text
       FROM rollcall_texts t
       JOIN rollcalls r ON r.id = t.rollcall
      WHERE t.kind = 'amendment' AND t.source = 'doceo'
        ${ref ? "AND r.ref = ?" : ""}
        ${dayFilter.sql}
      ORDER BY r.date DESC, r.id DESC`,
    [...(ref ? [ref] : []), ...dayFilter.bindings]
  );
  if (!rows.length) return { checked: 0, updated: 0 };
  const byRef = new Map();
  for (const row of rows) {
    if (!isDocumentRef(row.ref || row.doc_ref)) continue;
    if (!byRef.has(row.ref)) byRef.set(row.ref, []);
    byRef.get(row.ref).push(row);
  }
  let updated = 0;
  let checked = 0;
  for (const [reference, votes] of byRef) {
    const eli = eliId(reference);
    if (!eli) continue;
    const index = new Map();
    for (const doc of cachedDocuments(eli)) {
      try {
        const amendments = parseAmendmentDocument(
          fs.readFileSync(path.join(AMEND_DIR, `${doc.name}.md`), "utf8")
        );
        for (const [n, a] of amendments) if (!index.has(n)) index.set(n, a);
      } catch {
        // unreadable cache: leave the row alone
      }
    }
    const local = reportMarkdown(reference);
    if (fs.existsSync(local)) {
      for (const [n, a] of parseAmendmentDocument(
        fs.readFileSync(local, "utf8")
      ))
        if (!index.has(n)) index.set(n, a);
    }
    if (!index.size) continue;
    for (const vote of votes) {
      checked++;
      const keys = amendmentKeys(vote);
      const found = keys
        .map(
          (k) =>
            index.get(Number(String(k).replace(/[A-Z]+$/, ""))) ||
            index.get(Number(k))
        )
        .filter(Boolean);
      if (!found.length) continue;
      let text = toRules(found.map((f) => f.text).join(" / "));
      if (text.length > 4000)
        text = text.slice(0, text.lastIndexOf(" ", 4000)) + " …";
      if (text === (vote.text || "")) continue;
      if (dry) {
        console.log(
          `   ${vote.id} Am ${keys.join("+")}: ${text.slice(0, 90)}…`
        );
      } else {
        await db("rollcall_texts").where("rollcall", vote.id).update({
          text,
          chars: text.length,
          updated_at: new Date().toISOString(),
        });
      }
      updated++;
    }
  }
  return { checked, updated };
}

async function main() {
  if (argv.redline) {
    const result = await syncAmendmentText({
      dry: argv.dry,
      ref: argv.ref,
      dates: argv.dates,
    });
    console.log(
      `\n${result.updated} redline text ${
        argv.dry ? "would be " : ""
      }updated ` + `from ${result.checked} amendment(s)`
    );
    return;
  }
  if (argv.authors) {
    const result = await syncAmendmentAuthors({
      dry: argv.dry,
      ref: argv.ref,
      dates: argv.dates,
    });
    console.log(
      `
${result.updated} tabled_by ${argv.dry ? "would be " : ""}updated ` +
        `from ${result.checked} Members vote(s)`
    );
    return;
  }
  const dayFilter = clause("r.date", argv.dates);
  const rows = await db.raw(
    `SELECT r.id, r.ref, r.name, r.doc_ref, r.amendment_number
       FROM rollcalls r
      WHERE NOT EXISTS (SELECT 1 FROM rollcall_texts t WHERE t.rollcall = r.id)
        AND r.amendment_status IS NULL
        AND r.amendment_attempts < ${MAX_ATTEMPTS}
        AND (r.amendment_number IS NOT NULL OR r.name LIKE '%Am %'
             OR r.name GLOB '* [–-] [0-9]*' OR r.name GLOB '§ * – *'
             OR r.doc_ref LIKE '%-AM-%')
      ${argv.ref ? "AND r.ref = ?" : ""}
      ${dayFilter.sql}
      -- newest vote first: the refs are taken in the order they appear, so the
      -- most recent report is fetched first
      ORDER BY r.date DESC, r.id DESC`,
    [...(argv.ref ? [argv.ref] : []), ...dayFilter.bindings]
  );

  const byRef = new Map();
  for (const row of rows) {
    // the budget drafts have no published amendment documents: their reference is
    // one this repo invented, and no amount of fetching will fill it
    if (!isDocumentRef(row.ref || row.doc_ref)) continue;
    if (!byRef.has(row.ref)) byRef.set(row.ref, []);
    byRef.get(row.ref).push(row);
  }
  const refs = [...byRef.keys()].slice(
    0,
    argv.limit ? Number(argv.limit) : undefined
  );
  console.log(
    `📑 ${refs.length} report(s), ${rows.length} amendment vote(s) without text`
  );

  for (const reference of refs) {
    try {
      await processReport(reference, byRef.get(reference));
      // the API allows 500 requests per 5 minutes; a report is a handful
      await sleep(300);
    } catch (e) {
      stats.failed++;
      console.warn(`   ⚠️  ${reference}: ${e.message}`);
    }
  }

  console.log(
    `\n${stats.written} text(s) ${argv.dry ? "would be " : ""}written from ` +
      `${stats.amendments} amendments in ${stats.ranges} document(s), ` +
      `${stats.reports} report(s)\n${stats.missing} vote(s) whose amendment ` +
      `is not in those documents, ${stats.failed} failure(s), ` +
      `${stats.parked} parked as unpublished`
  );
  const authorResult = await syncAmendmentAuthors({
    dry: argv.dry,
    ref: argv.ref,
    dates: argv.dates,
  });
  if (authorResult.updated)
    console.log(
      `${authorResult.updated} tabled_by ${
        argv.dry ? "would be " : ""
      }updated ` + `from amendment author lists`
    );
  const redlineResult = await syncAmendmentText({
    dry: argv.dry,
    ref: argv.ref,
    dates: argv.dates,
  });
  if (redlineResult.updated)
    console.log(
      `${redlineResult.updated} redline text ${
        argv.dry ? "would be " : ""
      }updated ` + `from cached amendment markdown`
    );
  const [left] = await db.raw(
    `SELECT count(*) AS n FROM rollcalls
      WHERE amendment_status IS NULL AND amendment_attempts >= ${MAX_ATTEMPTS}
        AND NOT EXISTS (SELECT 1 FROM rollcall_texts t WHERE t.rollcall = rollcalls.id)`
  );
  if (left.n)
    console.log(
      `${left.n} vote(s) gave up after ${MAX_ATTEMPTS} attempts — to park them ` +
        `by hand:\n  SELECT id, ref, name, amendment_number FROM rollcalls\n` +
        `   WHERE amendment_status IS NULL AND amendment_attempts >= ${MAX_ATTEMPTS};\n` +
        `  UPDATE rollcalls SET amendment_status = 'manual' WHERE id = <id>;`
    );
}

/**
 * Importable entry point: `run({ ref: "A10-0288/2026" })` merges the options over
 * the parsed argv and does what the CLI does. openapi/update.js calls this.
 */
async function run(options = {}) {
  Object.assign(argv, options);
  await main();
}

module.exports = {
  run,
  main,
  argv,
  syncAmendmentAuthors,
  syncAmendmentText,
  parseAmendmentDocument,
};

if (require.main === module) {
  run()
    .then(() => process.exit(0))
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
