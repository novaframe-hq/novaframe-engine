import importlib.util
import unittest
from pathlib import Path
SPEC = importlib.util.spec_from_file_location('linux_packages', Path(__file__).parents[1] / 'scripts/verify-linux-packages.py')
GATE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GATE)

class LinuxPackageMetadata(unittest.TestCase):
    def test_exact_package_metadata(self):
        for name, arch in [('novaframe', 'amd64'), ('Novaframe', 'x86_64')]:
            GATE.validate_metadata(name, '0.4.18', arch, 'Novaframe', '0.4.18', arch)
    def test_reject_wrong_identity_version_and_architecture(self):
        for args in [('Other', '0.4.18', 'amd64'), ('Novaframe', '0.4.17', 'amd64'), ('Novaframe', '0.4.18', 'arm64')]:
            with self.assertRaises(ValueError):
                GATE.validate_metadata(*args, 'Novaframe', '0.4.18', 'amd64')

if __name__ == '__main__': unittest.main()
