import os
import sqlite3
import sys
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from build_csr_graph import build_csr  # noqa: E402

cwd = os.path.dirname(__file__)
mock_sdow_database_filename = os.path.join(cwd, '../sdow/sdow.sqlite')
mock_searches_database_filename = os.path.join(cwd, '../sdow/searches.sqlite')
searches_database_sql_filename = os.path.join(cwd, '../sql/createSearchesTable.sql')
meta_database_sql_filename = os.path.join(cwd, '../sql/createMetaTable.sql')

# The dump date the mock graph claims to be built from (tests assert on it via /ok).
MOCK_DUMP_DATE = '20240701'

print('[INFO] Creating mock SDOW database: {0}'.format(mock_sdow_database_filename))

conn = sqlite3.connect(mock_sdow_database_filename)


# Create pages table.
conn.execute('DROP TABLE IF EXISTS pages')
conn.execute('CREATE TABLE pages(id INTEGER PRIMARY KEY, title TEXT, is_redirect INT)')

prod_page_ids = {
    1: '22770',
    2: '64516',
    3: '208157',
    4: '208161',
    5: '6412297',
    6: '208171',
    7: '208159',
    8: '208174',
    9: '173457',
    10: '208151',
    11: '208156',
    12: '208155',
    13: '37231',
    14: '19223527',
    15: '208252',
    16: '208254',
    17: '208288',
    18: '208294',
    19: '208292',
    20: '208259',
    21: '209248',
    22: '362193',
    23: '362203',
    24: '362201',
    25: '362204',
    26: '362205',
    27: '369235',
    28: '362213',
    29: '362212',
    # Redirects
    30: '341668',
    31: '392390',
    32: '391918',
    33: '305606',
    34: '391919',
    35: '379525',
}

for i in range(1, 36):
  if i <= 10:
    page_name = '{0}'.format(i)
  else:
    page_name = '{0}_(number)'.format(i)

  is_redirect = 0 if i < 30 else 1

  conn.execute('INSERT INTO pages VALUES (?, ?, ?);',
               (prod_page_ids[i], page_name, is_redirect))


# Create redirects table.
conn.execute('DROP TABLE IF EXISTS redirects')
conn.execute(
    'CREATE TABLE redirects(source_id INTEGER PRIMARY KEY, target_id INTEGER NOT NULL)')

for i in range(30, 35):
  conn.execute('INSERT INTO redirects VALUES (?, ?);',
               (prod_page_ids[i], prod_page_ids[1]))


# Create links table.
conn.execute('DROP TABLE IF EXISTS links')
conn.execute(
    'CREATE TABLE links(id INTEGER PRIMARY KEY, outgoing_links_count INTEGER, '
    'incoming_links_count INTEGER, outgoing_links TEXT, incoming_links TEXT);')

forward_links = [
    (1, [2, 4, 5, 10]),
    (2, [1, 3, 10]),
    (3, [4, 11]),
    (4, [1, 6, 9]),
    (5, [6]),
    (6, []),
    (7, [8]),
    (8, [7]),
    (9, [3]),
    (10, []),
    (11, [12]),
    (12, []),
    (13, [12]),
    (14, []),
    (15, [16, 17]),
    (16, [17, 18]),
    (17, [18]),
    (18, [19]),
    (19, [20]),
    (20, []),
]

backward_links = defaultdict(list)
for source_page_id, outgoing_links in forward_links:
  for target_page_id in outgoing_links:
    backward_links[target_page_id].append(source_page_id)

for page_id, outgoing_links in forward_links:
  incoming_links = backward_links[page_id]

  outgoing_links_count = len(outgoing_links)
  incoming_links_count = len(incoming_links)

  outgoing_links = [prod_page_ids[i] for i in outgoing_links]
  outgoing_links = '|'.join(outgoing_links)

  incoming_links = [prod_page_ids[i] for i in incoming_links]
  incoming_links = '|'.join(incoming_links)

  conn.execute('INSERT INTO links VALUES (?, ?, ?, ?, ?);',
               (prod_page_ids[page_id], outgoing_links_count, incoming_links_count,
                outgoing_links, incoming_links))

# Stamp the mock graph like a real build does (sql/createMetaTable.sql), so /ok's graph_date and
# the CSR dump-date check run the production path in local dev and tests.
conn.execute('DROP TABLE IF EXISTS meta')
with open(meta_database_sql_filename) as meta_schema:
  conn.executescript(meta_schema.read())
conn.execute('INSERT INTO meta (key, value) VALUES (?, ?), (?, ?);',
             ('dump_date', MOCK_DUMP_DATE, 'built_at', '2024-07-02T00:00:00Z'))

conn.commit()
conn.close()

print('[INFO] Successfully created mock SDOW database: {0}'.format(mock_sdow_database_filename))

# Build the CSR link arrays beside the mock database so local dev and tests exercise the same
# CSR-backed search path as production (sdow/server.py loads ./csr relative to sdow/).
mock_csr_directory = os.path.join(cwd, '../sdow/csr')
build_csr(mock_sdow_database_filename, mock_csr_directory)


print('[INFO] Creating mock searches database: {0}'.format(mock_searches_database_filename))

# Recreate from scratch so re-running this script yields a clean mock log rather than appending
# to whatever a previous local session left behind.
if os.path.exists(mock_searches_database_filename):
  os.remove(mock_searches_database_filename)

conn = sqlite3.connect(mock_searches_database_filename)

# Create the searches table by running the shared schema file through the sqlite3 module (no
# sqlite3 CLI needed); the schema is pure SQL, so executescript handles it directly. This is the
# same table the production searches.sqlite is seeded with (see docs/web-server-setup.md).
with open(searches_database_sql_filename) as searches_schema:
  conn.executescript(searches_schema.read())
conn.commit()
conn.close()

print('[INFO] Successfully created mock searches database: {0}'.format(
    mock_searches_database_filename))
