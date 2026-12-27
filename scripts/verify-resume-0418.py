#!/usr/bin/env python3
"""One-use 0.4.18 draft proof: metadata GETs and local files only."""
import argparse
import hashlib
import json
import subprocess
from pathlib import Path

REPO = 'novaframe-hq/novaframe-engine'
SOURCE = '56e4631f85d323b57041cd2bbd8421be6aac032c'
RELEASE = 499005482
RUN = 52029705858
TAG = 'app-v0.4.18'
PREVIOUS = 'app-v0.4.17'
JOBS = {
    160872940827: ('prepare', 'success'),
    160874650795: ('release (windows-latest)', 'success'),
    160874650828: ('release (macos-latest, --target universal-apple-darwin)', 'success'),
    160874650946: ('release (ubuntu-22.04, --bundles deb,rpm --config {"bundle":{"createUpdaterArtifacts":false}})', 'success'),
    160879245178: ('verify-linux', 'failure'),
    160879315767: ('publish', 'skipped'),
    160879316868: ('sync-to-supabase', 'skipped'),
}
# Recorded from authenticated draft metadata after all three build jobs passed.
ASSETS = {
    'latest.json': (4455, 'd5eef5da9db22ff8321387902a70cd570c86af0988a1cbec7fef6d296f11c411'),
    'Novaframe-0.4.18-1.x86_64.rpm': (8997348, 'ceb4ba0e2a45936a2053ed48261a97a8f0f3a921c3c3a00ffd66702d58a3bb70'),
    'Novaframe_0.4.18_amd64.deb': (8992208, '15c3196c862c3eeef7950726d6879b9cfe040c4a64c8d21eacdb8d408df8ecfc'),
    'Novaframe_0.4.18_universal.dmg': (15038495, '741374d31a6850da85cf46a319b0eb30254a31a78d50ff03a6420aebcd419115'),
    'Novaframe_0.4.18_x64-setup.exe': (4681537, '9f74adc07fc87492d1b250494114d4f54ebc717aee67d5889008a345c4d895ed'),
    'Novaframe_0.4.18_x64-setup.exe.sig': (440, '0281e8c35337377b61247ffa92910c51b188c2a9c2d542f3d426c2a70d656cd5'),
    'Novaframe_0.4.18_x64_en-US.msi': (7086080, 'abbd37f58844cd42303eddc75139cd686543223d2f29c7673ea2be8c31a82e05'),
    'Novaframe_0.4.18_x64_en-US.msi.sig': (440, 'ef1a50dea299c32073faefae3e9473d7cabc56b46f603325a4bc1f42abd350ab'),
    'Novaframe_universal.app.tar.gz': (15154222, '0ae8116295edeaa739e63357b63c367edf95d65e4757e082d6054a8ce3b362b1'),
    'Novaframe_universal.app.tar.gz.sig': (428, '860a6e983b745f0be7cdf972d51778122cd6a34a8c821b0f1d51470d98b39a9c'),
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify_run(run, jobs):
    require(run.get('id') == RUN and run.get('head_sha') == SOURCE
            and run.get('head_branch') == 'main' and run.get('event') == 'workflow_dispatch'
            and run.get('path') == '.github/workflows/release.yml'
            and run.get('run_attempt') == 1 and run.get('status') == 'completed'
            and run.get('conclusion') == 'failure', 'Original run identity or attempt mismatch')
    rows = jobs.get('jobs', [])
    observed = {j['id']: (j['name'], j['conclusion']) for j in rows if j.get('status') == 'completed'}
    require(jobs.get('total_count') == len(JOBS) == len(rows) and observed == JOBS,
            'Original platform/verification job outcomes changed')


def verify_draft(draft):
    require(draft.get('id') == RELEASE and draft.get('tag_name') == TAG
            and draft.get('target_commitish') == SOURCE and draft.get('draft') is True
            and draft.get('prerelease') is False, 'Draft identity no longer matches exact source')
    rows = draft.get('assets', [])
    observed = {a['name']: (a['size'], a['digest']) for a in rows if a.get('state') == 'uploaded'}
    expected = {name: (size, 'sha256:' + digest) for name, (size, digest) in ASSETS.items()}
    require(len(rows) == len(ASSETS) and observed == expected, 'Draft asset set or digest changed')


def verify_refs(refs, latest, tag_created):
    require(latest.get('tag_name') == PREVIOUS and latest.get('draft') is False
            and latest.get('prerelease') is False, 'Previous public release changed')
    if tag_created:
        require(len(refs) == 1 and refs[0].get('ref') == 'refs/tags/' + TAG
                and refs[0].get('object', {}).get('type') == 'commit'
                and refs[0]['object'].get('sha') == SOURCE, 'Created tag does not point to exact original source')
    else:
        require(refs == [], 'Unexpected pre-existing tag; owner review required')


def verify_files(directory, expected):
    children = list(directory.iterdir())
    require(len(children) == len(expected) and {p.name for p in children} == set(expected), 'Downloaded asset set mismatch')
    for file in children:
        size, digest = expected[file.name]
        require(file.is_file() and not file.is_symlink() and file.stat().st_size == size, 'Downloaded asset size/type mismatch')
        with file.open('rb') as source:
            require(hashlib.file_digest(source, 'sha256').hexdigest() == digest, 'Downloaded digest mismatch')


def get(endpoint):
    return json.loads(subprocess.check_output(['gh', 'api', '--method', 'GET', 'repos/' + REPO + '/' + endpoint]))


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--metadata', action='store_true')
    mode.add_argument('--files', type=Path)
    parser.add_argument('--linux-only', action='store_true')
    parser.add_argument('--tag-created', action='store_true')
    args = parser.parse_args()
    require(not (args.metadata and args.linux_only or args.files and args.tag_created), 'Invalid verifier flags')
    if args.metadata:
        verify_run(get(f'actions/runs/{RUN}'), get(f'actions/runs/{RUN}/attempts/1/jobs?per_page=100'))
        verify_draft(get(f'releases/{RELEASE}'))
        verify_refs(get(f'git/matching-refs/tags/{TAG}'), get('releases/latest'), args.tag_created)
        print('Exact original run, draft, recorded asset set and tag/public-release state verified')
    else:
        expected = {n: v for n, v in ASSETS.items() if n.endswith(('.deb', '.rpm'))} if args.linux_only else ASSETS
        verify_files(args.files, expected)
        print(f'Verified {len(expected)} exact local artifact byte hashes')


if __name__ == '__main__':
    main()
