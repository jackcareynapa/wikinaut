"""
Validates a freshly built graph before it is published (docs/data-source.md).

Checks, failing loudly on any miss:
  1. the meta table records the expected dump date (when one is given);
  2. the pages / links / redirects tables are populated past sanity floors, so a silently
     broken build (the classic symptom of a dump-schema change is near-empty links) is caught;
  3. a well-known article resolves to a non-redirect page, and a well-known redirect resolves
     THROUGH its redirect;
  3b. the pages table's redirect flags agree with the redirects table (a dump-schema change once
     made the build read page_is_new as the redirect flag: real redirects became articles and
     every new article was pruned, with nothing else failing);
  4. the CSR arrays load against this graph (same dump) and a real search through them finds
     paths, i.e. the exact production read path works end to end.

Usage:
  python validate_graph.py <wikinaut.sqlite> <csr dir> [--expect-dump-date YYYYMMDD]
                           [--stats-out stats.json] [--min-pages N] [--min-links N]
                           [--min-redirects N] [--known-article TITLE] [--known-redirect TITLE]
                           [--search SOURCE TARGET ...]

The default floors are well under English Wikipedia's real sizes (~7M articles plus ~11M
redirects, ~7M linked pages) and are only meant to catch an obviously broken build. Lower them
for small test graphs.
"""

import argparse
import json
import os
import sqlite3
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from sdow.csr_graph import CSRGraph  # noqa: E402
from sdow.database import Database  # noqa: E402

KNOWN_ARTICLE = 'Kevin_Bacon'

# A long-standing redirect (to Computer accessibility); page ID 10, one of the oldest pages.
KNOWN_REDIRECT = 'AccessibleComputing'

# Pages flagged as redirects vs. rows in the redirects table. They differ only by redirects whose
# target is missing, so the smaller must be at least this fraction of the larger.
MIN_REDIRECT_FLAG_AGREEMENT = 0.8

# Pairs of long-lived, heavily linked articles; at least one must have a path.
SEARCH_PAIRS = (('Cat', 'Dog'), ('Kevin_Bacon', 'Philosophy'))


class ValidationError(Exception):
  pass


def _count(conn, table):
  return conn.execute('SELECT COUNT(*) FROM {0};'.format(table)).fetchone()[0]


def validate(sqlite_path, csr_dir, expect_dump_date=None,
             min_pages=5000000, min_links=4000000, min_redirects=3000000,
             known_article=KNOWN_ARTICLE, search_pairs=SEARCH_PAIRS,
             known_redirect=KNOWN_REDIRECT):
  """Validates the graph and returns a dict of stats for the build manifest.

  Raises:
    ValidationError: On the first failed check.
  """
  conn = sqlite3.connect('file:{0}?mode=ro'.format(sqlite_path), uri=True)
  stats = {
      'pages': _count(conn, 'pages'),
      'articles': conn.execute('SELECT COUNT(*) FROM pages WHERE is_redirect = 0;').fetchone()[0],
      'flagged_redirects': conn.execute(
          'SELECT COUNT(*) FROM pages WHERE is_redirect = 1;').fetchone()[0],
      'links_rows': _count(conn, 'links'),
      'redirects': _count(conn, 'redirects'),
  }
  stats['outgoing_links'] = conn.execute(
      'SELECT SUM(outgoing_links_count) FROM links;').fetchone()[0] or 0
  conn.close()
  print('[INFO] validate_graph: {0}'.format(stats))

  for name, floor in (('pages', min_pages), ('links_rows', min_links),
                      ('redirects', min_redirects)):
    if stats[name] < floor:
      raise ValidationError('{0} = {1} is below the sanity floor {2}'.format(
          name, stats[name], floor))

  flagged, table = stats['flagged_redirects'], stats['redirects']
  if min(flagged, table) < MIN_REDIRECT_FLAG_AGREEMENT * max(flagged, table):
    raise ValidationError(
        '{0} pages are flagged as redirects but the redirects table has {1} rows; the page '
        'redirect flag is probably being read from the wrong dump column'.format(flagged, table))

  with tempfile.TemporaryDirectory() as scratch:
    searches_path = os.path.join(scratch, 'searches.sqlite')
    sqlite3.connect(searches_path).close()
    database = Database(sdow_database=sqlite_path, searches_database=searches_path)

    stats['dump_date'] = database.dump_date
    stats['built_at'] = database.graph_meta.get('built_at')
    if expect_dump_date and database.dump_date != expect_dump_date:
      raise ValidationError('meta dump_date is {0}, expected {1}'.format(
          database.dump_date, expect_dump_date))

    _, title, is_redirected = database.fetch_page(known_article)
    if is_redirected:
      raise ValidationError('{0} resolved through a redirect to {1}'.format(
          known_article, title))

    if known_redirect:
      _, title, is_redirected = database.fetch_page(known_redirect)
      if not is_redirected:
        raise ValidationError('{0} is a redirect but resolved to itself ({1})'.format(
            known_redirect, title))

    graph = CSRGraph.load(csr_dir, expected_dump_date=database.dump_date)
    if graph is None:
      raise ValidationError('CSR arrays in {0} did not load against this graph'.format(csr_dir))
    database.use_link_source(graph)

    found = []
    for source, target in search_pairs:
      try:
        source_id = database.fetch_page(source)[0]
        target_id = database.fetch_page(target)[0]
      except ValueError:
        continue
      paths = database.compute_shortest_paths(source_id, target_id)
      print('[INFO] validate_graph: {0} -> {1}: {2} paths of {3} hops'.format(
          source, target, len(paths), len(paths[0]) - 1 if paths else '-'))
      if paths:
        found.append('{0}->{1}'.format(source, target))
    if not found:
      raise ValidationError('no path found for any of {0}'.format(search_pairs))
    stats['searches_ok'] = found

  return stats


def main():
  parser = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
  parser.add_argument('sqlite_path')
  parser.add_argument('csr_dir')
  parser.add_argument('--expect-dump-date')
  parser.add_argument('--stats-out')
  parser.add_argument('--min-pages', type=int, default=5000000)
  parser.add_argument('--min-links', type=int, default=4000000)
  parser.add_argument('--min-redirects', type=int, default=3000000)
  parser.add_argument('--known-article', default=KNOWN_ARTICLE)
  parser.add_argument('--known-redirect', default=KNOWN_REDIRECT,
                      help='a redirect title that must resolve through to its target')
  parser.add_argument('--search', nargs=2, action='append', metavar=('SOURCE', 'TARGET'),
                      help='a title pair to search (repeatable; replaces the defaults)')
  args = parser.parse_args()

  try:
    stats = validate(args.sqlite_path, args.csr_dir, args.expect_dump_date,
                     args.min_pages, args.min_links, args.min_redirects,
                     args.known_article, tuple(map(tuple, args.search or SEARCH_PAIRS)),
                     args.known_redirect)
  except (ValidationError, ValueError) as error:
    print('[ERROR] validate_graph: {0}'.format(error))
    sys.exit(1)

  if args.stats_out:
    with open(args.stats_out, 'w') as stats_file:
      json.dump(stats, stats_file, indent=2)
  print('[INFO] validate_graph: OK')


if __name__ == '__main__':
  main()
