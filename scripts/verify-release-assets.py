#!/usr/bin/env python3
"""Local-only fail-closed verification of the exact downloaded draft release."""
import base64
import json
import plistlib
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / 'src-tauri' / 'tauri.conf.json'
ENTITLEMENTS = ROOT / 'src-tauri' / 'entitlements.plist'


def require(condition, message):
    if not condition:
        raise ValueError(message)


def decode(value):
    return base64.b64decode(value.strip(), validate=True)


def validate_manifest(assets, version, repo):
    files = {p.name: p for p in assets.iterdir()}
    require(all(p.is_file() and not p.is_symlink() and p.stat().st_size for p in files.values()), 'Invalid/empty release asset')
    bundles = {}
    for suffix in ('.exe', '.msi', '.dmg', '.app.tar.gz', '.deb', '.rpm'):
        matches = [p for p in files.values() if p.name.endswith(suffix)]
        require(len(matches) == 1, f'Expected one {suffix} asset')
        bundles[suffix] = matches[0]
        if suffix != '.app.tar.gz':
            require(version in matches[0].name, f'Incorrect version in {suffix} filename')
    signed = [bundles[s] for s in ('.exe', '.msi', '.app.tar.gz')]
    names = {p.name for p in bundles.values()} | {p.name + '.sig' for p in signed} | {'latest.json'}
    require(files.keys() == names, 'Missing or unexpected release assets')
    manifest = json.loads(files['latest.json'].read_text())
    require(manifest['version'] == version, 'Updater manifest version mismatch')
    platforms = manifest['platforms']
    required = {'darwin-aarch64', 'darwin-x86_64', 'windows-x86_64'}
    require(required <= platforms.keys(), 'Missing updater platform')
    prefix = f'/{repo}/releases/download/app-v{version}/'
    for platform, entry in platforms.items():
        url = urlsplit(entry['url'])
        require(url.scheme == 'https' and url.netloc == 'github.com' and not url.query and not url.fragment, 'Unexpected updater URL')
        path = unquote(url.path)
        require(path.startswith(prefix), 'Updater URL is not the exact release')
        name = path[len(prefix):]
        if platform in ('darwin-aarch64', 'darwin-x86_64', 'darwin-aarch64-app', 'darwin-x86_64-app'):
            require(name == bundles['.app.tar.gz'].name, 'Mac updater must use the universal archive')
        elif platform == 'windows-x86_64':
            require(name in (bundles['.exe'].name, bundles['.msi'].name), 'Unexpected Windows installer')
        elif platform == 'windows-x86_64-msi':
            require(name == bundles['.msi'].name, 'Unexpected MSI installer')
        elif platform == 'windows-x86_64-nsis':
            require(name == bundles['.exe'].name, 'Unexpected NSIS installer')
        else:
            raise ValueError('Unexpected updater platform: ' + platform)
        require(name + '.sig' in files, 'No signature for manifest asset')
        require(decode(entry['signature']) == decode(files[name + '.sig'].read_text()), 'Manifest signature differs from asset signature')
    return bundles, signed


def run(*args):
    return subprocess.check_output(args, text=False)


def verify_app(path, version, config):
    require((path / 'Contents/_CodeSignature/CodeResources').is_file(), 'Missing app bundle seal')
    info = plistlib.loads((path / 'Contents/Info.plist').read_bytes())
    require(info['CFBundleShortVersionString'] == version and info['CFBundleIdentifier'] == config['identifier'], 'Mac app identity/version mismatch')
    executable = path / 'Contents/MacOS' / info['CFBundleExecutable']
    require(set(run('/usr/bin/lipo', '-archs', str(executable)).decode().split()) == {'arm64', 'x86_64'}, 'Mac app is not universal')
    run('/usr/bin/codesign', '--verify', '--deep', '--strict', str(path))
    actual = run('/usr/bin/codesign', '--display', '--entitlements', '-', '--xml', str(path))
    require(plistlib.loads(actual) == plistlib.loads(ENTITLEMENTS.read_bytes()), 'Mac app entitlement mismatch')


def verify(assets, version, repo):
    config = json.loads(CONFIG.read_text())
    require(config['version'] == version, 'Source version mismatch')
    bundles, signed = validate_manifest(assets, version, repo)
    with tempfile.TemporaryDirectory(prefix='nova-release-gate-') as temp:
        work = Path(temp)
        pub = work / 'pubkey'
        pub.write_bytes(decode(config['plugins']['updater']['pubkey']))
        for artifact in signed:
            sig = work / 'signature'
            sig.write_bytes(decode(Path(str(artifact) + '.sig').read_text()))
            run('minisign', '-Vm', str(artifact), '-p', str(pub), '-x', str(sig))
        # Only extract after signature verification. The archive is produced by the
        # reviewed Tauri build and must yield the exact expected app bundle.
        archive = work / 'archive'; archive.mkdir()
        run('/usr/bin/tar', '-xzf', str(bundles['.app.tar.gz']), '-C', str(archive))
        app = archive / 'Novaframe.app'
        verify_app(app, version, config)
        mount = work / 'dmg'; mount.mkdir()
        run('/usr/bin/hdiutil', 'attach', '-readonly', '-nobrowse', '-mountpoint', str(mount), str(bundles['.dmg']))
        try:
            dmg_app = mount / 'Novaframe.app'
            verify_app(dmg_app, version, config)
            # Both distribution paths must carry the same sealed app bytes.
            run('/usr/bin/diff', '-qr', str(app), str(dmg_app))
        finally:
            run('/usr/bin/hdiutil', 'detach', str(mount))
    print('Validated complete draft: manifest, three updater signatures and sealed universal Mac app in archive and DMG.')


if __name__ == '__main__':
    verify(Path(sys.argv[1]).resolve(), sys.argv[2], sys.argv[3])
