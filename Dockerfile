# Wikinaut backend: Flask + gunicorn API answering shortest-path queries over the Wikipedia
# link graph.
#
# The ~14GB SQLite graph is intentionally NOT baked into the image; it lives on the host's data
# volume, mounted at /data (see infra/aws/wikinaut.service and docs/web-server-setup.md). Running gunicorn with
# `--chdir /data` makes server.py's relative './sdow.sqlite' / './searches.sqlite' resolve onto
# that volume, while `--pythonpath /app` keeps the `sdow` package importable.
FROM python:3.12-slim

WORKDIR /app

# Install Python dependencies first for better layer caching.
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Application code and SQL schemas (the schemas are used to seed searches.sqlite on the volume).
COPY sdow/ ./sdow/
COPY sql/ ./sql/

EXPOSE 8080

# Serve the API. gunicorn runs from /data so server.py's relative './sdow.sqlite' /
# './searches.sqlite' resolve onto the mounted volume; --pythonpath /app keeps the `sdow`
# package importable. Without a graph on /data the app exits at import, so the host's systemd unit
# only starts it once one is loaded (infra/aws/wikinaut.service).
CMD ["gunicorn", \
     "--chdir", "/data", \
     "--pythonpath", "/app", \
     "--bind", "0.0.0.0:8080", \
     "--workers", "2", \
     "--timeout", "120", \
     "sdow.server:app"]