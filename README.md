# Sarkari Hub – setup (Hindi/English)

## Files and where they go in the repository
| File | Place |
|------|-------|
| `index.html`, `sw.js`, `manifest.webmanifest`, icons | repository root (next to each other) |
| `scraper/update.mjs` | the updater (the workflow runs `node scraper/update.mjs`) |
| `.github/workflows/update.yml` | the schedule (every 15 minutes) |
| `data/*.json` | created / updated by the updater (jobs, admit, results, answerkey, admission, syllabus, yojana, meta) |

## First run (important)
1. Replace the files above and commit.
2. GitHub → **Actions → update-data → Run workflow**. Put `400` in **refresh** once.
   This opens old articles that still have no details.
3. Open the finished run → **Summary**. Read the JSON:
   * `coverage.opened / items` – how many updates now have full details
   * `sources` – which website answered and how many new items it gave
   * `blocked` – a website that refused the bot (the updater then pauses it and uses the fallback proxy / other websites)
   * `errors` – `HTTP 403` / `429` = the website blocks GitHub servers, `timeout` = slow website
4. Reload the site (hard refresh once so the new `sw.js` is used).

## Why the updater is slow on purpose
Websites block bots that send too many requests. The updater waits between requests, never opens more than
`MAXNEW` (80) new and `REFRESH` (140) old articles per run, and pauses a website that keeps refusing it.
When a website refuses, the page is read through a public proxy (max `MAXPROXY`=40 pages per run) and the same exam
is also taken from the other websites (FreeJobAlert, Rojgar Result …) so details are filled from wherever they exist.

## Settings (environment variables, all optional)
`MAXNEW`, `REFRESH`, `KEEP` (items per file, 500), `PRUNE_DAYS` (1460), `CONC` (3), `GAP_MS` (500), `MAXPROXY` (40),
`BUDGET_MIN` (12), `SOURCES` (JSON list of your own websites: `{ "name": "…", "feed": "https://…/feed/" }`
or `{ "name": "…", "page": "https://…/", "type": "jobs" }`).

## Good to know
* GitHub switches off scheduled workflows of a repository with no activity for 60 days – push any commit once if the data stops.
* Old items are never deleted before 4 years, and a run never writes a file that became much smaller (data cannot disappear).

## Website features (short)
* **Language button** (globe icon, top of every page): English (default) or हिन्दी. Fixed texts, dates and titles are translated
  inside the site; the free text of notices is translated by the Google translate widget (needs internet, loaded only when Hindi is chosen).
* **Footer on every page** with the Instagram contact (@mr_gt_rao) and the source link of the update.
* **Sections:** Latest Form, Admit Card, Result, Answer Key, Admission, Syllabus, Sarkari Yojana, Documents, 10th/ITI, Outsourcing.
* **Newest first** in every list; the last good copy of every list is kept in the browser, so data never disappears.

## Filters and order (how the lists are sorted)
* Every update is tagged once by whole words in its title (Railway, Bank, SSC, Police / Defence, Teaching, UPSC / PSC, Medical, Entrance, 10th / ITI, Outsourcing, state).
  Example: UPSSSC / AIIMS MTS / IBPS RRB are **not** shown under SSC or Railway.
* Lists are strictly newest first. Updates whose title carries an old year (2022, 2023, 2024, and last year's after February) go to the bottom with an "Old" tag.
