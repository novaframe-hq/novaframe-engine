"""Synthetic release metadata and upload/readback checks; no network or real key."""
import copy
import hashlib
import importlib.util
import tempfile
import unittest
from pathlib import Path
from urllib.error import HTTPError
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('upload_0418', Path(__file__).parents[1] / 'scripts/upload-storefront-0418.py')
G = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(G)


class Response:
    status = 200
    def __init__(self, data=b''): self.data = data
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def read(self, count): return self.data[:count]


class SyntheticOpener:
    def __init__(self): self.requests = []; self.objects = {}; self.corrupt = False; self.fail = False
    def open(self, request, timeout):
        self.requests.append(request)
        dest = request.full_url.rsplit('/', 1)[1]
        if request.method == 'POST':
            if self.fail: raise HTTPError(request.full_url, 400, 'synthetic', {}, None)
            self.objects[dest] = request.data
            return Response()
        return Response(b'corrupt' if self.corrupt else self.objects[dest])


class UploadTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.expected = {}
        for i, name in enumerate(G.INSTALLERS):
            data = f'synthetic {i}'.encode(); (self.directory / name).write_bytes(data)
            self.expected[name] = (len(data), hashlib.sha256(data).hexdigest())
        self.opener = SyntheticOpener()

    def test_release_metadata_exact_and_fail_closed(self):
        release = dict(id=G.RELEASE, tag_name=G.TAG, target_commitish=G.SOURCE, draft=False, prerelease=False,
                       assets=[dict(name=n, size=s, digest='sha256:' + h, state='uploaded') for n, (s, h) in G.ASSETS.items()])
        latest = dict(id=G.RELEASE, tag_name=G.TAG)
        tag = dict(ref='refs/tags/' + G.TAG, object=dict(type='commit', sha=G.SOURCE))
        G.verify_metadata(release, latest, tag)
        for changed in ({**release, 'draft': True}, {**release, 'id': 1}, {**release, 'target_commitish': 'wrong'}):
            with self.assertRaises(ValueError): G.verify_metadata(changed, latest, tag)
        changed = copy.deepcopy(release); changed['assets'][0]['digest'] = 'sha256:bad'
        with self.assertRaises(ValueError): G.verify_metadata(changed, latest, tag)
        with self.assertRaises(ValueError): G.verify_metadata(release, {**latest, 'tag_name': 'other'}, tag)
        with self.assertRaises(ValueError): G.verify_metadata(release, latest, {**tag, 'object': {'type': 'commit', 'sha': 'other'}})

    def test_exact_four_uploads_no_overwrite_then_readback(self):
        with patch.object(G, 'ASSETS', self.expected): G.upload(self.directory, G.PROJECT, 'synthetic-key', self.opener)
        self.assertEqual([r.method for r in self.opener.requests], ['POST'] * 4 + ['GET'] * 4)
        self.assertEqual(set(self.opener.objects), set(G.INSTALLERS.values()))
        self.assertTrue(all(r.get_header('X-upsert') == 'false' for r in self.opener.requests[:4]))
        self.assertTrue(all('0.4.18' in r.full_url and '/storage/v1/object/' in r.full_url for r in self.opener.requests))
        self.assertTrue(all('/authenticated/' in r.full_url for r in self.opener.requests[4:]))

    def test_invalid_input_or_wrong_project_stops_before_network(self):
        with patch.object(G, 'ASSETS', self.expected):
            with self.assertRaises(ValueError): G.upload(self.directory, 'https://other.invalid', 'synthetic-key', self.opener)
            next(self.directory.iterdir()).write_bytes(b'changed')
            with self.assertRaises(ValueError): G.upload(self.directory, G.PROJECT, 'synthetic-key', self.opener)
        self.assertEqual(self.opener.requests, [])

    def test_upload_conflict_failure_stops_without_overwrite_or_delete(self):
        self.opener.fail = True
        with patch.object(G, 'ASSETS', self.expected), self.assertRaises(ValueError):
            G.upload(self.directory, G.PROJECT, 'synthetic-key', self.opener)
        self.assertEqual([r.method for r in self.opener.requests], ['POST'])

    def test_corrupt_readback_is_not_success(self):
        self.opener.corrupt = True
        with patch.object(G, 'ASSETS', self.expected), self.assertRaises(ValueError):
            G.upload(self.directory, G.PROJECT, 'synthetic-key', self.opener)
        self.assertEqual([r.method for r in self.opener.requests], ['POST'] * 4 + ['GET'])

    def test_no_redirect(self):
        self.assertIsNone(G.NoRedirect().redirect_request(None, None, 302, '', {}, 'https://other.invalid'))


if __name__ == '__main__': unittest.main()
