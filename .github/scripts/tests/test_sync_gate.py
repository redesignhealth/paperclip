import json
import os
import tempfile
import unittest
from unittest import mock

import _path  # noqa: F401
import sync_gate as sg
from fakes import SHA, SHA2

DIG = "sha256:" + "a" * 64


def doc(**kw):
    base = {"state": "sync", "head": SHA, "digest": DIG, "empty": False}
    base.update(kw)
    return json.dumps(base)


class ParseTests(unittest.TestCase):
    def test_valid_sync_and_not_sync(self):
        s = sg.parse(doc(), SHA)
        self.assertEqual((s.state, s.head, s.digest, s.empty), ("sync", SHA, DIG, False))
        self.assertTrue(sg.parse(doc(empty=True), SHA).empty)
        n = sg.parse(json.dumps({"state": "not-sync", "head": SHA, "reason": "NO_MERGE"}), SHA)
        self.assertEqual((n.state, n.reason), ("not-sync", "NO_MERGE"))

    def test_anything_doubtful_is_unavailable(self):
        bad = [
            None, "", "   ", "not json", "[]", "5", doc(state="approve"), doc(state=None), doc(head=SHA2), doc(head="abc"),
            doc(digest=None), doc(digest="sha256:" + "A" * 64), doc(digest="sha256:" + "a" * 63), doc(digest=DIG + "\n"),
            doc(empty="true"), doc(empty=1), doc(empty=None), "x" * 5000,
            json.dumps({"state": "sync", "head": SHA}),
        ]
        for text in bad:
            with self.subTest(text=str(text)[:40]):
                self.assertEqual(sg.parse(text, SHA).state, "unavailable")
        self.assertEqual(sg.parse(doc(), "short").state, "unavailable")

    def test_hostile_reason_is_dropped_and_extras_are_not_forwarded(self):
        n = sg.parse(json.dumps({"state": "not-sync", "head": SHA, "reason": "x`\n@team"}), SHA)
        self.assertEqual(n.state, "not-sync")
        self.assertEqual(n.reason, "")
        s = sg.parse(doc(path="../../x", note="<script>"), SHA)
        self.assertEqual(json.loads(s.to_json()), {"state": "sync", "head": SHA, "digest": DIG, "empty": False})

    def test_round_trip_through_the_job_output(self):
        for s in (sg.parse(doc(), SHA), sg.parse(doc(empty=True), SHA), sg.UNAVAILABLE,
                  sg.SyncShape("not-sync", head=SHA, reason="BASE_NOT_MERGE")):
            self.assertEqual(sg.parse(s.to_json(), SHA), s if s.state != "unavailable" else sg.UNAVAILABLE)


class MainTests(unittest.TestCase):
    def run_main(self, text, expected=SHA):
        with tempfile.TemporaryDirectory() as td:
            res = os.path.join(td, "r.json")
            out = os.path.join(td, "out")
            if text is not None:
                with open(res, "w") as fh:
                    fh.write(text)
            env = {"EXPECTED_HEAD_SHA": expected, "SYNC_RESULT_FILE": res, "GITHUB_OUTPUT": out}
            with mock.patch.dict(os.environ, env, clear=True):
                self.assertEqual(sg.main(), 0)
            with open(out) as fh:
                return fh.read()

    def test_writes_a_single_validated_line(self):
        line = self.run_main(doc())
        self.assertEqual(line.count("\n"), 1)
        self.assertTrue(line.startswith("sync="))
        self.assertEqual(sg.parse(line[len("sync="):].strip(), SHA).state, "sync")

    def test_missing_file_wrong_head_or_garbage_publish_unavailable(self):
        for text, expected in ((None, SHA), (doc(head=SHA2), SHA), ("garbage", SHA), (doc(), "nothex")):
            with self.subTest(text=text):
                self.assertEqual(self.run_main(text, expected).strip(), 'sync={"state":"unavailable"}')


if __name__ == "__main__":
    unittest.main()
