#!/usr/bin/env python3
"""Upload only the four verified public 0.4.18 installers, never change DB state."""
import argparse
import hashlib
import os
import runpy
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

PROOF = runpy.run_path(str(Path(__file__).with_name('verify-resume-0418.py')))
ASSETS = PROOF['ASSETS']
RELEASE = PROOF['RELEASE']
SOURCE = PROOF['SOURCE']
TAG = PROOF['TAG']
PROJECT = 'https://pdbyxxbrzfxeknjkgkfw.supabase.co'
BUCKET = 'engine-releases'
INSTALLERS = {
    'Novaframe_0.4.18_x64-setup.exe': 'NovaframeEngine-Setup-0.4.18.exe',
    'Novaframe_0.4.18_universal.dmg': 'NovaframeEngine-0.4.18.dmg',
    'Novaframe_0.4.18_amd64.deb': 'NovaframeEngine-0.4.18-amd64.deb',
    'Novaframe-0.4.18-1.x86_64.rpm': 'NovaframeEngine-0.4.18-x86_64.rpm',
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify_metadata(release, latest, tag):
    require(release.get('id') == RELEASE and release.get('tag_name') == TAG
            and release.get('target_commitish') == SOURCE and release.get('draft') is False
            and release.get('prerelease') is False, 'Published release identity changed')
    require(latest.get('id') == RELEASE and latest.get('tag_name') == TAG, 'Latest public release changed')
    require(tag.get('ref') == 'refs/tags/' + TAG and tag.get('object', {}).get('type') == 'commit'
            and tag['object'].get('sha') == SOURCE, 'Published tag target changed')
    rows = release.get('assets', [])
    observed = {a['name']: (a['size'], a['digest']) for a in rows if a.get('state') == 'uploaded'}
    require(len(rows) == len(ASSETS) and observed == {n: (s, 'sha256:' + h) for n, (s, h) in ASSETS.items()},
            'Published asset metadata differs from the verified draft')


def verify_input(directory):
    PROOF['verify_files'](directory, {name: ASSETS[name] for name in INSTALLERS})


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def upload(directory, project, service_key, opener=None):
    require(project.rstrip('/') == PROJECT and bool(service_key), 'Unexpected storage project or missing runner credential')
    verify_input(directory)
    opener = opener or build_opener(NoRedirect())
    headers = {'Authorization': 'Bearer ' + service_key, 'apikey': service_key}
    # No overwrite, delete or automatic retries: on partial failure keep old
    # pointer intact; owner can review the existing versioned objects.
    try:
        for name, dest in INSTALLERS.items():
            request = Request(f'{PROJECT}/storage/v1/object/{BUCKET}/{dest}', data=(directory / name).read_bytes(),
                              headers={**headers, 'Content-Type': 'application/octet-stream', 'x-upsert': 'false'}, method='POST')
            with opener.open(request, timeout=120) as response:
                require(200 <= response.status < 300, 'Storage upload did not succeed')
            print('Uploaded new versioned object:', dest)
        for name, dest in INSTALLERS.items():
            request = Request(f'{PROJECT}/storage/v1/object/authenticated/{BUCKET}/{dest}',
                              headers={**headers, 'Cache-Control': 'no-cache'}, method='GET')
            with opener.open(request, timeout=120) as response:
                require(response.status == 200, 'Storage readback did not succeed')
                size, digest = ASSETS[name]
                data = response.read(size + 1)
            require(len(data) == size and hashlib.sha256(data).hexdigest() == digest, 'Storage readback bytes differ')
            print('Verified storage readback:', dest, size, digest)
    except (HTTPError, URLError, TimeoutError, OSError) as error:
        # Do not log response bodies, request headers or exception representations.
        raise ValueError('Storage request failed; preserve prior pointer and review partial upload') from None
    print('FOUR INSTALLERS VERIFIED; no latest release pointer changed')


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--metadata', action='store_true')
    mode.add_argument('--verify-input', type=Path)
    mode.add_argument('--upload', type=Path)
    args = parser.parse_args()
    if args.metadata:
        get = PROOF['get']
        verify_metadata(get(f'releases/{RELEASE}'), get('releases/latest'), get(f'git/ref/tags/{TAG}'))
        print('Exact published release, tag and ten recorded asset digests verified')
    elif args.verify_input:
        verify_input(args.verify_input)
        print('Four exact local installer hashes verified')
    else:
        upload(args.upload, os.environ.get('SUPABASE_URL', ''), os.environ.get('SERVICE_KEY', ''))


if __name__ == '__main__':
    main()
