import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import deploy


class FakeDeployment:
    def __init__(self):
        self.version = '0.10.16'
        self.latest = '0.10.17'
        self.installed_versions = []
        self.fail_pilot = False
        self.fail_update = False
        self.tested = []

    def installed(self):
        return {'version': self.version, 'nodes': {deploy.PACKAGE + '.waxum': 9}}

    def metadata(self, version):
        assert version == 'latest'
        return {'version': self.latest, 'dist': {}}

    def idle(self):
        return True

    def identity(self):
        return ['container', 'started', 'image']

    def confirm(self, expected, identity):
        assert self.installed() == expected
        assert identity == self.identity()

    def pilot(self, before, candidate, image):
        self.tested.append(candidate['version'])
        if self.fail_pilot:
            raise deploy.ReleaseError('Simulated pilot failure')
        return {'current': 9, 'latest': 9, 'latestByType': self.installed()['nodes']}

    def install(self, version):
        self.installed_versions.append(version)
        self.version = version
        if self.fail_update and version == self.latest:
            raise deploy.ReleaseError('Simulated update failure')


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.state = Path(scratch.name)
        self.manager = FakeDeployment()
        regular = patch.object(deploy, 'docker', return_value=b'regular')
        regular.start()
        self.addCleanup(regular.stop)

    def test_verify_leaves_production_untouched(self):
        deploy.deploy(self.manager, 'verify', self.state)
        self.assertEqual(self.manager.tested, ['0.10.17'])
        self.assertEqual(self.manager.installed_versions, [])

    def test_install_is_idempotent(self):
        deploy.deploy(self.manager, 'sync', self.state)
        deploy.deploy(self.manager, 'sync', self.state)
        self.assertEqual(self.manager.installed_versions, ['0.10.17'])
        self.assertFalse((self.state / 'deployment.json').exists())

    def test_failed_pilot_blocks_install(self):
        self.manager.fail_pilot = True
        with self.assertRaises(deploy.ReleaseError):
            deploy.deploy(self.manager, 'sync', self.state)
        self.assertEqual(self.manager.installed_versions, [])
        self.assertEqual(json.loads((self.state / 'blocked.json').read_bytes())['version'], '0.10.17')

    def test_failed_update_reinstalls_previous_version_once(self):
        self.manager.fail_update = True
        with self.assertRaisesRegex(deploy.ReleaseError, 'revertida para 0.10.16'):
            deploy.deploy(self.manager, 'sync', self.state)
        self.assertFalse((self.state / 'deployment.json').exists())
        with self.assertRaisesRegex(deploy.ReleaseError, 'bloqueada'):
            deploy.deploy(self.manager, 'sync', self.state)
        self.assertEqual(self.manager.installed_versions, ['0.10.17', '0.10.16'])

    def test_pending_deployment_reverts_on_next_run(self):
        deploy.save_state(self.state / 'deployment.json', {
            'before': self.manager.installed(), 'candidate': '0.10.17',
            'identity': self.manager.identity(),
        })
        self.manager.version = '0.10.17'
        with self.assertRaisesRegex(deploy.ReleaseError, 'revertida para 0.10.16'):
            deploy.deploy(self.manager, 'sync', self.state)
        self.assertEqual(self.manager.installed_versions, ['0.10.16'])

    def test_prerelease_is_rejected(self):
        self.manager.latest = '0.10.17-beta.1'
        with self.assertRaises(deploy.ReleaseError):
            deploy.deploy(self.manager, 'sync', self.state)
        self.assertEqual(self.manager.installed_versions, [])
