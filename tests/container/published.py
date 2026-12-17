#!/usr/bin/env python3
"""Anonymous install proof for public release bundles and images."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request

import github_api

parser = argparse.ArgumentParser()
parser.add_argument('version')
parser.add_argument('--keep', type=Path)
parser.add_argument('--port', type=int, default=18065)
args = parser.parse_args()
# Per socket operation: a stalled GitHub response fails the check instead of hanging the job.
TIMEOUT = 60
# Published releases whose new installations cannot start without a release receipt.
SETUP_WITHOUT_RECEIPT = {'0.12.0'}
work = args.keep.resolve() if args.keep else Path(tempfile.mkdtemp(prefix='chattermost-public-'))
work.mkdir(mode=0o700, parents=True, exist_ok=True)
root = work / 'installation'
root_created = False
os.umask(0o077)
# Registry pulls use an empty Docker credential store.
config = work / 'anonymous-docker'
config.mkdir(exist_ok=True)
(config / 'config.json').write_text('{"auths":{}}\n')
os.environ['DOCKER_CONFIG'] = str(config)
# Keep the user's installed Compose plugin discoverable under the empty config.
plugin_source = Path.home() / '.docker/cli-plugins'
if plugin_source.exists():
    (config / 'cli-plugins').symlink_to(plugin_source)
github_api.install()
release_url = f'https://api.github.com/repos/HiveMagnus/ChatterMost/releases/tags/v{args.version}'
release = json.load(urllib.request.urlopen(release_url, timeout=TIMEOUT))
asset = next(a for a in release['assets'] if a['name'] == f'chattermost-{args.version}.tar.gz')
archive = work / asset['name']
archive.write_bytes(urllib.request.urlopen(asset['browser_download_url'], timeout=TIMEOUT).read())
digest = 'sha256:' + hashlib.sha256(archive.read_bytes()).hexdigest()
assert digest == asset['digest'], 'GitHub release asset integrity mismatch'
with tarfile.open(archive) as tar:
    prefix = f'chattermost-{args.version}'
    allowed = {prefix, *(prefix + '/' + n for n in ('chattermost', 'compose.yaml', 'release.json', 'README.md', 'LICENSE', 'NOTICE'))}
    assert all(m.name in allowed and (m.isfile() or m.isdir()) for m in tar.getmembers())
    tar.extractall(work, filter='data')
package = work / prefix
try:
    subprocess.run([*github_api.manager_command(package / 'chattermost'), '--directory', str(root), 'setup', '--server-url', f'http://127.0.0.1:{args.port}', '--port', str(args.port)], check=True)
    root_created = True
    historical_origin = github_api.needs_canonical_bootstrap(release, (package / 'chattermost').read_bytes())
    if historical_origin:
        # Verify the original bundle against the canonical asset URL before the
        # pre-transfer manager starts. Its own cached release checks still run.
        runpy.run_path('distribution/chattermost', run_name='download_bootstrap')['fetch_release'](root, args.version)
    elif args.version in SETUP_WITHOUT_RECEIPT:
        # This published manager's first start requires a receipt that its setup never writes
        # (fixed in 0.12.2). Verify the setup copy against the published release first, as the
        # fixed manager's first start does.
        runpy.run_path(str(root / 'chattermost'), run_name='test_manager')['fetch_release'](root, args.version)
    subprocess.run([*github_api.manager_command(root / 'chattermost'), '--directory', str(root), 'start'], check=True)
    subprocess.run(['python3', 'tests/container/smoke.py', str(root), 'seed'], check=True)
    manager = runpy.run_path(str(root / 'chattermost'), run_name='test_manager')
    manager['compose'](root, 'stop', 'app')
    subprocess.run([*github_api.manager_command(root / 'chattermost'), '--directory', str(root), 'start'], check=True)
    subprocess.run(['python3', 'tests/container/smoke.py', str(root), 'verify'], check=True)
    evidence = {'version': args.version, 'architecture': os.uname().machine, 'anonymous_pull': True, 'fresh_install': True, 'restart_persistence': True, 'synthetic_http_files_bot_websocket': True, 'release_asset_digest': digest, 'canonical_download_bootstrap': historical_origin, 'images': json.loads((package / 'release.json').read_text())}
    (work / 'public-verification.json').write_text(json.dumps(evidence, indent=2) + '\n')
    print('Anonymous public image pulls and published installation: passed')
finally:
    if not args.keep:
        if root_created:
            manager = runpy.run_path(str(root / 'chattermost'), run_name='test_manager')
            manager['compose'](root, 'down', '--volumes', '--remove-orphans')
        shutil.rmtree(work)
