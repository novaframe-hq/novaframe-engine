"""Synthetic metadata-only checks. No signing key, network or real installer."""
import base64
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location('release_assets', Path(__file__).parents[1] / 'scripts/verify-release-assets.py')
GATE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GATE)
VER = '0.4.18'
REPO = 'novaframe-hq/novaframe-engine'


class ManifestGate(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name)
        self.names = [f'Novaframe_{VER}_x64-setup.exe', f'Novaframe_{VER}_x64.msi', f'Novaframe_{VER}_universal.dmg', 'Novaframe_universal.app.tar.gz', f'Novaframe_{VER}_amd64.deb', f'Novaframe_{VER}_x86_64.rpm']
        for name in self.names:
            (self.dir / name).write_text('synthetic')
        self.sig = base64.b64encode(b'not a cryptographic signature').decode()
        for name in (self.names[0], self.names[1], self.names[3]):
            (self.dir / (name + '.sig')).write_text(self.sig)
        self.manifest = {'version': VER, 'platforms': {}}
        for platform, name in [('windows-x86_64', self.names[0]), ('windows-x86_64-msi', self.names[1]), ('darwin-aarch64', self.names[3]), ('darwin-x86_64', self.names[3])]:
            self.manifest['platforms'][platform] = {'url': f'https://github.com/{REPO}/releases/download/app-v{VER}/{name}', 'signature': self.sig}
        self.write()

    def write(self):
        (self.dir / 'latest.json').write_text(json.dumps(self.manifest))

    def check(self):
        return GATE.validate_manifest(self.dir, VER, REPO)

    def test_valid_metadata(self):
        bundles, signed = self.check()
        self.assertEqual(len(bundles), 6)
        self.assertEqual(len(signed), 3)

    def test_missing_installer(self):
        (self.dir / self.names[5]).unlink()
        with self.assertRaises(ValueError): self.check()

    def test_unexpected_asset(self):
        (self.dir / 'other').write_text('synthetic')
        with self.assertRaises(ValueError): self.check()

    def test_missing_platform(self):
        del self.manifest['platforms']['darwin-aarch64']; self.write()
        with self.assertRaises(ValueError): self.check()

    def test_nonmatching_version(self):
        self.manifest['version'] = '0.4.17'; self.write()
        with self.assertRaises(ValueError): self.check()

    def test_asset_url_not_exact_release(self):
        self.manifest['platforms']['darwin-aarch64']['url'] = 'https://github.com/other/repo/releases/latest/download/Novaframe_universal.app.tar.gz'; self.write()
        with self.assertRaises(ValueError): self.check()

    def test_manifest_signature_mismatch(self):
        self.manifest['platforms']['darwin-aarch64']['signature'] = base64.b64encode(b'different').decode(); self.write()
        with self.assertRaises(ValueError): self.check()

    def test_empty_asset(self):
        (self.dir / self.names[0]).write_bytes(b'')
        with self.assertRaises(ValueError): self.check()


if __name__ == '__main__':
    unittest.main()
