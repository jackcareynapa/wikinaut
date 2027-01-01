"""
Server web framework.
"""

import hmac
import ipaddress
import logging
import os
import sqlite3
import time

from flask_cors import CORS
from flask_compress import Compress
from flask_limiter import Limiter
from flask import Flask, request, jsonify

from sdow.csr_graph import CSRGraph
from sdow.database import Database
from sdow.helpers import InvalidRequest, is_str
from sdow.route_selection import select_varied_paths

# Log a warning for any /paths query slower than this. Observability only — does not change
# search behavior or cap query time; the BFS algorithm itself is untouched.
SLOW_QUERY_THRESHOLD_SECONDS = 2.0

# The API is public and unauthenticated, and every accepted /paths request runs a bidirectional
# BFS over a multi-million-page graph, so the resource being protected is CPU on a small shared
# machine. The three limits below bound, in order: how much of a request body is read at all,
# how long a title may be, and how many searches one client may run.

# A /paths body is two short titles; 8 KB is generous. Flask rejects anything larger with a 413
# before request.get_json parses it, which also keeps oversized payloads out of the exception
# logger below (it records request.data).
MAX_REQUEST_BYTES = 8 * 1024

# Wikipedia's own limit is 255 bytes; anything longer cannot name a real page.
MAX_TITLE_LENGTH = 256

# Generous enough that no human playing Wikinaut will notice: charting a course is one request,
# and the userscript caches per-route lookups.
PATHS_RATE_LIMIT = '30 per minute, 500 per hour'

# Shared secret CloudFront adds to every origin request as X-Origin-Verify (see
# infra/aws/wikinaut.yaml). The origin's security group admits CloudFront as a whole, which
# includes distributions in other accounts, so this is what proves a request came through OUR
# distribution, and only then is its CloudFront-Viewer-Address worth trusting. Unset (local
# dev, tests, self-hosting without CloudFront) disables the check.
ORIGIN_SECRET = os.environ.get('WIKINAUT_ORIGIN_SECRET') or None
ORIGIN_SECRET_HEADER = 'X-Origin-Verify'

# IPv6 clients are rate-limited per /64: a single subscriber is routinely handed a whole /64
# (or more), so keying on the full address would give one client 2^64 fresh buckets.
IPV6_LIMIT_PREFIX = 64

# Without this, INFO-level messages (the CSR-vs-fallback line below, slow-query context, ...)
# are silently dropped under gunicorn: Python's last-resort handler only emits WARNING+.
logging.basicConfig(level=logging.INFO)

# Connect to the SDOW database. BFS neighbor lookups prefer the memory-mapped CSR arrays
# (./csr resolves to /data/csr under gunicorn's --chdir /data); when the arrays are absent, or
# were built from a different dump than this graph, CSRGraph.load returns None and the SQLite
# links table serves them instead.
database = Database(sdow_database='./sdow.sqlite', searches_database='./searches.sqlite')
database.use_link_source(CSRGraph.load('./csr', expected_dump_date=database.dump_date))

# Initialize the Flask app.
app = Flask(__name__)

app.config['JSONIFY_PRETTYPRINT_REGULAR'] = False
app.config['MAX_CONTENT_LENGTH'] = MAX_REQUEST_BYTES

# Add support for cross-origin requests.
CORS(app)

# Add gzip compression.
Compress(app)


def _has_origin_secret():
  '''Whether the request carries this deployment's CloudFront origin secret.'''
  presented = request.headers.get(ORIGIN_SECRET_HEADER, '')
  return hmac.compare_digest(presented.encode(), ORIGIN_SECRET.encode())


def _limiter_key(address):
  '''Collapses an IPv6 address to its /64 network; IPv4 (and unparseable values) pass through.'''
  try:
    parsed = ipaddress.ip_address(address)
  except ValueError:
    return address
  if parsed.version == 4:
    return str(parsed)
  if parsed.ipv4_mapped is not None:
    return str(parsed.ipv4_mapped)
  return str(ipaddress.ip_network('{0}/{1}'.format(parsed, IPV6_LIMIT_PREFIX), strict=False))


