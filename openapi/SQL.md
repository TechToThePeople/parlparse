# Database Schema — `data/term10.db`

SQLite database storing European Parliament plenary data for the **10th term**
(2024–2029). Managed via [knex.js](https://knexjs.org/) with a Strapi CMS-backed
schema. Located at `data/term10.db` (with WAL journal: `term10.db-shm`,
`term10.db-wal`).

---

## Entity-Relationship Overview

```
plenaries ──< rollcalls ──< positions  >── meps
    │                       (per-MEP)
    └──< attendances ──> meps
    │
votes ──< votings
    │
rollcalls.ref ─── reports.reference

groupmajority ─── rollcalls
      │
      └────────── eugroups (via eugroup.code)
```

**Key relationships:**
- A `plenaries` row represents one plenary sitting day. It has many `rollcalls` and many `attendances`.
- A `rollcalls` row is one specific vote item. It has many `positions` (one per MEP who voted).
- A `positions` row links one MEP's vote on one roll-call.
- A `votes` row represents a vote-results document for a day, containing many `votings`.
- `groupmajority` stores pre-computed majority and cohesion stats per group per roll-call.

---

## Table Reference

### `plenaries`

Plenary sitting days — one row per date when the Parliament sat in plenary.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | integer | PK autoincrement | Internal row ID |
| `date` | date | NOT NULL | Sitting date (e.g. `2024-07-17`) |
| `meps` | integer | nullable | Number of MEPs present (deprecated) |
| `status` | varchar(255) | nullable | Processing status |
| `url` | varchar(255) | nullable | Source document URL |
| `term` | integer | nullable | Parliamentary term (10) |
| `sitting_id` | integer | nullable, unique | External sitting identifier from attendance XML |
| `source` | varchar(50) | nullable | Data source: `rcv-xml`, `openapi` |
| `created_by` / `updated_by` | integer | nullable | Strapi admin user IDs |
| `created_at` / `updated_at` | datetime | nullable, default NOW | Timestamps |

**Relations:** `plenaries.id` ← `rollcalls.plenary`, `plenaries.id` → joinable via `plenaries.date` with attendance processing.

---

### `rollcalls`

Individual roll-call vote items within a plenary sitting.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | integer | PK autoincrement | Roll-call identifier (from API, e.g. `169367`) |
| `date` | datetime | NOT NULL | Vote date/time |
| `name` | text | NOT NULL | Vote title (e.g. *"The need for the EU's continuous support for Ukraine – § 3/1"*) |
| `description` | varchar(255) | nullable | Legacy description field |
| `ref` | varchar(255) | nullable | Document reference (e.g. `B10-0007/2024`, `AGENDA`) |
| `for` | integer | nullable | Number of FOR votes |
| `against` | integer | nullable | Number of AGAINST votes |
| `abstention` | integer | nullable | Number of ABSTENTION votes |
| `plenary` | integer | nullable | FK → `plenaries.id` |
| `green_remark` | varchar(255) | nullable | Internal remark |
| `term` | integer | nullable | Parliamentary term (10) |
| `method` | varchar(50) | nullable | Vote method: `RCV`, `HAND`, or `ELECTRONIC` (populated by `openapi/decisions.js`; empty for rows imported from the RCV XML) |
| `attendees` | integer | nullable | Total number of MEPs who voted (for electronic votes) |
| `requested_by` | varchar(255) | nullable | Group(s) that requested the vote (`"The Left"`, `"PfE, ECR"`). Filled from the VOT XML remarks by `openapi/vot-xml.js`; rows the remarks don't cover keep the decisions API's `responsible_organization_label` (`"original text"`, a group, …). NULL for rows only ever seen by the RCV-XML importer |
| `doc_ref` | varchar(255) | nullable | Specific amendment document reference (e.g. `B-10-2024-0007-AM-1`) |
| `vote_type` | varchar(50) | nullable | Category: `amendment`, `split`, `original`, `main`, `procedural`, `other` |
| `committee` | varchar(100) | nullable | Committee acronyms responsible for the voted item (`ENVI`, `ENVI, SANT`), from the VOT XML |
| `vote_request` | varchar(20) | nullable | EP marker for how the vote was requested: `RCV`, `EV`, `sep`, `split`, `<n>/RCV` (n-th part of a split) |
| `split_requested_by` | varchar(100) | nullable | Group(s) that requested the split vote, from the VOT XML remarks |
| `requested_source` | varchar(10) | nullable | `remarks` = `requested_by` is a real request from the VOT XML; `api` = it is the decisions API's `responsible_organization_label` (who tabled the amendment) |
| `outcome` | varchar(20) | nullable | `ADOPTED`, `REJECTED`, `LAPSED`, `WITHDRAWN` — from the API `decision_outcome`; the only result for hand votes, which have no counts |
| `subjects_checked_at` | datetime | nullable | when `ai/subjects.js` processed this vote (null = not processed yet) |
| `subjects_status` | varchar(30) | nullable | `same` (inherits the report's `oeil` subjects), `different` (own rows in `rollcall_subjects`), `no_report_subjects`, `no_text`, `no_report`, `failed` |
| `subjects_model` | varchar(255) | nullable | provenance: `jev-1.16.0\|input=text+title+headline+lead+summary\|noul-thr=0.5\|prompt=subjects-1`, or `inherited` for a `main` vote |
| `subjects_confidence` | float | nullable | minimum Noul probability of the assigned subjects |
| `created_by` / `updated_by` | integer | nullable | Strapi admin |
| `created_at` / `updated_at` | datetime | nullable, default NOW | Timestamps |

**Relations:**
- `rollcalls.plenary` → `plenaries.id`
- `rollcalls.id` ← `positions.rollcall`
- `rollcalls.ref` → `reports.reference` (weak link via document reference number)
- `rollcalls.id` ← `groupmajority.rollcall`

---

### `positions`

Per-MEP voting positions — one row per MEP per roll-call vote.
This is the core dataset for analysing individual voting behaviour.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | integer | PK autoincrement | Internal row ID |
| `rollcall` | integer | nullable | FK → `rollcalls.id` |
| `position` | varchar(255) | nullable | Vote cast: `FOR`, `AGAINST`, or `ABSTENTION` |
| `mep_vote` | integer | NOT NULL | MEP identifier (`PersId` from the roll-call XML) |
| `eugroup` | varchar(255) | nullable | Political group code at time of vote (e.g. `PPE`, `S&D`, `ECR`) |
| `correction` | varchar(255) | nullable | Corrected vote intention (`for`, `against`, `abstention`) from correction XML |
| `ep_id` | varchar | nullable | Additional EP identifier (added later) |
| `created_by` / `updated_by` | integer | nullable | Strapi admin |

**Relations:**
- `positions.rollcall` → `rollcalls.id`
- `positions.mep_vote` ↔ `meps.vote_id` (join to get MEP name, country, etc.)

---

### `meps`

MEP biographical registry — one row per MEP (across terms).

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | integer | PK autoincrement | Internal row ID |
| `name` | varchar(255) | nullable | Full name (fallback) |
| `first_name` | varchar(255) | nullable | First name |
| `last_name` | varchar(255) | nullable | Last name |
| `birthdate` | date | nullable | Date of birth |
| `country` | varchar(255) | nullable | Member state code (e.g. `de`, `fr`, `it`) |
| `eugroup` | varchar(255) | nullable | Political group code (current/latest) |
| `party` | varchar(255) | nullable | National party name |
| `ep_id` | integer | nullable, unique | Official EP person ID (from `person/` URI) |
| `vote_id` | integer | nullable | Vote system ID (`PersId` from roll-call XML, used in `positions.mep_vote`) |
| `start` | date | nullable | Term start date |
| `end` | date | nullable | Term end date (null if still serving) |
| `term` | integer | nullable | Parliamentary term |

**Relations:**
- `meps.vote_id` ← `positions.mep_vote`
- `meps.ep_id` → can be resolved via `GET /api/v2/meps/{ep_id}`

---

### `attendances`

MEP attendance records per plenary sitting day.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `sitting_id` | integer | PK (part of unique) | Sitting identifier from attendance XML |
| `mep_id` | integer | PK (part of unique) | MEP identifier |
| `status` | varchar(255) | nullable | `attended` or `excused` |

**Relations:**
- `attendances.mep_id` ↔ `meps.vote_id`
- Unique constraint on `(sitting_id, mep_id)`.

---

### `votes`

Vote result documents — one row per plenary day for the VOT (vote results) dataset.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | integer | PK autoincrement | Internal ID |
| `date` | datetime | NOT NULL | Vote date |
| `type` | varchar(255) | nullable | Document type |
| `updated` | datetime | NOT NULL, default NOW | Last update timestamp |
| `title` | varchar(255) | nullable | Document title |
| `label` | varchar(255) | nullable | Short label |
| `term` | integer | default 10 | Parliamentary term |
| `plenary_id` | integer | nullable | FK → `plenaries.id` |

**Relations:** `votes.id` ← `votings.vote_id`, `votes.plenary_id` → `plenaries.id`

---

### `votings`

Individual voting items within a vote results document.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | integer | PK autoincrement | Internal ID |
| `date` | datetime | NOT NULL | Vote timestamp |
| `type` | varchar(255) | nullable | Vote type (e.g. `AMENDMENT`, `TITLE_BLOCK`) |
| `result_type` | varchar(255) | nullable | Result type (e.g. `raise_hand`, `RCV`, `EV`) |
| `title` | varchar(255) | nullable | Voting item title |
| `result` | varchar(255) | nullable | Outcome (`ADOPTED`, `REJECTED`, `LAPSED`) |
| `author` | text | nullable | Amendment author / political group |
| `term` | integer | default 10 | Parliamentary term |
| `vote_id` | integer | nullable | FK → `votes.id` |

**Relations:** `votings.vote_id` → `votes.id`

---

### `groupmajority`

Pre-computed per-group voting statistics for each roll-call.
Populated by the `stats.js` / `groupmajority` query, summarising `positions`.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | integer | PK autoincrement | Internal ID |
| `eugroup` | integer | nullable | Political group code (e.g. `PPE`, `S&D`) |
| `rollcall` | integer | nullable | FK → `rollcalls.id` |
| `majority` | varchar(255) | nullable | Group majority position (`FOR` or `AGAINST`) |
| `cohesion` | integer | NOT NULL | Cohesion percentage (0–100) |
| `total` | integer | nullable | Total MEPs in group who voted |
| `for` | integer | nullable | Number who voted FOR |
| `against` | integer | nullable | Number who voted AGAINST |
| `abstention` | integer | nullable | Number who abstained |

**Relations:** `groupmajority.rollcall` → `rollcalls.id`

---

### `eugroups`

Political group definitions (multilingual).

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | integer | PK autoincrement | Internal ID |
| `code` | varchar(255) | nullable | Short code (e.g. `PPE`, `S&D`, `Renew`) |
| `name` | varchar(255) | nullable | Full name in given language |
| `lang` | varchar(255) | NOT NULL | Language code |
| `description` | varchar(255) | nullable | Description |
| `primary` | boolean | NOT NULL | Is primary name for this group |
| `term` | integer | nullable | Parliamentary term |

---

### `rollcall_texts`

The text a vote was about, when it was on part of a text rather than on a whole
report. One row per rollcall (`rollcall` is the primary key, = `rollcalls.id`).

| Column | Type | Constraints | Description |
|---|---|---|---|
| `rollcall` | integer | PK | FK → `rollcalls.id` |
| `section` | varchar(100) | nullable | `§ 19`, `Recital U`; NULL for the whole text |
| `part` | integer | nullable | 1, 2, 3 … for a split vote |
| `text` | text | nullable | the wording, or the summary for a whole-text vote |
| `kind` | varchar(20) | nullable | `quoted`, `without-words`, `with-words`, `words`, `other` (split wording, from the VOT XML); `summary` (the AI summary of a whole-text vote); `paragraph`, `recital`, `citation` (extracted from the report markdown); `amendment` (ai/amendments.js) |
| `source` | varchar(20) | nullable | `vot-xml` (the split remark), `summary` (ai/oeil.js), `markdown` (ai/split.js), `doceo` (ai/amendments.js) |
| `chars` | integer | nullable | length of `text` |
| `source_url` | text | nullable | where the text came from: the amendment range PDF, the VOT XML, or the report's doceo page |
| `context` | text | nullable | for a split part of a paragraph: that paragraph, with the words the part is about wrapped in `<b>` (kept / the words themselves) or `<del>` (removed) |

`kind = quoted` is the wording itself; `without-words` / `with-words` describe a
split ("Text as a whole without the words: …"), so the literal text has to be
reconstructed from the document; `words` is the other half of that split — the
words themselves, copied from the sibling part that names them.

### `agenda_items`

| column | type | | |
|---|---|---|---|
| `id` | text | PK | the API activity id (`MTG-PL-2026-11-24-OJ-ITM-V-29`) |
| `plenary` | integer | nullable | `plenaries.id` |
| `date` | varchar(10) | not null | the sitting's date |
| `agenda_order` | varchar(10) | nullable | the agenda point (`9.0`) |
| `notation` | varchar(30) | nullable | `V-29` |
| `kind` | varchar(20) | not null | `vote`, `debate`, `other` |
| `title` | text | nullable | `activity_label.en` |
| `report` | varchar(30) | nullable | `A10-0041/2026`, joins `reports.reference` |
| `raw` | text | nullable | `structuredContent.en` |

The view `agenda_items_with_votes` adds `votes` (count of `rollcalls` with the
same `ref` on the same day) and `final_vote` (the highest rollcall id): a point is
*planned* while `votes = 0` and *voted* after. The link is deliberately not stored
— one agenda point can produce dozens of roll-calls.

### `subjects` / `procedure_subjects`

| column | type | | |
|---|---|---|---|
| `id` | integer | PK | autoincrement |
| `scheme` | varchar(20) | not null | `oeil`, `dir-eu-legal-act`, `subject-matter`, `eurovoc` |
| `code` | varchar(40) | not null | `8.70`, `016020`, `BUDG`, `5158` — unique with `scheme` |
| `label` | varchar(255) | nullable | English `skos:prefLabel` |
| `parent` | integer | nullable | canonical parent subject (`subject_parents` keeps every broader link; EuroVoc is polyhierarchical) |

`procedure_subjects` joins `procedures.code` to `subjects.id` (primary key on the
pair): a procedure has several subjects, and the same code can appear under two
schemes with different meanings.

**Views for vote subjects.** `report_subjects` is `reports.procedure` →
`procedure_subjects` → `subjects` restricted to `scheme = 'oeil'`.
`vote_subjects` gives the effective subjects of every vote: `source = 'ai'` rows
from `rollcall_subjects` when the vote has its own, otherwise `source = 'report'`
rows inherited live from its report. `vote_subject_diff` compares the two
subtree-aware (`subjects_status`, `report_count`, `own_count`, `shared_count`,
`new_count`, `relation = same | different | unknown | unprocessed`).

`ai/subjects.js` fills the layer for `method = 'RCV'` votes with TypeSafe Jev (`jev-1.16.0`, one Noul
question per 264 leaf `oeil` code, `rollcalls.ref` untouched). A vote is `same`
when its primary (highest-probability) assigned leaf shares the top-level `oeil`
chapter of a report subject; `different` stores its full assigned leaf set in
`rollcall_subjects`; `main` votes are `inherited` without a model call. `ai/search.js` rebuilds `search_index`.

### `procedures`

| column | type | | |
|---|---|---|---|
| `code` | varchar(20) | PK | `2025/0227(COD)` |
| `type` | varchar(10) | nullable | `COD`, `INI`, `NLE`, `BUD` |
| `title` | text | nullable | process title, English |
| `stage` | varchar(50) | nullable | current stage (`RDG1`) |
| `documents` | text | nullable | JSON: every document of the process |
| `activities` | text | nullable | JSON: `{date, type, document, stage}` |
| `raw` | text | nullable | the API payload |

`reports.procedure` joins a report to its procedure code.

### `reports`

Parliamentary reports referenced by roll-call votes.

| Column | Type | Constraints | Description |
|---|---|---|---|
| `id` | integer | PK autoincrement | Internal ID |
| `reference` | varchar(255) | NOT NULL | Document reference (e.g. `A10-0001/2024`) |
| `title` | text | nullable | Report title |
| `date` | date | nullable | Publication date |
| `summary` | text | nullable | the AI summary, the same text as `data/content/summary/<ref>.md` |
| `summary_model` | varchar(50) | nullable | `deepseek-flash` |
| `summary_at` | datetime | nullable | when it was written |
| `creator` | varchar(255) | nullable | Committee(s) responsible, or the political group(s) that tabled the report — comma-separated (`ECON, BUDG`, `ECR, Greens/EFA, Renew, S&D, EPP`); `0`/NULL when neither is known. Filled by `openapi/report.js`; exported to `text_tabled.csv` as `committee` |
| `url` | varchar(255) | nullable | Document URL |
| `raw` | text | nullable | Raw metadata |
| `term` | integer | nullable | Parliamentary term |

**Relations:** `reports.reference` ← `rollcalls.ref` (loose string match)

---

### Auxiliary Tables

| Table | Purpose |
|---|---|
| `parties` | National political parties (name, country, code, term), seeded from `../10/data/parties.csv` by `openapi/parties.js` |
| `bookmarks` | User bookmarks linking rollcalls to tags |
| `notes` | User notes on specific roll-calls |
| `tags` | Tag names for categorising roll-calls |
| `rollcalls_tags__tags_rollcalls` | Many-to-many join table |
| `rollcall_subjects` | `(rollcall, subject, probability)` — the vote's own `oeil` leaves when `subjects_status = 'different'` or `'no_report_subjects'`; `same` votes store no rows |
| `search_index` | SQLite FTS5 table over report summaries and `rollcall_texts` for `ai/mcp.js` `search_text` |

### Strapi Internal Tables

| Table | Purpose |
|---|---|
| `core_store` | Strapi model definitions and app configuration |
| `strapi_webhooks` | Webhook configuration |
| `strapi_permission` | RBAC permissions |
| `strapi_role` | Admin roles |
| `strapi_administrator` | Admin users |
| `strapi_users_roles` | User-role assignments |

---

## Sample Queries

### All roll-call votes for a given date

```sql
SELECT r.id, r.date, r.name, r.ref, r.for, r.against, r.abstention
FROM rollcalls r
JOIN plenaries p ON p.id = r.plenary
WHERE p.date = '2024-07-17'
ORDER BY r.id;
```

### Per-MEP voting on a specific roll-call

```sql
SELECT m.name, m.eugroup, m.country, p.position
FROM positions p
JOIN meps m ON m.vote_id = p.mep_vote
WHERE p.rollcall = 169367
ORDER BY m.eugroup, m.name;
```

### Attendance for a plenary day

```sql
SELECT m.name, m.eugroup, a.status
FROM attendances a
JOIN plenaries p ON p.sitting_id = a.sitting_id
JOIN meps m ON m.vote_id = a.mep_id
WHERE p.date = '2024-07-17';
```

### Group cohesion (from `sql/cohesion.sql`)

```sql
SELECT eugroup,
       ROUND(AVG(cohesion), 1) AS avg_cohesion,
       COUNT(*)                AS total_votes
FROM groupmajority
GROUP BY eugroup
ORDER BY avg_cohesion DESC;
```

### Cordon sanitaire detection (from `sql/cordon.sql`)

Detects roll-calls where ECR + PfE + PPE voted together, while
S&D and Renew broke away:

```sql
SELECT ecr.rollcall, r.date,
       ecr.majority AS far_right_epp_position,
       rep.title    AS report_title
FROM groupmajority ecr
JOIN groupmajority pfe  ON pfe.rollcall  = ecr.rollcall
JOIN groupmajority ppe  ON ppe.rollcall  = ecr.rollcall
JOIN groupmajority sd   ON sd.rollcall   = ecr.rollcall
JOIN groupmajority ren  ON ren.rollcall  = ecr.rollcall
JOIN rollcalls r        ON r.id          = ecr.rollcall
LEFT JOIN reports rep   ON rep.reference = r.ref
WHERE ecr.eugroup = 'ECR'
  AND pfe.eugroup = 'PfE'
  AND ppe.eugroup = 'PPE'
  AND sd.eugroup  = 'S&D'
  AND ren.eugroup = 'Renew'
  AND ecr.majority IS NOT NULL
  AND pfe.majority IS NOT NULL
  AND ppe.majority IS NOT NULL
  AND ecr.majority = pfe.majority
  AND pfe.majority = ppe.majority
  AND (sd.majority != ppe.majority
    OR ren.majority != ppe.majority)
ORDER BY r.date DESC;
```

### Number of roll-calls processed per plenary day

```sql
SELECT p.date, COUNT(r.id) AS rollcalls, SUM(r.for + r.against + r.abstention) AS total_votes
FROM plenaries p
LEFT JOIN rollcalls r ON r.plenary = p.id
GROUP BY p.date
ORDER BY p.date DESC;
```

### Vote method distribution for a given date

```sql
SELECT r.method, r.vote_type, COUNT(*) AS cnt
FROM rollcalls r
JOIN plenaries p ON p.id = r.plenary
WHERE p.date = '2024-07-17'
GROUP BY r.method, r.vote_type
ORDER BY r.method, r.vote_type;
```

### All non-roll-call decisions for a date (added from OpenAPI)

```sql
SELECT r.id, r.name, r.method, r.requested_by, r.vote_type, r.doc_ref
FROM rollcalls r
JOIN plenaries p ON p.id = r.plenary
WHERE p.date = '2024-10-09'
  AND r.method != 'RCV'
ORDER BY r.id;
```

---

## Notes

- The `positions` table is the largest by far — one row per MEP per roll-call vote.
- `rollcalls.ref` links to document references like `B10-0007/2024` or `A10-0007/2024`. This can be joined to `reports.reference` for report titles.
- The `eugroup` in `positions` is captured at vote time, so it reflects the MEP's group at that date, not their current/latest group.
- The `groupmajority` table is a pre-computed materialisation; run `node stats.js` to refresh it.
