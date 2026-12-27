"""Synthetic metadata and hash tests; no real assets, keys or network."""
import copy
import hashlib
import importlib.util
import tempfile
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location('resume', Path(__file__).parents[1] / 'scripts/verify-resume-0418.py')
G = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(G)


class GateTest(unittest.TestCase):
    def setUp(self):
        self.run = dict(id=G.RUN, head_sha=G.SOURCE, head_branch='main', event='workflow_dispatch', path='.github/workflows/release.yml', run_attempt=1, status='completed', conclusion='failure')
        self.jobs = dict(total_count=len(G.JOBS), jobs=[dict(id=i, name=n, conclusion=c, status='completed') for i, (n, c) in G.JOBS.items()])
        self.draft = dict(id=G.RELEASE, tag_name=G.TAG, target_commitish=G.SOURCE, draft=True, prerelease=False, assets=[dict(name=n, size=s, digest='sha256:' + d, state='uploaded') for n, (s, d) in G.ASSETS.items()])
        self.latest = dict(tag_name=G.PREVIOUS, draft=False, prerelease=False)
        self.tag = dict(ref='refs/tags/' + G.TAG, object=dict(type='commit', sha=G.SOURCE))

    def test_valid_pinned_metadata(self):
        G.verify_run(self.run, self.jobs)
        G.verify_draft(self.draft)
        G.verify_refs([], self.latest, False)
        G.verify_refs([self.tag], self.latest, True)

    def test_run_identity_attempt_and_job_outcome_fail_closed(self):
        for key, value in [('head_sha', 'wrong'), ('run_attempt', 2), ('conclusion', 'success')]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                G.verify_run({**self.run, key: value}, self.jobs)
        altered = copy.deepcopy(self.jobs)
        altered['jobs'][1]['conclusion'] = 'failure'
        with self.assertRaises(ValueError): G.verify_run(self.run, altered)

    def test_draft_identity_mutation_publish_and_digest_fail_closed(self):
        for key, value in [('target_commitish', 'wrong'), ('draft', False), ('id', 1)]:
            with self.subTest(key=key), self.assertRaises(ValueError): G.verify_draft({**self.draft, key: value})
        for key, value in [('digest', 'sha256:bad'), ('state', 'starter'), ('size', 0)]:
            altered = copy.deepcopy(self.draft); altered['assets'][0][key] = value
            with self.subTest(key=key), self.assertRaises(ValueError): G.verify_draft(altered)
        altered = copy.deepcopy(self.draft); altered['assets'].pop()
        with self.assertRaises(ValueError): G.verify_draft(altered)

    def test_tag_and_previous_latest_fail_closed(self):
        with self.assertRaises(ValueError): G.verify_refs([self.tag], self.latest, False)
        with self.assertRaises(ValueError): G.verify_refs([], self.latest, True)
        with self.assertRaises(ValueError): G.verify_refs([{**self.tag, 'object': {'type': 'commit', 'sha': 'wrong'}}], self.latest, True)
        with self.assertRaises(ValueError): G.verify_refs([], {**self.latest, 'tag_name': 'other'}, False)

    def test_exact_local_files_and_same_size_changed_bytes(self):
        with tempfile.TemporaryDirectory() as temp:
            d = Path(temp); f = d / 'synthetic'; f.write_bytes(b'abc')
            expected = {'synthetic': (3, hashlib.sha256(b'abc').hexdigest())}
            G.verify_files(d, expected)
            f.write_bytes(b'def')
            with self.assertRaises(ValueError): G.verify_files(d, expected)
            f.write_bytes(b'abc'); (d / 'extra').write_bytes(b'1')
            with self.assertRaises(ValueError): G.verify_files(d, expected)

if __name__ == '__main__': unittest.main()
