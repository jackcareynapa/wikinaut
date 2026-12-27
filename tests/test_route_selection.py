"""
Tests for picking a varied handful of routes out of every equally short one, and for the search's
duplicate check. Neither needs a graph on disk.
"""

import time


class FakeLinks:
  """A link source over a plain {page: [neighbors]} dict. Neighbor lists may repeat a page."""

  def __init__(self, outgoing):
    self.outgoing = outgoing
    self.incoming = {}
    for source, targets in outgoing.items():
      for target in targets:
        self.incoming.setdefault(target, []).append(source)

  def fetch_outgoing_links_count(self, page_ids):
    return sum(len(self.outgoing.get(page_id, [])) for page_id in page_ids)

  def fetch_incoming_links_count(self, page_ids):
    return sum(len(self.incoming.get(page_id, [])) for page_id in page_ids)

  def fetch_outgoing_links(self, page_ids):
    return [(page_id, self.outgoing.get(page_id, [])) for page_id in list(page_ids)]

  def fetch_incoming_links(self, page_ids):
    return [(page_id, self.incoming.get(page_id, [])) for page_id in list(page_ids)]


def test_few_paths_are_returned_unchanged():
  from sdow.route_selection import select_varied_paths
  paths = [[1, page, 9] for page in range(2, 8)]
  assert select_varied_paths(paths) == paths
  assert select_varied_paths([]) == []


def test_many_paths_are_cut_to_the_limit_starting_with_the_first():
  from sdow.route_selection import select_varied_paths
  paths = [[1, page, 99] for page in range(2, 40)]
  selected = select_varied_paths(paths)
  assert len(selected) == 6
  assert selected[0] == paths[0]
  assert len(set(map(tuple, selected))) == 6
  assert len(select_varied_paths(paths, limit=2)) == 2


def test_distinct_routes_beat_near_copies():
  from sdow.route_selection import select_varied_paths
  near_copies = [[1, 2, page, 99] for page in range(10, 30)]
  distinct = [[1, 3, 40, 99], [1, 4, 41, 99]]
  selected = select_varied_paths(near_copies + distinct, limit=3)
  assert selected == [near_copies[0]] + distinct


def test_selection_is_repeatable():
  from sdow.route_selection import select_varied_paths
  paths = [[1, a, b, 99] for a in range(2, 9) for b in range(20, 30)]
  assert select_varied_paths(paths) == select_varied_paths([list(path) for path in paths])


def test_selection_stays_fast_for_popular_pairs():
  from sdow.route_selection import select_varied_paths
  paths = [[1, a, b, c, 999999] for a in range(2, 52) for b in range(100, 150)
           for c in range(200, 220)]
  assert len(paths) == 50000
  start = time.perf_counter()
  select_varied_paths(paths)
  assert time.perf_counter() - start < 1


def test_repeated_links_do_not_repeat_paths():
  from sdow.breadth_first_search import breadth_first_search
  links = FakeLinks({1: [2, 2, 3], 2: [9, 9], 3: [9]})
  assert sorted(breadth_first_search(1, 9, links)) == [[1, 2, 9], [1, 3, 9]]


def test_search_with_many_paths_is_not_quadratic():
  from sdow.breadth_first_search import breadth_first_search
  first, second = range(1000, 1150), range(2000, 2150)
  graph = {1: list(first)}
  graph.update({page: list(second) for page in first})
  graph.update({page: [9] for page in second})
  start = time.perf_counter()
  paths = breadth_first_search(1, 9, FakeLinks(graph))
  assert len(paths) == 150 * 150
  assert time.perf_counter() - start < 2
