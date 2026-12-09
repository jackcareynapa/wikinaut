"""
Operates Wikinaut's AWS deployment. The runbook is docs/web-server-setup.md; the
infrastructure is infra/aws/wikinaut.yaml (one CloudFormation stack).

  deploy-stack     create/update the stack (network, S3, ECR, API host, CloudFront, build template)
  deploy-app       build the API image, push it to ECR, and (re)start it on the API host
  build-graph      launch a self-terminating EC2 box that builds a graph from a Wikipedia dump
  build-status     show a build's progress (or list all builds)
  load-graph       swap a finished build onto the API host
  rollback-graph   swap the live graph with the previous one
  import-searches  replace the API host's search log with a local searches.sqlite
  status           stack outputs, host state, and the public /ok
  logs             tail the API logs (CloudWatch)
  shell            open an SSM shell on the API host

Requires the AWS CLI (logs/shell/deploy-stack shell out to it), boto3
(pip install -r scripts/aws/requirements.txt), Docker for deploy-app, and the Session Manager
plugin for shell. Credentials and region come from the usual AWS config; override with
--profile / --region.
"""

import argparse
import base64
import datetime
import json
import os
import re
import secrets
import shlex
import shutil
import subprocess
import sqlite3
import sys
import tempfile
import time
import urllib.request

import boto3
from botocore.exceptions import ClientError

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
INFRA_DIR = os.path.join(REPO_ROOT, 'infra', 'aws')
TEMPLATE_PATH = os.path.join(INFRA_DIR, 'wikinaut.yaml')

DEFAULT_STACK = 'wikinaut'
API_AMI_PARAMETER = '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64'
CLOUDFRONT_PREFIX_LIST = 'com.amazonaws.global.cloudfront.origin-facing'

# Wikimedia asks automated clients for a descriptive User-Agent; keep it generic.
USER_AGENT = 'wikinaut-ops/1.0 (+https://github.com/jackcareynapa/wikinaut)'
DUMPS_URL = 'https://dumps.wikimedia.org/enwiki/'
REQUIRED_DUMP_JOBS = ('pagetable', 'pagelinkstable', 'linktargettable', 'redirecttable')

# Paths whose committed state a graph build is made from; a build from a dirty tree would not
# be reproducible from the git sha recorded in its manifest.
BUILD_SOURCE_PATHS = ('scripts', 'sdow', 'sql', 'infra', 'requirements.txt')

# SSM parameter holding the secret CloudFront sends to the origin as X-Origin-Verify. Only our
# distribution knows it, so the app can tell our traffic from other distributions' (the security
# group necessarily admits all of CloudFront).
ORIGIN_SECRET_PARAMETER = '/wikinaut/origin-secret'

BUILD_MAX_HOURS = 8

# Tried in order when the launch template's type has no capacity in the subnet's AZ. Each needs
# ~64 GB of RAM, an NVMe instance-store disk of 250 GB or more, arm64, and at most 8 vCPUs (the
# default on-demand vCPU quota of 16, minus the API host).
BUILD_FALLBACK_INSTANCE_TYPES = ('r7gd.2xlarge',)
SEARCHES_IMPORT_KEY = 'graphs/_imports/searches.sqlite'


def info(message):
  print('[INFO] {0}'.format(message), flush=True)


def fail(message):
  print('[ERROR] {0}'.format(message), file=sys.stderr, flush=True)
  sys.exit(1)


def run(command, **kwargs):
  """Runs a command, echoing it, and exits on failure."""
  print('$ ' + ' '.join(shlex.quote(part) for part in command), flush=True)
  result = subprocess.run(command, **kwargs)
  if result.returncode != 0:
    fail('command failed with exit code {0}'.format(result.returncode))
  return result


def git(*args):
  return subprocess.run(['git'] + list(args), cwd=REPO_ROOT, check=True,
                        capture_output=True, text=True).stdout.strip()


