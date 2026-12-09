"""
Fixture-based smoke tests for the graph-build pipeline scripts (scripts/*.py).

These exercise the malformed-line guards (S1 in the hardening plan): a bad Wikipedia dump row
must be skipped with a [WARN] on stderr (naming the script and a count), not crash the whole
pipeline stage. Each test also checks that well-formed rows still produce the expected output, so
the guard doesn't silently swallow good data.

Not a full pipeline test — that needs a real dump (see docs/data-source.md) — just tiny synthetic
fixtures per stage.
"""

import gzip
import os
import subprocess
import sys

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(REPO_ROOT, 'scripts')


def write_gz(path, lines):
  with gzip.open(path, 'wt', encoding='utf-8') as f:
    for line in lines:
      f.write(line + '\n')


def run_script(name, *args):
  return subprocess.run(
      [sys.executable, os.path.join(SCRIPTS_DIR, name), *args],
      capture_output=True, text=True, check=False)


def test_combine_grouped_links_files_skips_malformed_lines(tmp_path):
  outgoing = tmp_path / 'outgoing.txt.gz'
  incoming = tmp_path / 'incoming.txt.gz'
  write_gz(outgoing, ['1\t2|3', 'malformed-line-no-tab', '4\t5'])
  write_gz(incoming, ['2\t1', '3\t1'])

  result = run_script('combine_grouped_links_files.py', str(outgoing), str(incoming))

  assert result.returncode == 0
  assert 'combine_grouped_links_files: skipped 1 malformed line(s)' in result.stderr
  assert '1\t2\t0\t2|3\t' in result.stdout
  assert '4\t1\t0\t5\t' in result.stdout


def test_replace_link_targets_skips_malformed_lines(tmp_path):
  linktarget = tmp_path / 'linktarget.sql.gz'
  pagelinks = tmp_path / 'pagelinks.sql.gz'
  write_gz(linktarget, ['100\tSome_Page', 'malformed'])
  write_gz(pagelinks, ['1\t100', 'bad-row-here'])

  result = run_script('replace_link_targets_in_links_file.py', str(linktarget), str(pagelinks))

  assert result.returncode == 0
  assert 'replace_link_targets_in_links_file: skipped 1 malformed line(s) in linktarget file' \
      in result.stderr
  assert 'replace_link_targets_in_links_file: skipped 1 malformed line(s) in pagelinks file' \
      in result.stderr
  assert result.stdout.strip() == '1\tSome_Page'


def test_replace_titles_and_redirects_skips_malformed_lines(tmp_path):
  pages = tmp_path / 'pages.sql.gz'
  redirects = tmp_path / 'redirects.sql.gz'
  links = tmp_path / 'links.txt.gz'
  write_gz(pages, ['1\tPage_One\t0', '2\tPage_Two\t0', 'bad\trow'])
  write_gz(redirects, ['bad-redirect-row'])
  write_gz(links, ['1\tPage_Two', 'malformed-link-row'])

  result = run_script(
      'replace_titles_and_redirects_in_links_file.py', str(pages), str(redirects), str(links))

  assert result.returncode == 0
  assert 'replace_titles_and_redirects_in_links_file: malformed pages row' in result.stderr
  assert 'replace_titles_and_redirects_in_links_file: skipped 1 malformed line(s) in redirects file' \
      in result.stderr
  assert 'replace_titles_and_redirects_in_links_file: skipped 1 malformed line(s) in links file' \
      in result.stderr
  assert result.stdout.strip() == '1\t2'


def test_replace_titles_in_redirects_skips_malformed_lines(tmp_path):
  pages = tmp_path / 'pages.sql.gz'
  redirects = tmp_path / 'redirects.sql.gz'
  write_gz(pages, ['1\tPage_One\t1', '2\tPage_Two\t0', 'bad\trow'])
  write_gz(redirects, ['1\tPage_Two', 'malformed-redirect-row'])

  result = run_script('replace_titles_in_redirects_file.py', str(pages), str(redirects))

  assert result.returncode == 0
  assert 'replace_titles_in_redirects_file: malformed pages row' in result.stderr
  assert 'replace_titles_in_redirects_file: skipped 1 malformed line(s) in redirects file' \
      in result.stderr
  assert result.stdout.strip() == '1\t2'