def client_ip():
  '''Returns the rate-limiter key for the calling client: its IP, or its IPv6 /64.

  The app runs behind CloudFront, so remote_addr is a CloudFront edge, not the caller; keying
  the rate limiter on it would lump every user into a single bucket. CloudFront sends the real
  peer as CloudFront-Viewer-Address ("<ip>:<port>"; IPv6 addresses contain colons too, so only
  the last one separates the port). CloudFront sets that header itself, but any distribution can
  reach the origin, so it is only trusted on requests carrying the origin secret (when one is
  configured; /paths rejects requests without it anyway).

  X-Forwarded-For is the fallback for other single-proxy deployments. Take the LAST entry: it is
  the one the proxy appended. Everything before it was supplied by the caller and can say
  anything, so keying on the first entry would let one client mint a fresh bucket per request.
  '''
  viewer_address = request.headers.get('CloudFront-Viewer-Address')
  if viewer_address and (ORIGIN_SECRET is None or _has_origin_secret()):
    return _limiter_key(viewer_address.rsplit(':', 1)[0])

  forwarded_for = request.headers.get('X-Forwarded-For')
  if forwarded_for:
    return _limiter_key(forwarded_for.split(',')[-1].strip())

  return _limiter_key(request.remote_addr or 'unknown')


# Per-client throttle on the expensive endpoint. Storage is in-process, so each gunicorn
# worker counts separately and the effective limit is (workers x PATHS_RATE_LIMIT); that is
# accepted deliberately, since a shared store would mean running Redis for a single-machine
# app. Only /paths is limited: /ok must stay free for health checks and graph-date lookups.
limiter = Limiter(key_func=client_ip, app=app, storage_uri='memory://')


@app.before_request
def require_origin_secret():
  '''Rejects /paths requests that did not come through this deployment's CloudFront.

  /ok stays open: it is cheap, and the host's own health checks call it on localhost.
  '''
  if ORIGIN_SECRET is None or request.path == '/ok':
    return None
  if not _has_origin_secret():
    return jsonify({
        'error': 'Requests must come through the Wikinaut API endpoint.',
        'code': 'forbidden',
    }), 403
  return None


@app.errorhandler(500)
@app.errorhandler(Exception)
def unhandled_exception_handler(error):
  '''Unhandled exception handler.'''
  # MAX_CONTENT_LENGTH already bounds the body at 8 KB; truncate again here so the log line
  # stays readable and a near-limit body cannot dominate the log stream.
  logging.exception('Internal server error: %s', {
      'error': error,
      'data': request.data[:512]
  }, stack_info=True)

  return jsonify({
      'error': 'An unexpected internal server error occurred. Please try again.',
      'code': 'internal',
  }), 500


@app.errorhandler(404)
def route_not_found_handler(error):
  '''Route not found handler.'''
  logging.debug('Route not found: {0} {1}'.format(request.method, request.path))
  return jsonify({
      'error': 'Route not found: {0} {1}'.format(request.method, request.path),
      'code': 'not-found',
  }), 404


@app.errorhandler(405)
def method_not_allowed_handler(error):
  '''Method not allowed handler.

  Reported separately from 404 so that POST-only /paths tells a caller the route exists but
  the method is wrong, rather than claiming the route is missing.
  '''
  return jsonify({
      'error': 'Method not allowed: {0} {1}'.format(request.method, request.path),
      'code': 'method-not-allowed',
  }), 405


@app.errorhandler(413)
def request_too_large_handler(error):
  '''Request body larger than MAX_CONTENT_LENGTH.'''
  return jsonify({
      'error': 'Request body must be smaller than {0} bytes.'.format(MAX_REQUEST_BYTES),
      'code': 'request-too-large',
  }), 413


@app.errorhandler(429)
def rate_limit_handler(error):
  '''Rate limit exceeded.'''
  return jsonify({
      'error': 'Too many searches. Please wait a moment and try again.',
      'code': 'rate-limited',
  }), 429


@app.errorhandler(InvalidRequest)
def invalid_request_handler(error):
  '''Invalid request handler.'''
  response = jsonify(error.to_dict())
  response.status_code = error.status_code
  return response


def _require_title(payload, field_name):
  '''Extracts and validates a non-empty string title from the request payload.

  Raises:
    InvalidRequest: If the field is missing, not a non-empty string, or too long to name a
      real Wikipedia page.
  '''
  value = payload.get(field_name)
  if not is_str(value) or not value.strip():
    raise InvalidRequest(
        'Request must include a non-empty "{0}" page title.'.format(field_name),
        code='bad-request')
  if len(value) > MAX_TITLE_LENGTH:
    raise InvalidRequest(
        'The "{0}" page title must be at most {1} characters.'.format(
            field_name, MAX_TITLE_LENGTH),
        code='bad-request')
  return value