def http_get(url, timeout=15):
  request = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
  with urllib.request.urlopen(request, timeout=timeout) as response:
    return response.read().decode('utf-8')


class Aws(object):
  """The boto3 clients and stack lookups every command shares."""

  def __init__(self, args):
    self.args = args
    self.session = boto3.Session(profile_name=args.profile, region_name=args.region)
    self.region = self.session.region_name
    if not self.region:
      fail('No AWS region configured; pass --region.')
    self.stack_name = args.stack
    self._outputs = None

  def client(self, name):
    return self.session.client(name)

  def cli_base(self):
    """Global flags for shelling out to the AWS CLI with the same profile and region."""
    base = ['aws', '--region', self.region]
    if self.args.profile:
      base += ['--profile', self.args.profile]
    return base

  def describe_stack(self):
    try:
      return self.client('cloudformation').describe_stacks(StackName=self.stack_name)['Stacks'][0]
    except ClientError as error:
      if 'does not exist' in str(error):
        return None
      raise

  @property
  def outputs(self):
    if self._outputs is None:
      stack = self.describe_stack()
      if stack is None:
        fail('Stack {0} does not exist in {1}; run deploy-stack first.'.format(
            self.stack_name, self.region))
      self._outputs = {o['OutputKey']: o['OutputValue'] for o in stack.get('Outputs', [])}
    return self._outputs

  # -------------------------------------------------------------------------------------------
  # Running scripts on the API host over SSM
  # -------------------------------------------------------------------------------------------

  def wait_for_ssm(self, instance_id, timeout=600):
    ssm = self.client('ssm')
    deadline = time.time() + timeout
    while time.time() < deadline:
      found = ssm.describe_instance_information(
          Filters=[{'Key': 'InstanceIds', 'Values': [instance_id]}])['InstanceInformationList']
      if found and found[0]['PingStatus'] == 'Online':
        return
      info('Waiting for {0} to register with SSM...'.format(instance_id))
      time.sleep(15)
    fail('{0} never came online in SSM'.format(instance_id))

  def run_on_host(self, script_name, env, timeout_seconds=1800, script=None):
    """Runs a bash script on the API host with env exported; returns success.

    The script is infra/aws/<script_name>, or the given script text (named script_name).
    """
    instance_id = self.outputs['InstanceId']
    self.wait_for_ssm(instance_id)

    if script is None:
      with open(os.path.join(INFRA_DIR, script_name)) as script_file:
        script = script_file.read()
    remote_path = '/tmp/wikinaut-{0}'.format(script_name)
    exports = ''.join('export {0}={1}\n'.format(key, shlex.quote(str(value)))
                      for key, value in sorted(env.items()))
    command = (
        "cat > {path} <<'WIKINAUT_SCRIPT_EOF'\n{script}\nWIKINAUT_SCRIPT_EOF\n"
        "{exports}bash {path}\n").format(path=remote_path, script=script, exports=exports)

    ssm = self.client('ssm')
    command_id = ssm.send_command(
        InstanceIds=[instance_id],
        DocumentName='AWS-RunShellScript',
        Comment='wikinaut {0}'.format(script_name)[:100],
        TimeoutSeconds=60,
        Parameters={'commands': [command], 'executionTimeout': [str(timeout_seconds)]},
    )['Command']['CommandId']
    info('Running {0} on {1} (SSM command {2})'.format(script_name, instance_id, command_id))

    started = time.time()
    while True:
      time.sleep(5)
      try:
        invocation = ssm.get_command_invocation(CommandId=command_id, InstanceId=instance_id)
      except ClientError as error:
        if 'InvocationDoesNotExist' in str(error):
          continue
        raise
      status = invocation['Status']
      if status in ('Pending', 'InProgress', 'Delayed'):
        if int(time.time() - started) % 60 < 5:
          info('...{0} ({1}s)'.format(status.lower(), int(time.time() - started)))
        continue
      break

    sys.stdout.write(invocation.get('StandardOutputContent', ''))
    if invocation.get('StandardErrorContent'):
      sys.stdout.write(invocation['StandardErrorContent'])
    if len(invocation.get('StandardOutputContent', '')) >= 24000:
      info('(SSM truncates output at 24,000 characters; the start of it was cut)')
    info('{0} finished: {1}'.format(script_name, status))
    return status == 'Success'

  def public_ok(self):
    try:
      return json.loads(http_get(self.outputs['ApiUrl'] + '/ok', timeout=10))
    except Exception as error:  # reported to the caller, not handled
      return {'error': str(error)}


