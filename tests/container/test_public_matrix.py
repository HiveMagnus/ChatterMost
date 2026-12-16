"""Public verification cannot succeed with incomplete or non-public matrix proof."""
import copy
import hashlib
import io
import json
import runpy
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, call, patch
from urllib.error import HTTPError


class PublicMatrixTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.module = runpy.run_path('tests/container/public_matrix.py', run_name='matrix_test')

    def fixture(self):
        release = {'version': '0.4.5', 'upgrade_from': ['0.3.2', '0.4.4'],
                   'app_image': 'ghcr.io/cheftaco/chattermost@sha256:' + 'a' * 64,
                   'migrator_image': 'ghcr.io/cheftaco/chattermost-migrator@sha256:' + 'b' * 64}
        plan = self.module['plan_release']('0.4.5', release, 'sha256:' + 'c' * 64)
        fresh = [{'version': plan['version'], 'architecture': arch,
                  'anonymous_pull': True, 'fresh_install': True, 'restart_persistence': True,
                  'synthetic_http_files_bot_websocket': True,
                  'canonical_download_bootstrap': False,
                  'release_asset_digest': plan['archive_digest'], 'images': copy.deepcopy(release)}
                 for arch in plan['runners'].values()]
        paths = [{'baseline': row['baseline'], 'version': plan['version'],
                  'architecture': row['architecture'], 'execution': 'native',
                  'candidate_app_digest': None, 'candidate_migrator_digest': None,
                  'app_image': plan['app_image'], 'migrator_image': plan['migrator_image'],
                  'public_archive_cli': True, 'image_source': 'registry',
                  'browser_login_and_websocket': True,
                  'passed': sorted(self.module['POLICY']['REQUIRED_PROOFS'])}
                 for row in plan['matrix']['include']]
        jobs = {key: {'result': 'success'} for key in ['plan', 'install', 'lifecycle']}
        return plan, fresh, paths, jobs

    def test_complete_native_matrix_covers_every_declared_source(self):
        plan, fresh, paths, jobs = self.fixture()
        self.assertEqual(4, len(plan['matrix']['include']))
        self.assertEqual(paths, self.module['aggregate'](plan, fresh, paths, jobs)['paths'])

    def test_fresh_install_requires_exact_bootstrap_and_manifest(self):
        for invalid in [None, 0, 'false', True]:
            with self.subTest(invalid=invalid):
                plan, fresh, paths, jobs = self.fixture()
                fresh[0]['canonical_download_bootstrap'] = invalid
                with self.assertRaisesRegex(ValueError, 'Fresh-install'):
                    self.module['aggregate'](plan, fresh, paths, jobs)
        plan, fresh, paths, jobs = self.fixture()
        fresh[0]['images']['operator_path'] = '/synthetic/private'
        with self.assertRaisesRegex(ValueError, 'Fresh-install'):
            self.module['aggregate'](plan, fresh, paths, jobs)

    def test_no_fresh_or_lifecycle_field_can_be_omitted(self):
        for group in ('fresh', 'paths'):
            plan, fresh, paths, jobs = self.fixture()
            entry = (fresh if group == 'fresh' else paths)[0]
            for field in list(entry):
                with self.subTest(group=group, field=field):
                    saved = entry.pop(field)
                    with self.assertRaises(ValueError):
                        self.module['aggregate'](plan, fresh, paths, jobs)
                    entry[field] = saved

    def test_historical_policy_without_upgrade_sources_keeps_both_fresh_installs(self):
        _, fresh, _, jobs = self.fixture()
        release = {'version': '0.2.3', 'app_image': fresh[0]['images']['app_image']}
        plan = self.module['plan_release']('0.2.3', release, 'sha256:' + 'c' * 64, bootstrap=True)
        self.assertEqual([], plan['upgrade_from'])
        self.assertEqual([], plan['matrix']['include'])
        self.assertIsNone(plan['migrator_image'])
        for proof in fresh:
            proof['version'] = '0.2.3'
            proof['canonical_download_bootstrap'] = True
            proof['images'] = release
        jobs['lifecycle']['result'] = 'skipped'
        result = self.module['aggregate'](plan, fresh, [], jobs)
        self.assertEqual(2, len(result['fresh_installations']))
        with self.assertRaisesRegex(ValueError, 'requested version'):
            self.module['plan_release']('0.2.3', {**release, 'version': '0.2.2'}, plan['archive_digest'])
        with self.assertRaises(ValueError):
            self.module['plan_release']('0.4.5', {**release, 'version': '0.4.5'}, plan['archive_digest'])

    def test_historical_archive_is_integrity_checked_without_modern_policy_fields(self):
        stream = io.BytesIO()
        prefix = 'chattermost-0.2.3'
        release = {'version': '0.2.3', 'app_image': 'synthetic-app'}
        with tarfile.open(fileobj=stream, mode='w:gz') as tar:
            directory = tarfile.TarInfo(prefix)
            directory.type = tarfile.DIRTYPE
            tar.addfile(directory)
            for name in ['chattermost', 'compose.yaml', 'release.json', 'README.md', 'LICENSE', 'NOTICE']:
                data = json.dumps(release).encode() if name == 'release.json' else b'synthetic'
                if name == 'chattermost':
                    data = b"REPOSITORY = 'ChefTaco/ChatterMost'"
                member = tarfile.TarInfo(prefix + '/' + name)
                member.size = len(data)
                tar.addfile(member, io.BytesIO(data))
        archive = stream.getvalue()
        digest = 'sha256:' + hashlib.sha256(archive).hexdigest()
        metadata = {'tag_name': 'v0.2.3', 'draft': False, 'prerelease': False, 'assets': [{'name': prefix + '.tar.gz', 'digest': digest,
                    'browser_download_url': 'https://github.com/HiveMagnus/ChatterMost/releases/download/v0.2.3/' + prefix + '.tar.gz'}]}
        with patch('urllib.request.urlopen', side_effect=[io.BytesIO(json.dumps(metadata).encode()), io.BytesIO(archive)]):
            policy, actual, bootstrap = self.module['download_release']('0.2.3')
        self.assertIs(bootstrap, True)
        self.assertEqual(release, policy)
        self.assertEqual([], self.module['plan_release']('0.2.3', policy, actual)['upgrade_from'])
        with patch('urllib.request.urlopen', side_effect=[io.BytesIO(json.dumps(metadata).encode()), io.BytesIO(archive + b'tampered')]):
            with self.assertRaisesRegex(ValueError, 'integrity mismatch'):
                self.module['download_release']('0.2.3')

    def test_public_plan_pins_one_anonymous_response_per_release(self):
        plan, _, _, _ = self.fixture()
        target = plan['version']
        versions = [target, *plan['upgrade_from']]

        def metadata(version):
            name = f'chattermost-{version}.tar.gz'
            return json.dumps({'tag_name': 'v' + version, 'draft': False, 'prerelease': False, 'assets': [{
                'name': name, 'digest': 'sha256:' + 'c' * 64,
                'browser_download_url': f'https://github.com/HiveMagnus/ChatterMost/releases/download/v{version}/{name}',
            }]}).encode()

        with tempfile.TemporaryDirectory() as work:
            directory = Path(work) / 'metadata'
            file = Path(work) / 'plan.json'
            create = self.module['public_plan']
            verify = self.module['verified_plan']
            fetch = Mock(side_effect=metadata)
            download = Mock(return_value=(plan, plan['archive_digest'], False))
            with patch.dict(create.__globals__, fetch_metadata=fetch, download_release=download):
                result = create(target, directory)
            download.assert_called_once_with(target, metadata(target))
            self.assertEqual(fetch.call_args_list, [call(v) for v in versions])
            file.write_text(json.dumps(result))
            digest = hashlib.sha256(file.read_bytes()).hexdigest()
            self.assertEqual(verify(file, digest, target, versions[-1]), result)
            with self.assertRaisesRegex(ValueError, 'baseline'):
                verify(file, digest, target, '0.4.1')
            with self.assertRaisesRegex(ValueError, 'plan digest'):
                verify(file, '0' * 64, target)
            extra = directory / 'v0.4.1.json'
            extra.write_bytes(metadata('0.4.1'))
            with self.assertRaisesRegex(ValueError, 'inventory'):
                verify(file, digest, target)
            extra.unlink()
            baseline = directory / f'v{versions[-1]}.json'
            self.assertEqual(baseline.read_bytes(), metadata(versions[-1]))
            baseline.write_bytes(metadata(target))
            with self.assertRaisesRegex(ValueError, 'metadata digest'):
                verify(file, digest, target)
            baseline.unlink()
            with self.assertRaisesRegex(ValueError, 'inventory'):
                verify(file, digest, target)

    def test_baseline_requires_a_stable_exact_tag_and_unique_digest_bound_asset(self):
        name = 'chattermost-0.14.0.tar.gz'
        asset = {'name': name, 'digest': 'sha256:' + 'c' * 64,
                 'browser_download_url': 'https://github.com/HiveMagnus/ChatterMost/releases/download/v0.14.0/' + name}
        metadata = {'tag_name': 'v0.14.0', 'draft': False, 'prerelease': False, 'assets': [asset]}
        for change in ({'tag_name': 'v0.14.1'}, {'draft': True}, {'prerelease': True}, {'assets': []},
                       {'assets': [asset, asset]}, {'assets': [{**asset, 'digest': 'invalid'}]},
                       {'assets': [{**asset, 'browser_download_url': 'https://example.com/' + name}]}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.module['release_asset']('0.14.0', json.dumps({**metadata, **change}))

    def test_only_transient_http_failures_retry_with_a_bounded_budget(self):
        fetch = self.module['fetch_metadata']
        limit = HTTPError('', 403, 'rate limit exceeded', {'Retry-After': '8'}, None)
        with patch('time.sleep') as sleep, patch('urllib.request.urlopen', side_effect=[limit, io.BytesIO(b'public')]) as get:
            self.assertEqual(fetch('0.14.0'), b'public')
            sleep.assert_called_once_with(8)
            self.assertEqual(get.call_count, 2)
            self.assertEqual(get.call_args.args, ('https://api.github.com/repos/HiveMagnus/ChatterMost/releases/tags/v0.14.0',))
        for code, headers, attempts in [(403, {}, 1), (404, {}, 1), (429, {'Retry-After': '300'}, 1),
                                        (403, {'X-RateLimit-Remaining': '0'}, 3), (503, {}, 3)]:
            with self.subTest(code=code, headers=headers), patch('time.sleep') as sleep, \
                    patch('urllib.request.urlopen', side_effect=HTTPError('', code, 'failure', headers, None)) as get:
                with self.assertRaises(HTTPError):
                    fetch('0.14.0')
                self.assertEqual(get.call_count, attempts)
                self.assertLessEqual(sum(item.args[0] for item in sleep.call_args_list), 120)

    def test_missing_duplicate_wrong_source_and_wrong_platform_fail(self):
        for change in ['missing', 'duplicate', 'source', 'platform']:
            with self.subTest(change=change):
                plan, fresh, paths, jobs = self.fixture()
                if change == 'missing': paths.pop()
                if change == 'duplicate': paths[-1] = copy.deepcopy(paths[0])
                if change == 'source': paths[0]['baseline'] = '0.4.2'
                if change == 'platform': paths[0]['architecture'] = 'emulated'
                with self.assertRaisesRegex(ValueError, 'coverage'):
                    self.module['aggregate'](plan, fresh, paths, jobs)

    def test_failed_skipped_or_missing_jobs_cannot_publish_success(self):
        for status in ['failure', 'skipped', 'cancelled', None]:
            with self.subTest(status=status):
                plan, fresh, paths, jobs = self.fixture()
                jobs['lifecycle']['result'] = status
                with self.assertRaisesRegex(ValueError, 'required verification job'):
                    self.module['aggregate'](plan, fresh, paths, jobs)

    def test_failed_browser_integrity_or_anonymous_claim_is_refused(self):
        for change in [{'passed': [*self.module['POLICY']['REQUIRED_PROOFS'], 'extra']},
                       {'passed': ['upgrade']}, {'browser_login_and_websocket': False},
                       {'public_archive_cli': False}, {'execution': 'emulated'},
                       {'app_image': 'unreviewed'}, {'operator_path': '/synthetic/private'}]:
            with self.subTest(change=change):
                plan, fresh, paths, jobs = self.fixture()
                paths[0].update(change)
                with self.assertRaisesRegex(ValueError, 'lifecycle proof'):
                    self.module['aggregate'](plan, fresh, paths, jobs)

    def test_fresh_install_must_cover_both_architectures_and_exact_archive(self):
        for change in ['missing', 'duplicate', 'archive', 'anonymous', 'private']:
            with self.subTest(change=change):
                plan, fresh, paths, jobs = self.fixture()
                if change == 'missing': fresh.pop()
                if change == 'duplicate': fresh[-1] = copy.deepcopy(fresh[0])
                if change == 'archive': fresh[0]['release_asset_digest'] = 'unreviewed'
                if change == 'anonymous': fresh[0]['anonymous_pull'] = False
                if change == 'private': fresh[0]['operator_path'] = '/synthetic/private'
                with self.assertRaises(ValueError):
                    self.module['aggregate'](plan, fresh, paths, jobs)

    def test_plan_cannot_weaken_the_native_platform_contract(self):
        plan, fresh, paths, jobs = self.fixture()
        plan['runners'] = {'ubuntu-24.04': 'x86_64'}
        with self.assertRaisesRegex(ValueError, 'platform contract'):
            self.module['aggregate'](plan, fresh, paths, jobs)
