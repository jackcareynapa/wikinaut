#!/bin/bash

# Reads a MySQL dump of one Wikipedia table on stdin and writes its rows to stdout, one per line,
# with the surrounding parentheses and separators removed:
#
#   INSERT INTO `redirect` VALUES (10,0,'A','',''),(13,0,'B','','');     (one-line layout)
#
#   INSERT INTO `redirect` VALUES                                         (row-per-line layout,
#   (10,0,'A','',''),                                                      Wikimedia dumps since
#   (13,0,'B','','');                                                      late 2026)
#
# both become:
#
#   10,0,'A','',''
#   13,0,'B','',''
#
# Usage: pigz -dc enwiki-<date>-redirect.sql.gz | ./dump_records.sh redirect
#
# Wikimedia has changed the dump layout without notice before (this script exists because the
# row-per-line layout silently matched nothing in the old inline sed). Every trim stage in
# buildDatabase.sh goes through here so a layout change is handled, and tested, in one place
# (tests/test_build_scripts.py).
#
# Portable across GNU and BSD sed: the newline in the split is a literal one, not "\n".

set -euo pipefail

if [ $# -ne 1 ]; then
  echo "Usage: $0 <table name>" >&2
  exit 1
fi
TABLE=$1

# 1. Keep only this table's rows: the rest of its INSERT line (nothing, in the row-per-line
#    layout), then each following "(" line until the statement's closing ";". Schema, comments,
#    SET lines, and any other table's rows are dropped.
# 2. Split one-line INSERTs into one row per line.
# 3. Strip each row's opening "(" and its closing ")," / ");" (the last row of an INSERT).
# 4. Drop empty lines. grep exits non-zero when nothing is left, so a layout this script cannot
#    read fails the build stage under pipefail instead of yielding an empty graph.
awk -v insert="INSERT INTO \`$TABLE\` VALUES" '
  index($0, insert) == 1 {
    rest = substr($0, length(insert) + 1)
    sub(/^ +/, "", rest)
    if (rest != "") print rest
    in_insert = (rest !~ /;$/)
    next
  }
  # Inside a statement, a line not starting with "(" is the tail of a row whose value held a raw
  # line break (e.g. page 71701640). Skip it and stay in the statement: ending it here would
  # silently drop every row after the broken one. The statement ends at its closing ";".
  in_insert {
    if (/^\(/) print
    if (/;$/) in_insert = 0
  }
' \
  | sed -e 's/),(/\'$'\n/g' \
  | sed -e 's/^(//' -e 's/)[,;]$//' \
  | grep -v '^$'
