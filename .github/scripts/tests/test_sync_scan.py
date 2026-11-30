import json
import os
import tempfile
import unittest
from unittest import mock

import _path  # noqa: F401
import gate_lib
import gate_run
import sync_gate
import sync_scan as ss
from fakes import SHA, SHA2, FakeGitHub, pr
from gate_lib import GateError


def doc(**kw):
    base = {
        "state": "scan", "head": SHA, "base": "c" * 40, "files": 3, "added_lines": 40, "findings_total": 1,
        "findings": [{"path": "server/a.ts", "rule": "secret-github-token", "line": 7, "count": 2}],
        "sensitive_total": 1, "sensitive": [{"path": ".github/workflows/x.yml", "kind": "hold"}],
    }
    base.update(kw)
    return json.dumps(base)


CLEAN = doc(findings_total=0, findings=[])
PR_PATH = f"/repos/{gate_lib.REPO}/pulls/7"


def harness(head=SHA):
    return FakeGitHub({PR_PATH: pr(7, head)}), FakeGitHub()


class ParseTests(unittest.TestCase):
    def test_flagged_and_clean(self):
        r = ss.parse(doc(), SHA)
        self.assertEqual((r.state, r.findings_total, r.findings), ("flagged", 1, (("server/a.ts", "secret-github-token", 7, 2),)))
        self.assertEqual(ss.parse(CLEAN, SHA).state, "clean")
        self.assertEqual(ss.parse(json.dumps({"state": "not-sync", "head": SHA}), SHA).state, "not-sync")

    def test_anything_doubtful_is_unavailable(self):
        bad = {
            "none": None, "empty": "", "junk": "not json", "list": "[]", "big": "x" * 50_000,
            "state": doc(state="approve"), "head": doc(head=SHA2), "nohead": doc(head=None),
            "files-str": doc(files="3"), "files-bool": doc(files=True), "files-neg": doc(files=-1), "files-huge": doc(files=10**12),
            "findings-not-list": doc(findings="x"), "finding-not-dict": doc(findings=["x"]),
            "rule-bad": doc(findings=[{"path": "a", "rule": "X`\n@team", "line": 1, "count": 1}]),
            "line-bad": doc(findings=[{"path": "a", "rule": "r", "line": "1", "count": 1}]),
            "kind-bad": doc(sensitive=[{"path": "a", "kind": "H\n"}]),
            "too-many": doc(findings_total=500, findings=[{"path": "a", "rule": "r", "line": 1, "count": 1}] * 61),
            "total-below-list": doc(findings_total=0),
            "total-without-list": doc(findings_total=3, findings=[]),
            "contradiction": doc(state="clean"),
        }
        for name, text in bad.items():
            with self.subTest(name):
                self.assertEqual(ss.parse(text, SHA).state, "unavailable")
        self.assertEqual(ss.parse(doc(), "short").state, "unavailable")

    def test_hostile_paths_are_masked_not_forwarded(self):
        hostile = ["x`\n@team", "<img src=x>", "a|b", "[x](http://e)", "a" * 200, "", None, 5, "line sep", "x\\y"]
        for p in hostile:
            with self.subTest(p=str(p)[:20]):
                r = ss.parse(doc(findings=[{"path": p, "rule": "r", "line": 1, "count": 1}], sensitive=[{"path": p, "kind": "hold"}]), SHA)
                self.assertEqual(r.findings[0][0], "(unsafe-path:invalid)")
                self.assertEqual(r.sensitive[0][0], "(unsafe-path:invalid)")
        masked = "(unsafe-path:0123456789ab)"
        self.assertEqual(ss.parse(doc(findings=[{"path": masked, "rule": "r", "line": 1, "count": 1}]), SHA).findings[0][0], masked)
        self.assertEqual(ss.safe_path("ui/src/[companyPrefix]/a (1).tsx"), "ui/src/[companyPrefix]/a (1).tsx")

    def test_round_trip_and_extras_are_not_forwarded(self):
        r = ss.parse(doc(extra="<script>", note="x"), SHA)
        out = json.loads(r.to_json())
        self.assertEqual(out["state"], "flagged")
        self.assertNotIn("extra", out)
        self.assertNotIn("base", out)
        self.assertEqual(ss.parse(r.to_json(), SHA), r)
        self.assertEqual(json.loads(ss.UNAVAILABLE.to_json()), {"state": "unavailable"})


class RenderTests(unittest.TestCase):
    def test_summary_names_file_rule_sensitive_paths_and_the_limits(self):
        title, summary = ss.render(ss.parse(doc(), SHA))
        self.assertEqual(title, "1 flagged")
        self.assertIn("`server/a.ts` line 7: rule `secret-github-token` (2 lines)", summary)
        self.assertIn("`.github/workflows/x.yml` (hold)", summary)
        self.assertIn("does **not** catch a deliberate backdoor", summary)

    def test_truncation_is_stated_and_clean_says_so(self):
        r = ss.parse(doc(findings_total=90), SHA)
        self.assertIn("and 89 more not shown", ss.render(r)[1])
        self.assertEqual(ss.render(ss.parse(CLEAN, SHA))[0], "Clean")

    def test_unavailable_is_not_a_pass(self):
        title, summary = ss.render(ss.UNAVAILABLE)
        self.assertIn("not a pass", summary)