def test_prune_pages_file_skips_malformed_lines(tmp_path):
  pages = tmp_path / 'pages.sql.gz'
  redirects = tmp_path / 'redirects.sql.gz'
  write_gz(pages, ['1\tPage_One\t0', '2\tPage_Two\t1', '3\tPage_Three\t1', 'bad\trow'])
  write_gz(redirects, ['2\t1', 'malformed-redirect-row'])

  result = run_script('prune_pages_file.py', str(pages), str(redirects))

  assert result.returncode == 0
  assert 'prune_pages_file: skipped 1 malformed line(s) in redirects file' in result.stderr
  assert 'prune_pages_file: malformed pages row' in result.stderr
  # Page 1 (non-redirect) and page 2 (redirect WITH a redirects-table row) survive; page 3
  # (redirect flag but no redirects-table row) is pruned.
  lines = result.stdout.strip().split('\n')
  assert '1\tPage_One\t0' in lines
  assert '2\tPage_Two\t1' in lines
  assert not any('Page_Three' in line for line in lines)


# ---------------------------------------------------------------------------------------------
# validate_graph.py: the gate a graph build must pass before it is published to S3.
# ---------------------------------------------------------------------------------------------

def _validate_mock(tmp_path, *extra):
  """Runs validate_graph.py on the mock graph and CSR arrays, with floors sized for it."""
  subprocess.run(
      [sys.executable, os.path.join(SCRIPTS_DIR, 'create_mock_databases.py')],
      check=True, cwd=REPO_ROOT, capture_output=True)
  return run_script(
      'validate_graph.py', os.path.join(REPO_ROOT, 'sdow', 'sdow.sqlite'),
      os.path.join(REPO_ROOT, 'sdow', 'csr'), '--min-pages', '1', '--min-links', '1',
      '--min-redirects', '1', '--known-article', '1', '--known-redirect', '33_(number)',
      '--search', '1', '3',
      '--stats-out', str(tmp_path / 'stats.json'), *extra)


def test_validate_graph_accepts_the_mock_graph(tmp_path):
  import json
  result = _validate_mock(tmp_path, '--expect-dump-date', '20240701')
  assert result.returncode == 0, result.stdout + result.stderr
  stats = json.loads((tmp_path / 'stats.json').read_text())
  assert stats['dump_date'] == '20240701'
  assert stats['searches_ok'] == ['1->3']


def test_validate_graph_rejects_the_wrong_dump(tmp_path):
  result = _validate_mock(tmp_path, '--expect-dump-date', '20991231')
  assert result.returncode == 1
  assert 'expected 20991231' in result.stdout


def test_validate_graph_rejects_a_thin_graph(tmp_path):
  result = _validate_mock(tmp_path, '--min-pages', '1000000')
  assert result.returncode == 1
  assert 'below the sanity floor' in result.stdout


def _validate_with_unflagged_redirects(tmp_path, titles):
  """Validates a copy of the mock graph whose given redirects are flagged as articles."""
  import shutil
  import sqlite3
  subprocess.run(
      [sys.executable, os.path.join(SCRIPTS_DIR, 'create_mock_databases.py')],
      check=True, cwd=REPO_ROOT, capture_output=True)
  broken = tmp_path / 'broken.sqlite'
  shutil.copy(os.path.join(REPO_ROOT, 'sdow', 'sdow.sqlite'), str(broken))
  conn = sqlite3.connect(str(broken))
  conn.executemany('UPDATE pages SET is_redirect = 0 WHERE title = ?', [(t,) for t in titles])
  conn.commit()
  conn.close()
  return run_script(
      'validate_graph.py', str(broken), os.path.join(REPO_ROOT, 'sdow', 'csr'),
      '--min-pages', '1', '--min-links', '1', '--min-redirects', '1', '--known-article', '1',
      '--known-redirect', '33_(number)', '--search', '1', '3')


def test_validate_graph_rejects_redirect_flags_that_disagree_with_the_redirects_table(tmp_path):
  """The page_is_new-as-redirect bug: redirects left flagged as articles must fail the build."""
  result = _validate_with_unflagged_redirects(
      tmp_path, ['30_(number)', '32_(number)', '34_(number)'])
  assert result.returncode == 1
  assert 'wrong dump column' in result.stdout


def test_validate_graph_rejects_a_known_redirect_that_resolves_to_itself(tmp_path):
  result = _validate_with_unflagged_redirects(tmp_path, ['33_(number)'])
  assert result.returncode == 1
  assert 'is a redirect but resolved to itself' in result.stdout


# ---------------------------------------------------------------------------------------------
# dump_records.sh: row extraction from the SQL dumps, for both layouts Wikimedia has shipped.
# ---------------------------------------------------------------------------------------------

DUMP_ROWS = {
    'redirect': ["10,0,'Computer_accessibility','',''",
                 "13,0,'History_(of)_Afghanistan','',''",
                 "14,0,'O\\'Brien','','Early life'"],
    'page': ["10,0,'AccessibleComputing',1,0,0.856935107283,'20261108211722','20261108232642',"
             "1367012995,111,'wikitext',NULL",
             "12,0,'Anarchism',0,0,0.870480291199,'20261127190009','20261127191226',"
             "1387138923,114283,'wikitext',NULL"],
    'pagelinks': ['1939,0,2', '3040,0,2', '3041,4,7'],
    'linktarget': ["115058193,-2,'Call_of_Duty'", "2,0,'Foo_(bar)'", "3,0,'Baz'"],
}

