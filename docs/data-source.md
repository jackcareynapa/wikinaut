# Data Source & Database Build | Wikinaut

Wikinaut is a maintained fork of [Six Degrees of Wikipedia](https://github.com/jwngr/sdow) (SDOW).
This document is the **authoritative guide to building the SQLite link graph** that the backend
serves, updated for the mid-2024 Wikipedia `pagelinks` schema change that breaks upstream's build
scripts against current dumps.

## Table of contents

- [Data source](#data-source)
- [The 2024 `pagelinks` schema change](#the-2024-pagelinks-schema-change)
- [The late-2026 dump layout change](#the-late-2026-dump-layout-change-and-the-page-redirect-flag)
- [Prerequisites](#prerequisites)
- [Building the database](#building-the-database)
  - [Quick start](#quick-start)
  - [What the build produces](#what-the-build-produces)
  - [Validating the build](#validating-the-build)
  - [Troubleshooting](#troubleshooting)
- [Building on AWS](#building-on-aws)
- [Database schema](#database-schema)
- [CSR link arrays](#csr-link-arrays)
- [Historical search results](#historical-search-results)
- [Pre-built databases (upstream)](#pre-built-databases-upstream)

## Data source

Data for this project comes from Wikimedia, which creates [gzipped SQL dumps of the English language
Wikipedia database](https://dumps.wikimedia.org/enwiki) twice monthly. The Wikinaut SQLite database
is built by downloading, trimming, and parsing the following four SQL tables:

1.  [`page`](https://www.mediawiki.org/wiki/Manual:Page_table): the ID and name (among other
    things) for all pages.
2.  [`pagelinks`](https://www.mediawiki.org/wiki/Manual:Pagelinks_table): the source page and the
    **link target ID** for every link.
3.  [`linktarget`](https://www.mediawiki.org/wiki/Manual:Linktarget_table): maps each link target
    ID to its namespace and title.
4.  [`redirect`](https://www.mediawiki.org/wiki/Manual:Redirect_table): the source and target pages
    for all redirects.

Wikinaut only deals with actual Wikipedia articles, which in Wikipedia parlance means pages in
[namespace](https://en.wikipedia.org/wiki/Wikipedia:Namespace) `0`.

## The 2024 `pagelinks` schema change

Before mid-2024, `pagelinks` stored link target titles directly (`pl_namespace` / `pl_title`).
**Around July 1, 2024, Wikipedia normalized this:** those columns were dropped and replaced by
`pl_target_id`, which references the new `linktarget` table. Upstream SDOW's build scripts assume the
old schema, so run against a current dump they **silently produce a broken graph** (no crash, just
empty/missing links).

Wikinaut's [`buildDatabase.sh`](../scripts/buildDatabase.sh) handles the new schema. It:

1. trims `pagelinks` to `<source page ID>\t<link target ID>` (namespace-0 sources only),
2. trims `linktarget` to `<link target ID>\t<page title>` (namespace-0 targets only), then
3. runs [`replace_link_targets_in_links_file.py`](../scripts/replace_link_targets_in_links_file.py)
   to join them and recreate the legacy `<source page ID>\t<page title>` links file that the rest of
   the pipeline consumes.

From that point on, the pipeline matches upstream. All build scripts run under **Python 3** (upstream
was Python 2). If you touch dump processing, **preserve this `linktarget` join.**

> The Rust project [`hut8/wikiwalk`](https://github.com/hut8/wikiwalk) is a useful reference for the
> same join logic.

## The late-2026 dump layout change, and the page redirect flag

**Late 2026, the SQL dumps changed layout.** Each `INSERT INTO ... VALUES` used to carry all of its
rows on one line; now the `INSERT` line stands alone and every row follows on its own line. The
trim stages matched only the old layout, so against the 20261201 dump they extracted nothing
(caught only because an empty `grep` fails the stage under `pipefail`). All four trim stages now
read rows through [`dump_records.sh`](../scripts/dump_records.sh), which handles both layouts and is
covered by `tests/test_build_scripts.py`. **If a dump layout changes again, fix it there.**

Investigating that turned up an older, silent bug. The `page` trim read the redirect flag as "the
second column after the title", which was right while `page_restrictions` sat between them. That
column is gone, so the pattern had been reading **`page_is_new`** as the redirect flag. Real redirects
were kept as articles (so a search naming a redirect could resolve to the redirect stub), and since
`prune_pages_file.py` drops pages flagged as redirects that aren't in the redirects table, **every
recently created article was pruned from the graph**. Graphs built before the fix (including the
one served from Fly.io until December 2026) have it: about 6.2M pages flagged against 11.9M redirects, with
`AccessibleComputing` flagged as an article. The pattern now anchors on the columns that follow the
flag, and `validate_graph.py` fails any build whose redirect flags disagree with its redirects table
or where `AccessibleComputing` doesn't resolve through its redirect.

## Prerequisites

The build runs on **GNU/Linux only**. `buildDatabase.sh` uses `grep -P` (PCRE) and GNU `sort -S`,
which the BSD tools on macOS lack. (Local development against the mock database works on macOS; see
[`CONTRIBUTING.md`](../.github/CONTRIBUTING.md).)

- **Tools on `PATH`:** `git`, `wget`, `pigz`, `sqlite3`, `python3`. `aria2c` is optional but
  recommended; the script uses it for the faster torrent download path and falls back to `wget`.

  ```bash
  sudo apt-get -q update
  sudo apt-get -yq install git wget pigz sqlite3 python3 aria2
  ```

- **Disk:** ~200 GB SSD. The dumps are only ~11 GB, but the pipeline keeps every multi-GB
  intermediate file plus the ~14 GB final SQLite and its `.gz`.
- **Memory:** ~32 GB works; 64 GB (what the AWS build uses) leaves headroom. Two stages hold a lot
  in RAM: the `linktarget` join keeps the whole namespace-0 link-target map (**~4-7 GB
  resident**), and `combine_grouped_links_files.py` keeps the entire graph in both directions as
  strings, which is the peak (well over 10 GB). The sorts use `sort -S 80%` for the two big link
  sorts and `sort -S 100%` for the small redirects sort. 16 GB is not enough for the combine
  stage.
- **Time:** roughly 2 hours end to end, dominated by the `pagelinks` processing and sorts.

## Building the database

### Quick start

```bash
cd scripts/
./buildDatabase.sh              # latest available dump
./buildDatabase.sh 20240701     # a specific dump, by YYYYMMDD
```

With no argument the script downloads the most recent dump listed at
<https://dumps.wikimedia.org/enwiki/>. All work happens in `scripts/dump/`.

### What the build produces

The final output is **`scripts/dump/wikinaut.sqlite`** (plus `wikinaut.sqlite.gz`). Note the app
itself opens the file as `sdow.sqlite`, so deployment renames it on the way onto the server volume.
See [`web-server-setup.md`](./web-server-setup.md).

The build is a pipeline of gzipped intermediate files, produced roughly in this order. Each stage is
guarded by `if [ ! -f <output> ]` and writes to a temp file it renames on success, so **re-running
the script skips completed stages** and is safe to resume after an interruption:

| Stage | Files in `scripts/dump/` |
| --- | --- |
| Downloads | `enwiki-<date>-{sha1sums.txt, page.sql.gz, pagelinks.sql.gz, linktarget.sql.gz, redirect.sql.gz}` |
| Trimmed dumps | `pages.txt.gz`, `pagelinks.txt.gz`, `linktarget.txt.gz`, `redirects.txt.gz` |
| `linktarget` join | `links.txt.gz` |
| Titles → IDs | `redirects.with_ids.txt.gz`, `links.with_ids.txt.gz`, `pages.pruned.txt.gz` |
| Sorted | `links.sorted_by_{source,target}_id.txt.gz` |
| Grouped | `links.grouped_by_{source,target}_id.txt.gz` |
| Combined | `links.with_counts.txt.gz` |
| **Final** | **`wikinaut.sqlite`**, `wikinaut.sqlite.gz` |

To redo one stage, delete its output file under `dump/` and re-run. To rebuild from scratch, delete
the whole `dump/` directory.

### Validating the build

Gate the finished graph with the validator (the AWS build runs it before uploading anything). It
checks the dump date, counts against sanity floors, a known article and a known redirect, the page
redirect flags against the redirects table, and real CSR-backed searches:

```bash
python scripts/validate_graph.py dump/wikinaut.sqlite dump/csr --expect-dump-date <YYYYMMDD>
```

For reference, the `20261201` English Wikipedia graph has 19.37M pages (7.27M articles, 12.10M
flagged redirects), 12.10M rows in `redirects`, and 720.6M links. A new dump should land close to
that; a count off by half is a parsing bug, not Wikipedia changing.

To poke at it by hand:

```bash
sqlite3 dump/wikinaut.sqlite "SELECT COUNT(*) FROM pages;"
sqlite3 dump/wikinaut.sqlite "SELECT COUNT(*) FROM links;"
sqlite3 dump/wikinaut.sqlite "SELECT COUNT(*) FROM redirects;"
# A known article should resolve, with is_redirect = 0:
sqlite3 dump/wikinaut.sqlite "SELECT id, title, is_redirect FROM pages WHERE title = 'Kevin_Bacon';"
```

For an end-to-end check that the graph actually answers path queries, point the backend at it and
hit `/paths`; see the smoke test in [`CONTRIBUTING.md`](../.github/CONTRIBUTING.md).

### Troubleshooting

- **`grep: invalid option -- P` / no matches (macOS):** the build is GNU/Linux-only. Run it on Linux
  (see [Building on AWS](#building-on-aws)).
- **A trim stage fails immediately, with no rows written:** the dump's SQL layout has probably
  changed again. `dump_records.sh` exits non-zero when it extracts nothing, so look at the first
  lines after an `INSERT INTO` in the `.sql.gz`, then fix the extraction there (and add the new
  layout to `tests/test_build_scripts.py`). See
  [the late-2026 layout change](#the-late-2026-dump-layout-change-and-the-page-redirect-flag).
- **`validate_graph: ... the page redirect flag is probably being read from the wrong dump
  column`:** the `page` table's columns have changed. Check the current column order in the dump's
  `CREATE TABLE` and update the page trim's redirect-flag pattern in `buildDatabase.sh`.
- **`[ERROR] Downloaded <x> file has incorrect SHA-1 hash`:** a corrupt download. The script deletes
  the bad file and exits; just re-run to re-download it.
- **Out of disk:** the intermediates are large. Ensure ~200 GB free; delete the raw `*.sql.gz`
  downloads once trimming has completed if you're tight (they won't be regenerated unless you delete
  their trimmed outputs too).
- **Out of memory / OOM-killed during a sort:** lower the sort buffers (the script uses
  `sort -S 80%` for the two big link sorts and `sort -S 100%` for the small redirects sort) to a
  fixed size like `sort -S 8G`. An OOM in the `linktarget` join or the combine stage needs a
  bigger machine: those hold their data in Python dicts.
- **Resuming:** the script is idempotent per stage (see the table above). A killed run picks up where
  it left off; a stage that was interrupted mid-write is re-done because its output is only renamed
  into place on success.

## Building on AWS

The production graph is built on a throwaway EC2 instance by one command (see
[`web-server-setup.md`](./web-server-setup.md) for the stack it uses):

```bash
python scripts/aws/wikinaut_aws.py build-graph --date latest       # or --date YYYYMMDD
python scripts/aws/wikinaut_aws.py build-status --date <YYYYMMDD>   # tail the build log
```

`build-graph` resolves `latest` to the newest dump whose `page`, `pagelinks`, `linktarget` and
`redirect` jobs are all `done` in Wikimedia's `dumpstatus.json`, then always passes that date
explicitly to `buildDatabase.sh`. (A dateless re-run that resumes after a newer dump appears
would mix the new downloads with the old dump's trimmed files.) It uploads a `git archive` of the
current commit to the stack's bucket and refuses to run with uncommitted changes to the build
sources unless given `--allow-dirty`, since the manifest records the commit a graph came from.

The box ([`infra/aws/build_userdata.sh`](../infra/aws/build_userdata.sh)) is an `r6gd.2xlarge`
(8 Graviton vCPUs, 64 GB, a 474 GB local NVMe disk) running Ubuntu 24.04. Instance types this big
regularly run out of capacity in one AZ, so `build-graph` tries each of the stack's two build
subnets (two AZs) with `r6gd.2xlarge` and then `r7gd.2xlarge`, and takes the first that launches.
If none does, it stops with `No build instance capacity in any build subnet`: just re-run it later
(capacity usually returns within the hour). The box:

1. schedules its own shutdown after 8 hours as a billing guard (its shutdown behavior is
   *terminate*);
2. installs the [prerequisites](#prerequisites) except `aria2`: the torrent path uploads to peers
   while it downloads, which is billed EC2 egress, so downloads use `wget` (~4 MB/s from
   Wikimedia, about 40 minutes for the dumps). Verified dumps are cached in
   `s3://<bucket>/dumps/<date>/` for 30 days, so a retry of the same date restores them (and
   re-checks their SHA-1s) in about a minute instead;
3. formats the NVMe disk as scratch and points `TMPDIR` at it so `sort` spills there;
4. runs `WIKINAUT_SKIP_GZ=1 ./buildDatabase.sh <date>` (the upload uses the raw file, so the
   `.gz` stage is skipped), then `build_csr_graph.py`;
5. runs [`scripts/validate_graph.py`](../scripts/validate_graph.py), which fails the build on a
   wrong dump date, table counts below sanity floors (the classic symptom of a dump-schema change is
   a near-empty links table), a known article that doesn't resolve, a known redirect
   (`AccessibleComputing`) that doesn't resolve through its redirect, page redirect flags that
   disagree with the redirects table, or CSR arrays that don't load against the graph and find real
   paths;
6. uploads `wikinaut.sqlite`, `csr/`, and finally `manifest.json` (dump date, commit, timings,
   validation stats, and every file's size and sha256) to `s3://<bucket>/graphs/<date>/`;
7. terminates. On any failure it uploads its log plus a `FAILED` marker and terminates too
   (`--keep-on-failure` leaves it up for an SSM shell, still within the 8-hour cap).

`build.log` is uploaded every 5 minutes while it runs. A build takes about 2-3 hours and costs
about $2. Load the result onto the API with `load-graph` (see
[`web-server-setup.md`](./web-server-setup.md#step-3-build-and-load-a-graph)).

To build somewhere else, any Linux machine meeting the [prerequisites](#prerequisites) works:
run `./buildDatabase.sh <YYYYMMDD>` inside `screen`/`tmux`, then `build_csr_graph.py` and
`validate_graph.py`.

## Database schema

The Wikinaut database (`wikinaut.sqlite`, opened by the app as `sdow.sqlite`) is a single SQLite file
containing four tables:

**`pages`**, page information for all pages:

| Column | Meaning |
| --- | --- |
| `id` | Page ID |
| `title` | [Sanitized page title](https://www.mediawiki.org/wiki/Manual:Page_title) |
| `is_redirect` | Whether the page is a redirect (`1`) or not (`0`) |

**`links`**, outgoing and incoming links for each non-redirect page:

| Column | Meaning |
| --- | --- |
| `id` | Page ID of the source page (the page that contains the link) |
| `outgoing_links_count` | Number of pages this page links to |
| `incoming_links_count` | Number of pages that link to this page |
| `outgoing_links` | `\|`-separated list of page IDs this page links to |
| `incoming_links` | `\|`-separated list of page IDs that link to this page |

**`redirects`**, source and target page IDs for all redirects:

| Column | Meaning |
| --- | --- |
| `source_id` | Page ID of the redirecting page |
| `target_id` | Page ID of the page it redirects to |

**`meta`**, facts about the build itself, written at the end of the SQLite stage:

| Key | Value |
| --- | --- |
| `dump_date` | `YYYYMMDD` of the Wikipedia dump the graph was built from |
| `built_at` | UTC ISO-8601 time the SQLite file was assembled |

The server reports `dump_date` as `/ok`'s `graph_date`, which the userscript shows players as the
star-chart date. Graphs built before this table existed still load; they just report no date.

The table schemas live in [`sql/`](../sql/).

## CSR link arrays

The `links` table above is the fallback link source. The backend prefers flat, memory-mapped CSR
(compressed sparse row) arrays, where a neighbor lookup is one binary search plus one contiguous
slice instead of a B-tree walk plus string parsing. Build them from a finished graph:

```bash
python scripts/build_csr_graph.py <sdow.sqlite> <out_dir>
```

That writes five `.npy` files (`csr_ids`, `csr_out_offsets`, `csr_out_edges`, `csr_in_offsets`,
`csr_in_edges`), about 1.3 GB total for English Wikipedia, plus `csr_meta.json` recording the
source graph's `dump_date`. `sdow/csr_graph.py` opens them with
numpy's `mmap_mode='r'`, so gunicorn workers share them through the OS page cache at near-zero
resident memory. When the arrays are absent, `CSRGraph.load` returns `None` and the SQLite `links`
table serves neighbors instead.

The arrays are derived data: rebuild them whenever the graph is rebuilt. The server enforces it: if
the graph records a dump date and `csr_meta.json` records a different one (or none), the arrays are
ignored with a warning and the SQLite `links` table serves neighbors instead, rather than paths
from a stale graph.

## Historical search results

Search results are stored in a **separate** SQLite database (`searches.sqlite`), which keeps writes
off the read-only graph file and makes swapping in a newer dump easy. Schema in
[`sql/createSearchesTable.sql`](../sql/createSearchesTable.sql):

| Column | Meaning |
| --- | --- |
| `source_id` | Page ID of the source page |
| `target_id` | Page ID of the target page |
| `duration` | How long the search took, in seconds |
| `degrees_count` | Number of degrees between source and target (`NULL` when no path exists) |
| `paths_count` | Number of paths found |
| `t` | Timestamp when the search finished |

No IP address, user agent, or other caller identity is recorded. Rows older than
`SEARCHES_RETENTION_DAYS` (90) are pruned periodically by `Database.prune_old_searches`, so the log
cannot grow without bound on the volume it shares with the graph. Search results are not required to
run the project and are not published for download.

## Pre-built databases (upstream)

Upstream Six Degrees of Wikipedia published pre-built databases at
`gs://sdow-prod/dumps/<YYYYMMDD>/sdow.sqlite.gz` (most recent `20231220`). They predate the 2024
`linktarget` schema change and so reflect a late-2023 Wikipedia. For a current graph,
[build your own](#building-the-database).
