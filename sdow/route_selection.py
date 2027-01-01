"""
Picks which of the equally short paths to send to a player.

A popular pair can have tens of thousands of shortest paths, most of them differing by one page.
A handful of clearly different ones is more useful than the first few the search happened to find.
"""

from collections import Counter

# How many paths a /paths response carries. The userscript draws at most this many.
MAX_RETURNED_PATHS = 6


def select_varied_paths(paths, limit=MAX_RETURNED_PATHS):
  """Returns up to limit of the provided paths, chosen to share as few pages as possible.

  The first path is always kept. Each further pick is the path whose intermediate pages appear
  least often among the picks so far, with ties going to the earlier path, so the result is
  deterministic.

  Args:
    paths: A list of lists of page IDs, all with the same first and last page.
    limit: The maximum number of paths to return.

  Returns:
    list(list(int)): The chosen paths, in the order they were picked.
  """
  if len(paths) <= limit:
    return paths

  selected = [paths[0]]
  remaining = paths[1:]
  usage = Counter(paths[0][1:-1])

  while len(selected) < limit:
    best_index = min(
        range(len(remaining)),
        key=lambda index: sum(usage[page_id] for page_id in remaining[index][1:-1]))
    best = remaining.pop(best_index)
    selected.append(best)
    usage.update(best[1:-1])

  return selected