DUMP_PREAMBLE = (
    '-- MySQL dump\n'
    'DROP TABLE IF EXISTS `{0}`;\n'
    'CREATE TABLE `{0}` (\n'
    '  `x` int(8) unsigned NOT NULL DEFAULT 0\n'
    ') ENGINE=InnoDB DEFAULT CHARSET=binary;\n'
    '/*!40000 ALTER TABLE `{0}` DISABLE KEYS */;\n')


def _one_line_dump(table, rows):
  """The pre-2026 layout: each INSERT carries all its rows on one line."""
  half = len(rows) // 2 or 1
  inserts = [rows[:half], rows[half:]]
  body = ''.join('INSERT INTO `{0}` VALUES {1};\n'.format(
      table, ','.join('({0})'.format(row) for row in chunk)) for chunk in inserts if chunk)
  return DUMP_PREAMBLE.format(table) + body + '/*!40000 ALTER TABLE `{0}` ENABLE KEYS */;\n'.format(
      table)


def _row_per_line_dump(table, rows):
  """The late-2026 layout: the INSERT line stands alone and each row has its own line."""
  body = 'INSERT INTO `{0}` VALUES\n'.format(table)
  body += ''.join('({0}){1}\n'.format(row, ';' if i == len(rows) - 1 else ',')
                  for i, row in enumerate(rows))
  return DUMP_PREAMBLE.format(table) + body + '/*!40000 ALTER TABLE `{0}` ENABLE KEYS */;\n'.format(
      table)


def _dump_records(table, sql):
  return subprocess.run(['bash', os.path.join(SCRIPTS_DIR, 'dump_records.sh'), table],
                        input=sql, capture_output=True, text=True, check=False)


def test_dump_records_reads_both_dump_layouts():
  for table, rows in DUMP_ROWS.items():
    for layout in (_one_line_dump, _row_per_line_dump):
      result = _dump_records(table, layout(table, rows))
      assert result.returncode == 0, (table, layout.__name__, result.stderr)
      assert result.stdout.splitlines() == rows, (table, layout.__name__)


def test_dump_records_survives_a_row_broken_across_lines():
  """A raw line break inside a value (real: page 71701640) must not end the statement early."""
  sql = _row_per_line_dump('redirect', [
      "71701640,0,'Victoria_(state)','','104-2,3,(6\n7),11'",
      "71701641,0,'After_the_break','',''",
  ])
  rows = _dump_records('redirect', sql).stdout.splitlines()
  assert rows[0].startswith('71701640,0,')
  assert rows[-1] == "71701641,0,'After_the_break','',''"


def test_dump_records_ignores_other_tables_and_fails_on_no_rows():
  # Rows of a different table are not this table's rows.
  assert _dump_records('page', _row_per_line_dump('redirect', DUMP_ROWS['redirect'])
                       ).returncode != 0
  # A layout it cannot read must fail the stage loudly, not yield an empty graph.
  assert _dump_records('redirect', DUMP_PREAMBLE.format('redirect')).returncode != 0


def _page_flag_sed():
  """The page-trim redirect-flag expression, exactly as buildDatabase.sh runs it."""
  with open(os.path.join(SCRIPTS_DIR, 'buildDatabase.sh')) as script:
    for line in script:
      if '{14\\}' in line and 'sed -e' in line:
        return line.strip().lstrip('|').strip().rstrip('\\').strip()
  raise AssertionError('page redirect-flag sed not found in buildDatabase.sh')


def test_page_trim_reads_page_is_redirect_not_page_is_new():
  rows = [
      # A redirect that is not new, and a new article that is not a redirect: the columns the
      # old pattern confused.
      "10,0,'AccessibleComputing',1,0,0.856935107283,'20261108211722',NULL,1367012995,111,"
      "'wikitext',NULL",
      "84949000,0,'Brand_new_article',0,1,0.1,'20261130000000','20261130000001',1,2,"
      "'wikitext',NULL",
      "12,0,'Rock_\\'n\\',_roll',0,0,1e-05,'20261127190009',NULL,1,2,'wikitext',NULL",
  ]
  trimmed = subprocess.run(
      ['bash', '-c', "sed -e $\"s/,0,'/\\t/\" | " + _page_flag_sed()],
      input='\n'.join(rows) + '\n', capture_output=True, text=True, check=True).stdout
  assert trimmed.splitlines() == [
      'AccessibleComputing\t1'.join(['10\t', '']),
      'Brand_new_article\t0'.join(['84949000\t', '']),
      "Rock_\\'n\\',_roll\t0".join(['12\t', '']),
  ]
