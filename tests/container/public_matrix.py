#!/usr/bin/env python3
"""Plan and aggregate anonymous native verification of immutable public releases."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import tarfile
import tempfile
import time
import urllib.error
import urllib.request

import github_api

POLICY = runpy.run_path(str(Path(__file__).with_name('lifecycle.py')), run_name='public_matrix_policy')
RUNNERS = {'ubuntu-24.04': 'x86_64', 'ubuntu-24.04-arm': 'aarch64'}


def fetch_metadata(version):
    """One anonymous request per version, retrying only transient HTTP failures."""
    POLICY['version_tuple'](version)
    url = f'https://api.github.com/repos/HiveMagnus/ChatterMost/releases/tags/v{version}'
    budget = 120
    for attempt in range(3):
        try:
            with urllib.request.urlopen(url, timeout=30) as response:
                raw = response.read(1024 * 1024 + 1)
            if len(raw) > 1024 * 1024:
                raise ValueError('Oversized GitHub release metadata')
            return raw
        except urllib.error.HTTPError as error:
            retry = error.headers.get('Retry-After')
            exhausted = error.headers.get('X-RateLimit-Remaining') == '0'
            limited = error.code == 429 or (error.code == 403 and (
                exhausted or retry or 'rate limit' in str(error.reason).lower()))
            if attempt == 2 or not (limited or error.code in (502, 503, 504)):
                raise
            delay = 60 if limited else 2 ** attempt
            if retry:
                delay = max(1, int(retry))
            if exhausted and error.headers.get('X-RateLimit-Reset'):
                delay = max(delay if retry else 1, int(error.headers['X-RateLimit-Reset']) - int(time.time()) + 1)
            if delay > budget:
                raise
            budget -= delay
            print(f'GitHub returned {error.code} for v{version}, retrying anonymously in {delay}s')
            time.sleep(delay)


def release_asset(version, raw):
    published = json.loads(raw)
    if published.get('draft') is not False or published.get('prerelease') is not False or published.get('tag_name') != f'v{version}':
        raise ValueError('Only the exact stable public release is supported')
    name = f'chattermost-{version}.tar.gz'
    assets = [asset for asset in published['assets'] if asset['name'] == name]
    if len(assets) != 1 or assets[0]['browser_download_url'] != f'https://github.com/HiveMagnus/ChatterMost/releases/download/v{version}/{name}':
        raise ValueError('Expected one exact public release asset')
    if not re.fullmatch(r'sha256:[0-9a-f]{64}', assets[0].get('digest', '')):
        raise ValueError('Missing public release asset digest')
    return assets[0]


def download_release(version, raw=None):
    raw = fetch_metadata(version) if raw is None else raw
    asset = release_asset(version, raw)
    with urllib.request.urlopen(asset['browser_download_url'], timeout=60) as response:
        archive = response.read(8 * 1024 * 1024 + 1)
    digest = 'sha256:' + hashlib.sha256(archive).hexdigest()
    if len(archive) > 8 * 1024 * 1024 or digest != asset.get('digest'):
        raise ValueError('Public release archive integrity mismatch')
    prefix = f'chattermost-{version}'
    allowed = {prefix, *(prefix + '/' + name for name in ('chattermost', 'compose.yaml', 'release.json', 'README.md', 'LICENSE', 'NOTICE'))}
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        members = tar.getmembers()
        if ({m.name for m in members} != allowed or len(members) != len(allowed)
                or any(not (m.isfile() or m.isdir()) or m.size > 2 * 1024 * 1024 for m in members)):
            raise ValueError('Unexpected public archive members')
        release = json.load(tar.extractfile(prefix + '/release.json'))
        bootstrap = github_api.needs_canonical_bootstrap(json.loads(raw), tar.extractfile(prefix + '/chattermost').read())
    if POLICY['version_tuple'](version) >= (0, 3, 0):
        # Reuse the stock modern policy validator without imposing it on old fresh-only bundles.
        manager = runpy.run_path('distribution/chattermost', run_name='public_policy_validation')
        with tempfile.TemporaryDirectory(prefix='chattermost-public-policy-') as temporary:
            directory = Path(temporary)
            (directory / 'release.json').write_text(json.dumps(release))
            release = manager['metadata'](directory)
    return release, digest, bootstrap


def plan_release(version, release, archive_digest, bootstrap=False):
    target = POLICY['version_tuple'](version)
    if release.get('version') != version:
        raise ValueError('Published release differs from the requested version')
    # Historical 0.2 releases predate upgrade policies and get fresh-install proof only.
    sources = [] if target < (0, 3, 0) else POLICY['upgrade_sources'](version, release)
    return {
        'version': version, 'upgrade_from': sources, 'runners': RUNNERS,
        'app_image': release['app_image'],
        'migrator_image': release.get('migrator_image') if target < (0, 3, 0) else release['migrator_image'],
        'archive_digest': archive_digest,
        'canonical_download_bootstrap': bootstrap,
        'images': release,
        'matrix': {'include': [
            {'runner': runner, 'architecture': architecture, 'baseline': baseline}
            for runner, architecture in RUNNERS.items() for baseline in sources
        ]},
    }


def public_plan(version, directory):
    """Capture the original public API responses, never release archives or credentials."""
    target = fetch_metadata(version)
    release, digest, bootstrap = download_release(version, target)
    plan = plan_release(version, release, digest, bootstrap)
    directory.mkdir(mode=0o700, parents=True)
    plan['metadata'] = {}
    for item in [version, *plan['upgrade_from']]:
        raw = target if item == version else fetch_metadata(item)
        release_asset(item, raw)
        name = f'v{item}.json'
        (directory / name).write_bytes(raw)
        plan['metadata'][name] = hashlib.sha256(raw).hexdigest()
    return plan


def verified_plan(path, expected, version, baseline=None):
    """Use the trusted plan-job output, not a checksum downloaded with the artifact."""
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != expected:
        raise ValueError('Public release plan digest mismatch')
    plan = json.loads(raw)
    sources = POLICY['upgrade_sources'](version, plan)
    if baseline is not None and baseline not in sources:
        raise ValueError('Undeclared public release baseline')
    directory = path.parent / 'metadata'
    names = {f'v{item}.json' for item in [version, *sources]}
    if directory.is_symlink() or set(plan['metadata']) != names or {p.name for p in directory.iterdir()} != names:
        raise ValueError('Unexpected public metadata inventory')
    for name in names:
        file = directory / name
        if file.is_symlink() or not file.is_file() or hashlib.sha256(file.read_bytes()).hexdigest() != plan['metadata'][name]:
            raise ValueError('Public release metadata digest mismatch')
    return plan


def aggregate(plan, fresh, paths, jobs):
    if plan['runners'] != RUNNERS:
        raise ValueError('Unexpected native platform contract')
    POLICY['upgrade_sources'](plan['version'], plan)
    expected_results = {'plan': 'success', 'install': 'success',
                        'lifecycle': 'success' if plan['upgrade_from'] else 'skipped'}
    if {name: jobs.get(name, {}).get('result') for name in expected_results} != expected_results:
        raise ValueError('Missing, failed or skipped required verification job')
    expected_arches = set(plan['runners'].values())
    if len(fresh) != len(expected_arches) or {p.get('architecture') for p in fresh} != expected_arches:
        raise ValueError('Missing or duplicate native fresh-install platform')
    for proof in fresh:
        if (set(proof) != {'version', 'architecture', 'anonymous_pull', 'fresh_install',
                           'restart_persistence', 'synthetic_http_files_bot_websocket',
                           'release_asset_digest', 'canonical_download_bootstrap', 'images'}
                or type(proof['canonical_download_bootstrap']) is not bool
                or proof['canonical_download_bootstrap'] is not plan['canonical_download_bootstrap']
                # JSON distinguishes boolean and integer fields that Python compares as equal.
                or json.dumps(proof['images'], sort_keys=True) != json.dumps(plan['images'], sort_keys=True)
                or proof.get('version') != plan['version']
                or any(proof.get(key) is not True for key in (
                    'anonymous_pull', 'fresh_install', 'restart_persistence', 'synthetic_http_files_bot_websocket'))
                or proof.get('release_asset_digest') != plan['archive_digest']
                or any(proof.get('images', {}).get(key) != plan[key] for key in ('app_image', 'migrator_image'))):
            raise ValueError('Fresh-install proof differs from the published release')
    expected = {(source, arch) for source in plan['upgrade_from'] for arch in expected_arches}
    observed = {(p.get('baseline'), p.get('architecture')) for p in paths}
    if len(paths) != len(expected) or observed != expected:
        raise ValueError('Missing, duplicate or wrong-source/platform lifecycle coverage')
    for proof in paths:
        if (proof.get('version') != plan['version'] or proof.get('execution') != 'native'
                or proof.get('candidate_app_digest') is not None or proof.get('candidate_migrator_digest') is not None
                or proof.get('public_archive_cli') is not True or proof.get('image_source') != 'registry'
                or proof.get('browser_login_and_websocket') is not True
                or not isinstance(proof.get('passed'), list)
                or not all(isinstance(item, str) for item in proof['passed'])
                or sorted(proof['passed']) != sorted(POLICY['REQUIRED_PROOFS'])
                or set(proof) != POLICY['PUBLIC_FIELDS']
                or any(proof.get(key) != plan[key] for key in ('app_image', 'migrator_image'))):
            raise ValueError('Failed or mismatched anonymous native lifecycle proof')
    return {'version': plan['version'], 'upgrade_from': plan['upgrade_from'],
            'fresh_installations': fresh, 'paths': paths}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='command', required=True)
    create = sub.add_parser('plan')
    create.add_argument('version')
    create.add_argument('--output', type=Path, required=True)
    verify = sub.add_parser('verify')
    verify.add_argument('--baseline')
    collect = sub.add_parser('aggregate')
    for command in (verify, collect):
        command.add_argument('version')
        command.add_argument('--plan', type=Path, required=True)
        command.add_argument('--sha256', required=True)
    collect.add_argument('--proofs', type=Path, required=True)
    collect.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    github_api.scrub_credentials()
    if args.command == 'verify':
        if os.environ.get(github_api.METADATA_ENV) != str(args.plan.parent / 'metadata'):
            raise ValueError('Manager must use the verified public metadata directory')
        verified_plan(args.plan, args.sha256, args.version, args.baseline)
        return
    args.output.unlink(missing_ok=True)
    if args.command == 'plan':
        result = public_plan(args.version, args.output.parent / 'metadata')
    else:
        result = aggregate(verified_plan(args.plan, args.sha256, args.version),
                           [json.loads(p.read_text()) for p in args.proofs.rglob('public-verification.json')],
                           [json.loads(p.read_text()) for p in args.proofs.rglob('lifecycle-path.json')],
                           json.loads(os.environ['PUBLIC_JOB_RESULTS']))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2) + '\n')
    if args.command == 'plan' and os.environ.get('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
            output.write('sha256=' + hashlib.sha256(args.output.read_bytes()).hexdigest() + '\n')
            output.write('matrix=' + json.dumps(result['matrix']) + '\n')
            output.write('has_paths=' + str(bool(result['upgrade_from'])).lower() + '\n')


if __name__ == '__main__':
    main()