def _graph_date():
  '''The graph's dump date as YYYY-MM-DD, or None when the graph does not record one.'''
  dump_date = database.dump_date
  if not dump_date or len(dump_date) != 8 or not dump_date.isdigit():
    return None
  return '{0}-{1}-{2}'.format(dump_date[:4], dump_date[4:6], dump_date[6:])


@app.route('/ok', methods=['GET'])
def ok_endpoint():
  '''Health check endpoint.

  Also reports graph_date, the Wikipedia dump the graph was built from, which the userscript
  shows players as the star-chart date. timestamp is the server clock, kept for compatibility;
  it says nothing about the graph's age.
  '''
  response = {
      'timestamp': int(round(time.time() * 1000))
  }
  graph_date = _graph_date()
  if graph_date:
    response['graph_date'] = graph_date
  return jsonify(response)


@app.route('/paths', methods=['POST'])
@limiter.limit(PATHS_RATE_LIMIT)
def shortest_paths_route():
  """Endpoint which returns a list of shortest paths between two Wikipedia pages.

    Args:
      source: The title of the page at which to start the search.
      target: The title of the page at which to end the search.

    Returns:
      dict: A JSON-ified dictionary containing up to 6 varied shortest paths (represented by a
            list of lists of page IDs), the corresponding pages data (represented by a dictionary
            of page IDs), and pathsCount, the total number of shortest paths that exist.

    Raises:
      InvalidRequest: If either of the provided titles correspond to pages which do not exist.
  """
  start_time = time.time()

  # A missing/non-JSON body or wrong Content-Type must not escape as a raw KeyError/TypeError
  # (which would fall through to the generic 500 handler); require it explicitly and reject it
  # as a 400 with a clear message.
  payload = request.get_json(silent=True)
  if not isinstance(payload, dict):
    raise InvalidRequest('Request body must be valid JSON.', code='no-content-type')

  source = _require_title(payload, 'source')
  target = _require_title(payload, 'target')

  try:
    # Look up the IDs for each page.
    try:
      (source_page_id, source_page_title, is_source_redirected) = database.fetch_page(source)
    except ValueError:
      raise InvalidRequest(
          'Start page "{0}" does not exist. Please try another search.'.format(source),
          code='page-not-found')

    try:
      (target_page_id, target_page_title, is_target_redirected) = database.fetch_page(target)
    except ValueError:
      raise InvalidRequest(
          'End page "{0}" does not exist. Please try another search.'.format(target),
          code='page-not-found')

    # Compute the shortest paths.
    paths = database.compute_shortest_paths(source_page_id, target_page_id)
  except sqlite3.Error as error:
    # Tagged distinctly from the generic exception handler so DB trouble (locked/corrupt/disk
    # full) is easy to tell apart from a code bug in the logs.
    logging.exception('[sqlite] database error while serving /paths: %s', error)
    raise InvalidRequest(
        'An unexpected internal server error occurred. Please try again.',
        status_code=500, code='internal')

  duration = time.time() - start_time
  if duration > SLOW_QUERY_THRESHOLD_SECONDS:
    logging.warning(
        'Slow /paths query (%.2fs): %s -> %s', duration, source_page_id, target_page_id)

  response = {
      'sourcePageTitle': source_page_title,
      'targetPageTitle': target_page_title,
      'isSourceRedirected': is_source_redirected,
      'isTargetRedirected': is_target_redirected,
      'pathsCount': len(paths),
  }

  # No paths found.
  if len(paths) == 0:
    logging.info('No paths found from {0} to {1}'.format(source_page_id, target_page_id))
    response['paths'] = []
    response['pages'] = {}
  # Paths found
  else:
    returned_paths = select_varied_paths(paths)

    # Get a list of all IDs.
    page_ids_set = set()
    for path in returned_paths:
      for page_id in path:
        page_ids_set.add(page_id)

    response['paths'] = returned_paths
    # Titles come straight from the local pages table — no live Wikipedia call in the request
    # path. jsonify stringifies the integer keys, so the wire shape is unchanged.
    response['pages'] = database.fetch_page_titles(page_ids_set)

  try:
    database.insert_result({
      'source_id': source_page_id,
      'target_id': target_page_id,
      'duration': duration,
      'paths': paths,
    })
  except sqlite3.Error as e:
    logging.warning('[sqlite] failed to insert search result: {0}'.format(e))
  except Exception as e:
    # Log the error and continue; a logging failure must not fail an otherwise-successful search.
    logging.error('An unexpected error occurred while inserting result: {0}'.format(e))

  return jsonify(response)