# ---------------------------------------------------------------------------------------------
# deploy-stack
# ---------------------------------------------------------------------------------------------

def cloudfront_prefix_list_id(aws):
  lists = aws.client('ec2').describe_managed_prefix_lists(
      Filters=[{'Name': 'prefix-list-name', 'Values': [CLOUDFRONT_PREFIX_LIST]}])['PrefixLists']
  if not lists:
    fail('No {0} prefix list in {1}'.format(CLOUDFRONT_PREFIX_LIST, aws.region))
  return lists[0]['PrefixListId']


def pick_availability_zone(aws, instance_types, exclude=()):
  offerings = aws.client('ec2').describe_instance_type_offerings(
      LocationType='availability-zone',
      Filters=[{'Name': 'instance-type', 'Values': list(instance_types)}])['InstanceTypeOfferings']
  zones = {}
  for offering in offerings:
    zones.setdefault(offering['Location'], set()).add(offering['InstanceType'])
  usable = sorted(zone for zone, types in zones.items()
                  if types >= set(instance_types) and zone not in exclude)
  if not usable:
    fail('No AZ in {0} offers all of {1}'.format(aws.region, ', '.join(instance_types)))
  return usable[0]


def ensure_origin_secret(aws):
  """Creates the CloudFront origin secret on first use; never changes an existing one."""
  ssm = aws.client('ssm')
  try:
    ssm.get_parameter(Name=ORIGIN_SECRET_PARAMETER)
    return
  except ClientError as error:
    if error.response['Error']['Code'] != 'ParameterNotFound':
      raise
  ssm.put_parameter(
      Name=ORIGIN_SECRET_PARAMETER, Type='String', Value=secrets.token_urlsafe(32),
      Description='Wikinaut: CloudFront X-Origin-Verify secret (see infra/aws/wikinaut.yaml)')
  info('Created the origin secret {0}'.format(ORIGIN_SECRET_PARAMETER))


def cmd_deploy_stack(aws, args):
  ensure_origin_secret(aws)
  stack = aws.describe_stack()
  current = {p['ParameterKey']: p['ParameterValue']
             for p in (stack or {}).get('Parameters', [])}

  # A new AMI replaces the API instance, so keep the one the stack already runs unless asked.
  if current.get('ApiAmiId') and not args.refresh_ami:
    ami_id = current['ApiAmiId']
  else:
    ami_id = aws.client('ssm').get_parameter(Name=API_AMI_PARAMETER)['Parameter']['Value']
    if current.get('ApiAmiId') and ami_id != current['ApiAmiId']:
      info('--refresh-ami: the API instance will be REPLACED ({0} -> {1}); /data survives.'.format(
          current['ApiAmiId'], ami_id))

  api_type = args.api_instance_type or current.get('ApiInstanceType') or 't4g.small'
  build_type = args.build_instance_type or current.get('BuildInstanceType') or 'r6gd.2xlarge'
  zone = current.get('AvailabilityZone') or pick_availability_zone(aws, (api_type, build_type))
  secondary_zone = current.get('SecondaryAvailabilityZone') or pick_availability_zone(
      aws, (build_type,), exclude=(zone,))

  parameters = {
      'ApiAmiId': ami_id,
      'ApiInstanceType': api_type,
      'BuildInstanceType': build_type,
      'CloudFrontPrefixListId': cloudfront_prefix_list_id(aws),
      'AvailabilityZone': zone,
      'SecondaryAvailabilityZone': secondary_zone,
      'OriginSecretParameter': ORIGIN_SECRET_PARAMETER,
  }
  info('Deploying stack {0} in {1}: {2}'.format(aws.stack_name, aws.region, parameters))
  run(aws.cli_base() + [
      'cloudformation', 'deploy',
      '--stack-name', aws.stack_name,
      '--template-file', TEMPLATE_PATH,
      '--capabilities', 'CAPABILITY_IAM',
      '--no-fail-on-empty-changeset',
      '--tags', 'project=wikinaut',
      '--parameter-overrides'] + ['{0}={1}'.format(k, v) for k, v in parameters.items()])

  aws._outputs = None
  for key, value in sorted(aws.outputs.items()):
    print('  {0:24} {1}'.format(key, value))


