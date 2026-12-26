#!/usr/bin/env python3
"""Inspect local Linux package headers, never install or execute their contents."""
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def validate_metadata(name, version, arch, expected_name, expected_version, expected_arch):
    if (name.strip().lower(), version.strip(), arch.strip()) != (expected_name.lower(), expected_version, expected_arch):
        raise ValueError('Linux package identity, version or architecture mismatch')


def inspect(assets, version):
    config = json.loads((ROOT / 'src-tauri/tauri.conf.json').read_text())
    if version != config['version']:
        raise ValueError('Linux version differs from source')
    debs, rpms = list(assets.glob('*.deb')), list(assets.glob('*.rpm'))
    if len(debs) != 1 or len(rpms) != 1:
        raise ValueError('Expected exactly one DEB and one RPM')
    def field(key):
        return subprocess.check_output(['dpkg-deb', '-f', str(debs[0]), key], text=True).strip()
    validate_metadata(field('Package'), field('Version'), field('Architecture'), config['productName'], version, 'amd64')
    metadata = subprocess.check_output(['rpm', '-qp', '--queryformat', '%{NAME}\\n%{VERSION}\\n%{ARCH}\\n', str(rpms[0])], text=True)
    name, package_version, arch = metadata.splitlines()
    validate_metadata(name, package_version, arch, config['productName'], version, 'x86_64')
    print('Linux DEB/RPM package identity, source version and architecture verified')

if __name__ == '__main__':
    inspect(Path(sys.argv[1]).resolve(), sys.argv[2])
