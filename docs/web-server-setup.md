# Wikinaut backend: production web server setup (AWS)

The Wikinaut backend is the forked `sdow` Flask API. It answers `POST /paths` (shortest-path
queries) and `GET /ok` (health check, plus the graph's dump date) over the Wikipedia link graph:
a SQLite file (`sdow.sqlite`, ~14 GB for English Wikipedia) plus memory-mapped CSR link arrays
(`csr/`, ~1.3 GB). The userscript talks to this API.

Everything runs in one AWS account and region from one CloudFormation stack
([`infra/aws/wikinaut.yaml`](../infra/aws/wikinaut.yaml)), operated with one script,
[`scripts/aws/wikinaut_aws.py`](../scripts/aws/wikinaut_aws.py). There is no SSH anywhere: all
host access goes through AWS Systems Manager (SSM).

> For **local development** against the tiny mock database (no AWS account), see
> [`CONTRIBUTING.md`](../.github/CONTRIBUTING.md). For **how the graph is built**, see
> [`data-source.md`](./data-source.md).

## Architecture

```
player ──https──▶ CloudFront (dXXXX.cloudfront.net; caching disabled, POST allowed)
                      │ http :80; the security group admits only CloudFront's origin-facing ranges
                      ▼
            EC2 t4g.small (Amazon Linux 2023, arm64, Elastic IP)
              systemd "wikinaut" ─ docker: gunicorn (this repo's Dockerfile, from ECR)
              /data = separate 50 GB gp3 EBS volume (graph, CSR arrays, search log)
              logs ─▶ CloudWatch Logs /wikinaut/api
                      ▲ load-graph (aws s3 cp over the instance role)
            S3 graphs bucket: graphs/<YYYYMMDD>/{wikinaut.sqlite, csr/, manifest.json, build.log}
                      ▲
            EC2 r6gd.2xlarge build box: launched per build, terminates itself (data-source.md)
```

| Piece | Why it is shaped this way |
| --- | --- |
| **CloudFront** | Free HTTPS on a `*.cloudfront.net` name with no domain or certificate to manage. Nothing is cached: `/paths` is a POST and `/ok` must be live. The instance never faces the internet directly. |
| **One small instance** | Neither the SQLite mmap nor the CSR arrays count against resident memory: both are file-backed and shared through the OS page cache across gunicorn's two workers. 2 GB keeps the CSR arrays fully cached. The rate limiter and paths cache are in-process, so the API is deliberately single-instance. |
| **Separate data volume** | The instance is disposable. Replacing it (for example a new AMI) reattaches `/data` with the graph and the search log intact. The volume is snapshotted if the stack is deleted. |
| **systemd + Docker** | `Restart=always` supervises gunicorn. The unit has `ConditionPathExists=/data/sdow.sqlite`, so with no graph loaded it stays down instead of crash-looping, and the host stays reachable over SSM regardless. |
| **S3 for graphs** | The instance role reads builds directly. No bucket is ever made public. |

Approximate cost in us-west-1: ~$21/month (t4g.small ~$12, EBS ~$5, public IPv4 ~$3.65,
CloudFront/S3/ECR/logs ~$1), plus ~$2 per graph build. `--api-instance-type t4g.micro` (1 GB)
halves the instance cost; the CSR arrays then no longer fit wholly in page cache.

## Prerequisites

- The AWS CLI v2, authenticated for the target account, with a default region (or pass
  `--region`/`--profile` to every command).
- Python 3 with boto3: `pip install -r scripts/aws/requirements.txt`.
- Docker, for `deploy-app` (the image is built for `linux/arm64`; native on Apple silicon).
- The [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html),
  only for `shell`.

All commands below are `python scripts/aws/wikinaut_aws.py <command>`, run from the repo root.

## Step 1: Create the stack

```bash
python scripts/aws/wikinaut_aws.py deploy-stack
```

This looks up the CloudFront origin-facing prefix list for the region, resolves the latest
Amazon Linux 2023 arm64 AMI, picks an AZ that offers both instance types, and runs
`aws cloudformation deploy`. It prints the stack outputs; **`ApiUrl`** is the public endpoint.
CloudFront takes a few minutes to propagate on first create.

Re-running it applies template changes. It keeps the instance's current AMI, because a new AMI
replaces the instance (`--refresh-ami` opts in; `/data` survives).

## Step 2: Deploy the app

```bash
python scripts/aws/wikinaut_aws.py deploy-app
```

Builds the [`Dockerfile`](../Dockerfile) for arm64, pushes it to ECR tagged with the git sha
(`<sha>-dirty-<time>` if backend files have uncommitted changes), then over SSM:

1. installs/updates the systemd unit ([`infra/aws/wikinaut.service`](../infra/aws/wikinaut.service)),
2. pulls the image,
3. seeds an empty `/data/searches.sqlite` if there is none (never overwriting one),
4. restarts the API and waits for `/ok`, if a graph is loaded.

Run it for every backend code change. On a fresh stack there is no graph yet, so the service
stays down until Step 3 (CloudFront answers 502/504 meanwhile; that is expected).

## Step 3: Build and load a graph

```bash
python scripts/aws/wikinaut_aws.py build-graph --date latest      # or --date YYYYMMDD
python scripts/aws/wikinaut_aws.py build-status --date <YYYYMMDD>  # progress; ~2-3 h total
python scripts/aws/wikinaut_aws.py load-graph --date <YYYYMMDD>
```

`build-graph` is described in [`data-source.md`](./data-source.md#building-on-aws). It only
publishes a build that passed validation, with `manifest.json` written last as the completion
marker. `build-status` with no `--date` lists every build and whether it completed.

`load-graph` refuses a build with no manifest, then on the host
([`infra/aws/host_load_graph.sh`](../infra/aws/host_load_graph.sh)):

1. downloads the build to `/data/staging/<date>/` and checks every file's size and sha256
   against the manifest;
2. stops the API, moves the live `sdow.sqlite` and `csr/` to `/data/previous/`, and moves the
   staged files into place. **The build's `wikinaut.sqlite` becomes `sdow.sqlite` here**: the
   build and the app deliberately use different names;
3. starts the API and waits for `/ok` to report the new `graph_date`. If it doesn't, the
   previous graph is put back automatically.

Downtime is the stop/start, about 10-20 seconds. The SQLite graph and the CSR arrays always
travel together from the same build, and the server refuses arrays stamped with a different dump
than its graph (it falls back to the SQLite links table and logs a warning).

To undo a load: `python scripts/aws/wikinaut_aws.py rollback-graph` swaps the live graph with
`/data/previous/` (run it again to swap back). Only one previous generation is kept; the next
load replaces it.

## Step 4: Verify

Run this after every deploy or load:

```bash
API=$(aws cloudformation describe-stacks --stack-name wikinaut \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)
curl $API/ok                                    # {"graph_date": "YYYY-MM-DD", "timestamp": ...}
curl -X POST $API/paths -H 'content-type: application/json' -d '{"source":"Cat","target":"Dog"}'
curl -i -X POST $API/paths -H 'content-type: application/json' -d '{}'   # HTTP 400, "code"
python scripts/aws/wikinaut_aws.py logs --since 10m --no-follow | grep CSR
```

`/ok` must show the graph date you loaded, the `Cat`→`Dog` query must return a `paths` array,
the malformed request must come back as a `400` with a `code` field (not a `500`), and the logs
should say `Serving links from CSR arrays in ./csr (dump <date>; ...)` rather than the fallback
line. `status` prints the stack outputs, the host state, and the public `/ok` in one go.

## Step 5: Point the userscript at it

The userscript defaults to the hosted API: `CONFIG.apiBaseUrl` in
[`src/config.js`](../src/config.js), plus the matching `@connect` host in
[`src/header.js`](../src/header.js). If `ApiUrl` changes (for example a recreated
distribution), update both, add the old URL to `CONFIG.retiredApiBaseUrls` (a player's saved
override naming a retired URL then reads as unset), bump `@version`, and run
`python scripts/build_userscript.py`.

Anyone can override the backend at runtime via the console's **Settings → Backend URL**, which is
how you point at a local `flask run` during development (see
[`CONTRIBUTING.md`](../.github/CONTRIBUTING.md)). Two constraints there:

- The URL must be `https://`, or `http://` on `localhost`/`127.0.0.1`. Every charted course sends
  the player's current and destination article titles to it, so plaintext to a remote host is
  rejected.
- `@connect` lists only the hosted API, `en.wikipedia.org`, and `localhost`. Pointing at any other
  host makes the userscript manager prompt for approval on the first call, which is intentional:
  a wildcard `@connect` would grant the script access to every host without asking.

## Operating it

| Task | Command |
| --- | --- |
| Live logs | `python scripts/aws/wikinaut_aws.py logs` (`--since 2h`, `--no-follow`) |
| Shell on the host | `python scripts/aws/wikinaut_aws.py shell` |
| Restart the API | `shell`, then `sudo systemctl restart wikinaut` |
| Container status | `shell`, then `sudo systemctl status wikinaut` / `sudo docker logs wikinaut` |
| Replace the search log | `python scripts/aws/wikinaut_aws.py import-searches ./searches.sqlite` (the old one is kept beside it). A copy taken from a running server has its newest rows in a `searches.sqlite-wal` beside it: keep that file next to the copy and the command folds it in. |
| Everything at a glance | `python scripts/aws/wikinaut_aws.py status` |

Image rollback: re-run `deploy-app` from the older commit, or on the host point
`/etc/wikinaut/image.env` at an older tag (ECR keeps the last 10) and restart the service.

If the host fails a system status check, a CloudWatch alarm runs EC2's recover action on it.

## Security notes

- **No inbound access except CloudFront.** The API's security group admits TCP 80 only from the
  `com.amazonaws.global.cloudfront.origin-facing` managed prefix list. The build box admits
  nothing. There is no SSH key or port 22; shells go through SSM.
- **Only OUR distribution may search.** That prefix list covers every CloudFront distribution,
  other accounts' included, so the distribution also sends a secret `X-Origin-Verify` header (the
  SSM parameter `/wikinaut/origin-secret`, created by `deploy-stack` on first run). `deploy-app`
  hands it to the container as `WIKINAUT_ORIGIN_SECRET` (`/etc/wikinaut/app.env`, mode 600), and
  the app answers `/paths` without it with a 403 `forbidden`. `/ok` stays open for the host's own
  health checks. To rotate it, put a new value in the parameter, then run `deploy-stack` and
  `deploy-app` back to back (searches get 403s in between).
- **No public bucket.** The API's instance role can read `graphs/*` and nothing else; the build
  box's role can read `src/*` and write `graphs/*`. Instances require IMDSv2.
- **CloudFront to origin is plain HTTP.** Viewer traffic is HTTPS; the hop from CloudFront to the
  instance runs over AWS's network unencrypted. The payload is two public article titles.
- The API is unauthenticated and read-only over a public dataset. Abuse is bounded in the app: an
  8 KB request-body cap, a 256-character title cap, and a per-client-IP rate limit on `/paths`
  (see `sdow/server.py`). Behind CloudFront `remote_addr` is an edge server, so the limiter keys on
  the `CloudFront-Viewer-Address` header, which CloudFront sets itself, and which is trusted only
  on requests carrying the origin secret. Off CloudFront it uses the **last** `X-Forwarded-For`
  entry (the one a proxy appended); the earlier entries are caller-controlled. IPv6 clients are
  keyed by their /64, since one subscriber routinely holds a whole /64. Counters are per gunicorn worker,
  so the effective ceiling is `workers x limit`; that is deliberate, since a shared counter would
  mean running Redis for a single-instance app.
- The search log records page IDs, timing, and result counts only, with no caller identity, and
  rows older than 90 days are pruned automatically.

## Backups

The graph is fully reproducible (rebuild per [`data-source.md`](./data-source.md)), and every
build stays in S3. `searches.sqlite` (the historical search log) is the only non-reproducible
data, and it isn't required to run the service. To snapshot it with everything else on `/data`:

```bash
aws ec2 create-snapshot --volume-id <DataVolumeId from status> --description "wikinaut /data"
```

## Tearing it down

`aws cloudformation delete-stack --stack-name wikinaut` removes everything except the graphs
bucket (retained; empty and delete it by hand) and leaves a final snapshot of the data volume.