class PublishTests(unittest.TestCase):
    def test_conclusions(self):
        for text, want in ((doc(), ("completed", "failure")), (CLEAN, ("completed", "success"))):
            with self.subTest(want=want):
                read, app = harness()
                ss.publish(read, app, 7, SHA, ss.parse(text, SHA))
                self.assertEqual(len(app.writes), 1)
                body = app.writes[0][2]
                self.assertEqual((body["name"], body["head_sha"], body["status"], body["conclusion"]), ("sync-scan", SHA, *want))

    def test_unavailable_stays_in_progress_never_success(self):
        read, app = harness()
        ss.publish(read, app, 7, SHA, ss.UNAVAILABLE)
        self.assertEqual(app.conclusions(), {"sync-scan": ("in_progress", None)})
        self.assertNotIn("conclusion", app.writes[0][2])
        self.assertEqual(app.writes[0][2]["status"], "in_progress")

    def test_not_sync_publishes_nothing_and_does_not_even_read(self):
        read, app = harness()
        self.assertEqual(ss.publish(read, app, 7, SHA, ss.ScanResult("not-sync", head=SHA)), "SKIPPED_NOT_SYNC")
        self.assertEqual((app.writes, read.gets), ([], []))

    def test_moved_head_publishes_nothing(self):
        read, app = harness(head=SHA2)
        self.assertEqual(ss.publish(read, app, 7, SHA, ss.parse(doc(), SHA)), "SKIPPED_HEAD_CHANGED")
        self.assertEqual(app.writes, [])

    def test_check_from_another_app_is_refused(self):
        read, app = harness()
        app.post = lambda path, body: {"id": 1, "head_sha": SHA, "app": {"id": 15368}}
        with self.assertRaises(GateError):
            ss.publish(read, app, 7, SHA, ss.parse(doc(), SHA))


class EntryPointTests(unittest.TestCase):
    def run_validate(self, sync_text, scan_text):
        with tempfile.TemporaryDirectory() as d:
            paths = {}
            for name, text in (("sync", sync_text), ("scan", scan_text)):
                paths[name] = os.path.join(d, name)
                if text is not None:
                    with open(paths[name], "w") as fh:
                        fh.write(text)
            out = os.path.join(d, "out")
            env = {"EXPECTED_HEAD_SHA": SHA, "SYNC_RESULT_FILE": paths["sync"], "SCAN_RESULT_FILE": paths["scan"], "GITHUB_OUTPUT": out}
            with mock.patch.dict(os.environ, env):
                ss.main_validate()
            line = open(out).read().strip()
            self.assertTrue(line.startswith("scan="))
            return json.loads(line[5:])["state"]

    SYNC = json.dumps({"state": "sync", "head": SHA, "digest": "sha256:" + "a" * 64, "empty": False, "mechanical_ok": True})
    NOT_SYNC = json.dumps({"state": "not-sync", "head": SHA, "reason": "NO_MERGE"})

    def test_states(self):
        self.assertEqual(self.run_validate(self.SYNC, doc()), "flagged")
        self.assertEqual(self.run_validate(self.SYNC, CLEAN), "clean")
        # the scan crashed or wrote nothing for a head the judge called sync: unavailable, never clean
        self.assertEqual(self.run_validate(self.SYNC, None), "unavailable")
        self.assertEqual(self.run_validate(self.SYNC, "garbage"), "unavailable")
        # not a sync PR, or the judge itself failed: nothing is published, whatever a scan file says
        self.assertEqual(self.run_validate(self.NOT_SYNC, doc()), "not-sync")
        self.assertEqual(self.run_validate(None, doc()), "not-sync")

    def test_publish_main_never_fails_the_job(self):
        env = {"PR_NUMBER": "7", "EXPECTED_HEAD_SHA": SHA, "SCAN": doc(), "GITHUB_TOKEN": "", "APP_TOKEN": ""}
        with mock.patch.dict(os.environ, env):
            self.assertEqual(ss.main_publish(), 0)  # MISSING_TOKEN is reported, not raised
        with mock.patch.dict(os.environ, {**env, "SCAN": ""}):
            self.assertEqual(ss.main_publish(), 0)


class NoEffectOnTheGateTests(unittest.TestCase):
    """The scan is advisory: argus-gate and ci-aggregate cannot depend on it."""

    def test_gate_run_does_not_know_the_scan(self):
        src = open(gate_run.__file__, encoding="utf-8").read()
        self.assertNotIn("sync_scan", src)
        self.assertNotIn("sync-scan", src)

    def test_sync_gate_shape_is_unchanged_by_the_scan_fields(self):
        text = json.dumps({"state": "sync", "head": SHA, "digest": "sha256:" + "a" * 64, "empty": False, "mechanical_ok": True,
                           "findings_total": 9, "scan": "flagged"})
        self.assertEqual(json.loads(sync_gate.parse(text, SHA).to_json()),
                         {"state": "sync", "head": SHA, "digest": "sha256:" + "a" * 64, "empty": False, "mechanical_ok": True})

    def test_check_name_is_not_a_gate_check(self):
        self.assertNotIn(ss.CHECK_SCAN, (gate_lib.CHECK_ARGUS, gate_lib.CHECK_CI))


if __name__ == "__main__":
    unittest.main()