# ---------------------------------------------------------------------------------------------
# deploy-app
# ---------------------------------------------------------------------------------------------

def cmd_deploy_app(aws, args):
  if not shutil.which('docker'):
    fail('docker not found')
  repository_uri = aws.outputs['EcrRepositoryUri']
  registry = repository_uri.split('/')[0]

  sha = git('rev-parse', '--short=12', 'HEAD')
  dirty = git('status', '--porcelain', '--untracked-files=no', '--', 'sdow', 'sql',
              'requirements.txt', 'Dockerfile')
  tag = sha if not dirty else '{0}-dirty-{1}'.format(
      sha, datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d%H%M%S'))
  if dirty:
    info('Uncommitted backend changes: tagging the image {0}'.format(tag))
  image = '{0}:{1}'.format(repository_uri, tag)

  token = aws.client('ecr').get_authorization_token()['authorizationData'][0]
  username, password = base64.b64decode(token['authorizationToken']).decode().split(':', 1)
  run(['docker', 'login', '--username', username, '--password-stdin', registry],
      input=password.encode(), stdout=subprocess.DEVNULL)

  # The API host is Graviton (arm64).
  run(['docker', 'build', '--platform', 'linux/arm64', '-t', image, REPO_ROOT])
  run(['docker', 'push', image])

  with open(os.path.join(INFRA_DIR, 'wikinaut.service'), 'rb') as unit_file:
    unit_b64 = base64.b64encode(unit_file.read()).decode()
  ok = aws.run_on_host('host_deploy_app.sh', {
      'IMAGE': image, 'REGISTRY': registry, 'AWS_REGION': aws.region, 'UNIT_B64': unit_b64,
      'ORIGIN_SECRET_PARAM': ORIGIN_SECRET_PARAMETER,
  }, timeout_seconds=900)
  if not ok:
    fail('deploy-app failed on the host')
  info('Deployed {0}. Public /ok: {1}'.format(image, aws.public_ok()))


# ---------------------------------------------------------------------------------------------
# build-graph / build-status
# ---------------------------------------------------------------------------------------------

def dump_is_complete(date):
  try:
    jobs = json.loads(http_get('{0}{1}/dumpstatus.json'.format(DUMPS_URL, date)))['jobs']
  except Exception:  # a missing or unparseable status means "not usable"
    return False
  return all(jobs.get(job, {}).get('status') == 'done' for job in REQUIRED_DUMP_JOBS)


def resolve_dump_date(requested):
  if requested != 'latest':
    if not re.fullmatch(r'\d{8}', requested):
      fail('--date must be YYYYMMDD or "latest"')
    if not dump_is_complete(requested):
      fail('Dump {0} is not complete (or does not exist) at {1}'.format(requested, DUMPS_URL))
    return requested

  dates = sorted(set(re.findall(r'href="(\d{8})/"', http_get(DUMPS_URL))), reverse=True)
  for date in dates[:5]:
    if dump_is_complete(date):
      return date
    info('Dump {0} is still being generated; trying an earlier one'.format(date))
  fail('No complete dump among the 5 most recent at {0}'.format(DUMPS_URL))


def s3_exists(s3, bucket, key):
  try:
    s3.head_object(Bucket=bucket, Key=key)
    return True
  except ClientError as error:
    if error.response['Error']['Code'] in ('404', 'NoSuchKey', 'NotFound'):
      return False
    raise


def build_instances(aws, date=None, states=('pending', 'running', 'stopping')):
  filters = [{'Name': 'tag:Name', 'Values': ['wikinaut-graph-build']},
             {'Name': 'instance-state-name', 'Values': list(states)}]
  if date:
    filters.append({'Name': 'tag:WikinautDumpDate', 'Values': [date]})
  reservations = aws.client('ec2').describe_instances(Filters=filters)['Reservations']
  return [instance for reservation in reservations for instance in reservation['Instances']]


def cmd_build_graph(aws, args):
  bucket = aws.outputs['BucketName']
  s3 = aws.client('s3')
  date = resolve_dump_date(args.date)
  info('Building the graph from enwiki dump {0}'.format(date))

  if s3_exists(s3, bucket, 'graphs/{0}/manifest.json'.format(date)) and not args.force:
    fail('graphs/{0} is already built; load it with load-graph, or pass --force'.format(date))
  running = build_instances(aws, date)
  if running:
    fail('A build for {0} is already running: {1}'.format(
        date, ', '.join(i['InstanceId'] for i in running)))

  dirty = git('status', '--porcelain', '--untracked-files=no', '--', *BUILD_SOURCE_PATHS)
  if dirty and not args.allow_dirty:
    fail('Uncommitted changes in the build sources; commit them (the manifest records the git '
         'sha) or pass --allow-dirty:\n' + dirty)
  # `git stash create` snapshots tracked changes as a commit without touching the tree.
  revision = (git('stash', 'create') if dirty else '') or 'HEAD'
  sha = git('rev-parse', '--short=12', revision)
  if dirty:
    sha += '-dirty'

  source_key = 'src/{0}.tar.gz'.format(sha)
  archive = subprocess.run(['git', 'archive', '--format=tar.gz', revision], cwd=REPO_ROOT,
                           check=True, capture_output=True).stdout
  s3.put_object(Bucket=bucket, Key=source_key, Body=archive)
  info('Uploaded source {0} ({1} KiB)'.format(source_key, len(archive) // 1024))

  # A retry must not inherit the previous attempt's failure marker or log.
  for stale in ('FAILED', 'build.log'):
    s3.delete_object(Bucket=bucket, Key='graphs/{0}/{1}'.format(date, stale))

  with open(os.path.join(INFRA_DIR, 'build_userdata.sh')) as userdata_file:
    userdata = userdata_file.read()
  params = {'DATE': date, 'BUCKET': bucket, 'SRC_KEY': source_key, 'GIT_SHA': sha,
            'MAX_HOURS': BUILD_MAX_HOURS, 'KEEP_ON_FAIL': 1 if args.keep_on_failure else 0}
  exports = '\n'.join('export {0}={1}'.format(key, shlex.quote(str(value)))
                      for key, value in params.items())
  if '# @@PARAMS@@' not in userdata:
    fail('build_userdata.sh is missing its # @@PARAMS@@ line')
  userdata = userdata.replace('# @@PARAMS@@', exports, 1)

  launch = dict(
      LaunchTemplate={'LaunchTemplateId': aws.outputs['BuildLaunchTemplateId'],
                      'Version': '$Latest'},
      MinCount=1, MaxCount=1, UserData=userdata,
      TagSpecifications=[{'ResourceType': 'instance', 'Tags': [
          {'Key': 'Name', 'Value': 'wikinaut-graph-build'},
          {'Key': 'WikinautDumpDate', 'Value': date},
          {'Key': 'WikinautGitSha', 'Value': sha},
      ]}])
  # Big instance types regularly run out of capacity in one AZ: try every (subnet, type) pair.
  instance = None
  for subnet_id in aws.outputs['BuildSubnetIds'].split(','):
    for instance_type in (None,) + BUILD_FALLBACK_INSTANCE_TYPES:
      overrides = {'NetworkInterfaces': [{
          'DeviceIndex': 0, 'SubnetId': subnet_id, 'AssociatePublicIpAddress': True,
          'DeleteOnTermination': True, 'Groups': [aws.outputs['BuildSecurityGroupId']]}]}
      if instance_type:
        overrides['InstanceType'] = instance_type
      try:
        instance = aws.client('ec2').run_instances(**launch, **overrides)['Instances'][0]
        break
      except ClientError as error:
        if error.response['Error']['Code'] != 'InsufficientInstanceCapacity':
          raise
        info('No capacity for {0} in {1}; trying the next option'.format(
            instance_type or 'the launch template\'s type', subnet_id))
    if instance is not None:
      break
  if instance is None:
    fail('No build instance capacity in any build subnet for any build type; try again later '
         '(the source tarball is uploaded, so a retry is quick)')

  info('Launched build box {0} ({1}) for dump {2}. It terminates itself when done, failed, or '
       'after {3} h.'.format(instance['InstanceId'], instance['InstanceType'], date,
                             BUILD_MAX_HOURS))
  info('Follow it with: python scripts/aws/wikinaut_aws.py build-status --date {0}'.format(date))


def cmd_build_status(aws, args):
  bucket = aws.outputs['BucketName']
  s3 = aws.client('s3')

  if not args.date:
    listing = s3.list_objects_v2(Bucket=bucket, Prefix='graphs/', Delimiter='/')
    dates = sorted(p['Prefix'].split('/')[1] for p in listing.get('CommonPrefixes', [])
                   if re.fullmatch(r'graphs/\d{8}/', p['Prefix']))
    for date in dates:
      if s3_exists(s3, bucket, 'graphs/{0}/manifest.json'.format(date)):
        state = 'complete'
      elif s3_exists(s3, bucket, 'graphs/{0}/FAILED'.format(date)):
        state = 'FAILED'
      else:
        state = 'in progress' if build_instances(aws, date) else 'incomplete'
      print('  {0}  {1}'.format(date, state))
    if not dates:
      info('No builds yet.')
    return

  date = args.date
  for instance in build_instances(aws, date, states=('pending', 'running', 'stopping',
                                                     'stopped', 'shutting-down')):
    print('  instance {0}: {1} since {2:%Y-%m-%d %H:%M} UTC'.format(
        instance['InstanceId'], instance['State']['Name'], instance['LaunchTime']))

  prefix = 'graphs/{0}/'.format(date)
  if s3_exists(s3, bucket, prefix + 'manifest.json'):
    manifest = json.loads(s3.get_object(Bucket=bucket, Key=prefix + 'manifest.json')['Body']
                          .read())
    info('Build {0} is COMPLETE (commit {1}, finished {2}).'.format(
        date, manifest['git_sha'], manifest['finished_at']))
    print(json.dumps(manifest['stats'], indent=2))
    info('Load it with: python scripts/aws/wikinaut_aws.py load-graph --date {0}'.format(date))
    return
  if s3_exists(s3, bucket, prefix + 'FAILED'):
    info('Build {0} FAILED; the end of its log:'.format(date))
  if s3_exists(s3, bucket, prefix + 'build.log'):
    log = s3.get_object(Bucket=bucket, Key=prefix + 'build.log')['Body'].read().decode(
        'utf-8', 'replace')
    print('\n'.join(log.splitlines()[-args.lines:]))
  else:
    info('No log yet (it is uploaded every 5 minutes once the box has bootstrapped).')


# ---------------------------------------------------------------------------------------------
# load-graph / rollback-graph / import-searches
# ---------------------------------------------------------------------------------------------

def cmd_load_graph(aws, args):
  bucket = aws.outputs['BucketName']
  if not re.fullmatch(r'\d{8}', args.date):
    fail('--date must be YYYYMMDD')
  if not s3_exists(aws.client('s3'), bucket, 'graphs/{0}/manifest.json'.format(args.date)):
    fail('graphs/{0} has no manifest.json: the build is unfinished, failed, or never ran '
         '(see build-status)'.format(args.date))
  if not aws.run_on_host('host_load_graph.sh', {'BUCKET': bucket, 'DATE': args.date},
                         timeout_seconds=3600):
    fail('load-graph failed on the host (the previous graph was restored if there was one)')
  info('Public /ok: {0}'.format(aws.public_ok()))


def cmd_rollback_graph(aws, args):
  if not aws.run_on_host('host_load_graph.sh', {'MODE': 'rollback'}, timeout_seconds=600):
    fail('rollback-graph failed on the host')
  info('Public /ok: {0}'.format(aws.public_ok()))


def consolidate_sqlite(path, out_path):
  """Writes a single-file copy of a SQLite database to out_path, with any write-ahead log folded in.

  A copy of a live database's main file alone can be missing its newest rows: in WAL mode they
  sit in the -wal file beside it until a checkpoint. SQLite's backup API reads through the WAL.
  """
  source = sqlite3.connect(path)
  try:
    target = sqlite3.connect(out_path)
    try:
      source.backup(target)
      target.execute('PRAGMA journal_mode = DELETE')
    finally:
      target.close()
  finally:
    source.close()


def cmd_import_searches(aws, args):
  if not os.path.isfile(args.file):
    fail('{0} not found'.format(args.file))
  bucket = aws.outputs['BucketName']
  s3 = aws.client('s3')
  with tempfile.TemporaryDirectory() as scratch:
    upload = os.path.join(scratch, 'searches.sqlite')
    consolidate_sqlite(args.file, upload)
    rows = sqlite3.connect(upload).execute('SELECT COUNT(*) FROM searches').fetchone()[0]
    info('Uploading {0} search rows'.format(rows))
    s3.upload_file(upload, bucket, SEARCHES_IMPORT_KEY)
  script = (
      'set -euo pipefail\n'
      'systemctl stop wikinaut || true\n'
      'stamp=$(date -u +%Y%m%d%H%M%S)\n'
      'for f in /data/searches.sqlite /data/searches.sqlite-wal /data/searches.sqlite-shm; do\n'
      '  [ -e "$f" ] && mv "$f" "$f.replaced-$stamp"\n'
      'done\n'
      'aws s3 cp "s3://{bucket}/{key}" /data/searches.sqlite --only-show-errors\n'
      'systemctl start wikinaut\n'
      'echo "[INFO] Imported search log; the old one is kept as *.replaced-$stamp"\n'
  ).format(bucket=bucket, key=SEARCHES_IMPORT_KEY)
  try:
    ok = aws.run_on_host('import_searches.sh', {}, timeout_seconds=600, script=script)
  finally:
    s3.delete_object(Bucket=bucket, Key=SEARCHES_IMPORT_KEY)
  if not ok:
    fail('import-searches failed on the host')


# ---------------------------------------------------------------------------------------------
# status / logs / shell
# ---------------------------------------------------------------------------------------------

def cmd_status(aws, args):
  for key, value in sorted(aws.outputs.items()):
    print('  {0:24} {1}'.format(key, value))
  instance = aws.client('ec2').describe_instances(
      InstanceIds=[aws.outputs['InstanceId']])['Reservations'][0]['Instances'][0]
  state = '{0} ({1})'.format(instance['State']['Name'], instance['InstanceType'])
  print('  {0:24} {1}'.format('ApiInstanceState', state))
  print('  {0:24} {1}'.format('PublicOk', aws.public_ok()))
  builds = build_instances(aws)
  if builds:
    print('  {0:24} {1}'.format('RunningBuilds', ', '.join(
        '{0} ({1})'.format(i['InstanceId'], next(
            (t['Value'] for t in i.get('Tags', []) if t['Key'] == 'WikinautDumpDate'), '?'))
        for i in builds)))


def cmd_logs(aws, args):
  command = aws.cli_base() + ['logs', 'tail', aws.outputs['ApiLogGroupName'],
                              '--since', args.since]
  if not args.no_follow:
    command.append('--follow')
  os.execvp(command[0], command)


def cmd_shell(aws, args):
  if not shutil.which('session-manager-plugin'):
    fail('Install the AWS Session Manager plugin first: https://docs.aws.amazon.com/systems-'
         'manager/latest/userguide/session-manager-working-with-install-plugin.html')
  command = aws.cli_base() + ['ssm', 'start-session', '--target', aws.outputs['InstanceId']]
  os.execvp(command[0], command)


def main():
  parser = argparse.ArgumentParser(
      description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
  parser.add_argument('--profile', help='AWS profile (default: the usual AWS config)')
  parser.add_argument('--region', help='AWS region (default: the profile\'s region)')
  parser.add_argument('--stack', default=DEFAULT_STACK, help='stack name (default: wikinaut)')
  commands = parser.add_subparsers(dest='command', required=True)

  deploy_stack = commands.add_parser('deploy-stack', help='create or update the stack')
  deploy_stack.add_argument('--refresh-ami', action='store_true',
                            help='move the API host to the latest AL2023 AMI (replaces it)')
  deploy_stack.add_argument('--api-instance-type')
  deploy_stack.add_argument('--build-instance-type')
  deploy_stack.set_defaults(handler=cmd_deploy_stack)

  commands.add_parser('deploy-app', help='build, push and restart the API').set_defaults(
      handler=cmd_deploy_app)

  build_graph = commands.add_parser('build-graph', help='build a graph on a temporary EC2 box')
  build_graph.add_argument('--date', required=True, help='YYYYMMDD dump date, or "latest"')
  build_graph.add_argument('--force', action='store_true', help='rebuild an existing build')
  build_graph.add_argument('--allow-dirty', action='store_true',
                           help='build from uncommitted changes to tracked files')
  build_graph.add_argument('--keep-on-failure', action='store_true',
                           help='leave a failed box running for SSM debugging (8 h cap)')
  build_graph.set_defaults(handler=cmd_build_graph)

  build_status = commands.add_parser('build-status', help='show a build, or list all builds')
  build_status.add_argument('--date')
  build_status.add_argument('--lines', type=int, default=25, help='log lines to show')
  build_status.set_defaults(handler=cmd_build_status)

  load_graph = commands.add_parser('load-graph', help='swap a finished build onto the API')
  load_graph.add_argument('--date', required=True)
  load_graph.set_defaults(handler=cmd_load_graph)

  commands.add_parser('rollback-graph', help='swap the live and previous graphs').set_defaults(
      handler=cmd_rollback_graph)

  import_searches = commands.add_parser('import-searches',
                                        help='replace the host search log with a local file')
  import_searches.add_argument('file')
  import_searches.set_defaults(handler=cmd_import_searches)

  commands.add_parser('status', help='outputs, host state, public /ok').set_defaults(
      handler=cmd_status)

  logs = commands.add_parser('logs', help='tail the API logs')
  logs.add_argument('--since', default='30m')
  logs.add_argument('--no-follow', action='store_true')
  logs.set_defaults(handler=cmd_logs)

  commands.add_parser('shell', help='SSM shell on the API host').set_defaults(handler=cmd_shell)

  args = parser.parse_args()
  args.handler(Aws(args), args)


if __name__ == '__main__':
  main()
