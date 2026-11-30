"""The sync-scan result that travels from the unprivileged `verify-sync` job to a `sync-scan` check (TECH-9829).

`upstream-sync/cli.mjs gate-scan` scans every file a sync PR brings in. Its output is derived from PR-controlled data (file
names above all), so nothing is passed on except what `parse` accepts here: a fixed state, a full 40-hex head, bounded
integers, rule ids matching a slug pattern, line numbers, and paths that are either plain (`SAFE_PATH`) or already masked,
rebuilt as canonical JSON. A path that is neither is masked again, never forwarded. Anything else (extra states, odd
characters, a missing field, no output at all) becomes `unavailable`.

States: `clean`, `flagged`, `not-sync` (nothing is published), `unavailable` (the scan could not run or its output could
not be trusted: published as unfinished, never as success).

Two entry points, both stdlib only:
- `validate` (run by `verify-sync`): reads SYNC_RESULT_FILE (the shape verdict; unless it says `sync` nothing is scanned or
  published) and SCAN_RESULT_FILE (may be absent), binds them to EXPECTED_HEAD_SHA, appends `scan=<canonical json>` to
  $GITHUB_OUTPUT.
- `publish` (run by the `gate` job, after the argus-gate / ci-aggregate step, with the App token): re-validates SCAN (the
  job output) and publishes the `sync-scan` check at the head. Separate from gate_run.py on purpose: it cannot change what
  `argus-gate` or `ci-aggregate` conclude, and `sync-scan` is not a required check (docs/merge-policy.md says what a
  later change must do to make it one).
"""

from __future__ import annotations

import json
import os
import re
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

import gate_lib
import sync_gate
from gate_lib import GateError

CHECK_SCAN = "sync-scan"
MAX_BYTES = 40_000
MAX_FINDINGS = 60
MAX_SENSITIVE = 100
_RULE_RE = re.compile(r"[a-z0-9-]{1,48}")
_KIND_RE = re.compile(r"[a-z]{1,16}")
# Same characters as SAFE_PATH in lib/syncscan.mjs: nothing that can end a code span, start HTML or a link, or break a line.
_PATH_RE = re.compile(r"[A-Za-z0-9._/@+=,~\[\]() -]{1,160}")
_MASKED_RE = re.compile(r"\(unsafe-path:[0-9a-f]{12}\)")
_INT_MAX = 10_000_000


@dataclass(frozen=True)
class ScanResult:
    state: str  # clean | flagged | not-sync | unavailable
    head: str = ""
    files: int = 0
    added_lines: int = 0
    findings_total: int = 0
    findings: tuple[tuple[str, str, int, int], ...] = ()  # (path, rule, first line, count)
    sensitive_total: int = 0
    sensitive: tuple[tuple[str, str], ...] = ()  # (path, kind)

    @property
    def publishable(self) -> bool:
        return self.state in ("clean", "flagged", "unavailable")

    def to_json(self) -> str:
        doc: dict[str, Any] = {"state": self.state}
        if self.state != "unavailable":
            doc["head"] = self.head
        if self.state in ("clean", "flagged"):
            doc.update(
                files=self.files,
                added_lines=self.added_lines,
                findings_total=self.findings_total,
                findings=[{"path": p, "rule": r, "line": ln, "count": c} for p, r, ln, c in self.findings],
                sensitive_total=self.sensitive_total,
                sensitive=[{"path": p, "kind": k} for p, k in self.sensitive],
            )
        return json.dumps(doc, separators=(",", ":"), sort_keys=True)


UNAVAILABLE = ScanResult("unavailable")


def safe_path(value: Any) -> str:
    if isinstance(value, str) and (_PATH_RE.fullmatch(value) or _MASKED_RE.fullmatch(value)):
        return value
    return "(unsafe-path:invalid)"


def _count(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= _INT_MAX:
        return None
    return value


def parse(text: Any, expected_head: str) -> ScanResult:
    """Strictly parse the tool output (or a job output) bound to `expected_head`; anything doubtful is unavailable."""
    if not isinstance(text, str) or not text.strip() or len(text) > MAX_BYTES or not gate_lib.is_full_sha(expected_head):
        return UNAVAILABLE
    try:
        doc = json.loads(text)
    except ValueError:
        return UNAVAILABLE
    if not isinstance(doc, dict) or doc.get("head") != expected_head:
        return UNAVAILABLE
    state = doc.get("state")
    if state == "not-sync":
        return ScanResult("not-sync", head=expected_head)
    if state not in ("scan", "clean", "flagged"):  # the tool says `scan`; a validated output says clean or flagged
        return UNAVAILABLE
    files, added = _count(doc.get("files")), _count(doc.get("added_lines"))
    ftotal, stotal = _count(doc.get("findings_total")), _count(doc.get("sensitive_total"))
    findings_raw, sensitive_raw = doc.get("findings"), doc.get("sensitive")
    if None in (files, added, ftotal, stotal) or not isinstance(findings_raw, list) or not isinstance(sensitive_raw, list):
        return UNAVAILABLE
    if len(findings_raw) > MAX_FINDINGS or len(sensitive_raw) > MAX_SENSITIVE:
        return UNAVAILABLE
    if len(findings_raw) > ftotal or len(sensitive_raw) > stotal or (ftotal > 0 and not findings_raw):
        return UNAVAILABLE
    findings = []
    for f in findings_raw:
        if not isinstance(f, dict):
            return UNAVAILABLE
        rule, line, count = f.get("rule"), _count(f.get("line")), _count(f.get("count"))
        if not isinstance(rule, str) or not _RULE_RE.fullmatch(rule) or line is None or count is None:
            return UNAVAILABLE
        findings.append((safe_path(f.get("path")), rule, line, count))
    sensitive = []
    for s in sensitive_raw:
        if not isinstance(s, dict):
            return UNAVAILABLE
        kind = s.get("kind")
        if not isinstance(kind, str) or not _KIND_RE.fullmatch(kind):
            return UNAVAILABLE
        sensitive.append((safe_path(s.get("path")), kind))
    verdict = "flagged" if ftotal > 0 else "clean"
    if state in ("clean", "flagged") and state != verdict:
        return UNAVAILABLE  # a validated output whose verdict contradicts its own counts
    return ScanResult(verdict, head=expected_head, files=files, added_lines=added, findings_total=ftotal,
                      findings=tuple(findings), sensitive_total=stotal, sensitive=tuple(sensitive))


def render(result: ScanResult) -> tuple[str, str]:
    """(title, summary) for the check run. Every PR-derived string here passed `parse`; paths sit in code spans."""
    if result.state == "unavailable":
        return ("Scan unavailable", "The scan of the upstream content could not complete or its result could not be trusted. "
                "This is not a pass; the next trigger re-runs it.")
    lines = [
        f"Scanned {result.files} changed files and {result.added_lines} added lines between fork master and the head, "
        "with no model. It looks for a few known-bad patterns (committed secrets, risky GitHub Actions changes, pipe-to-shell, "
        "install-time scripts). It does **not** catch a deliberate backdoor, obfuscated code or a vulnerable dependency; "
        "a clean result does not mean the upstream code is safe.",
        "",
    ]
    if result.findings_total:
        title = f"{result.findings_total} flagged"
        lines.append(f"### Flagged ({result.findings_total}); each needs Argus or a person")
        lines.append("")
        for path, rule, line, count in result.findings:
            more = f" ({count} lines)" if count > 1 else ""
            lines.append(f"- `{path}` line {line}: rule `{rule}`{more}")
        if result.findings_total > len(result.findings):
            lines.append(f"- ... and {result.findings_total - len(result.findings)} more not shown")
    else:
        title = "Clean"
        lines.append("### Flagged\n\nNothing flagged.")
    lines.append("")
    lines.append(f"### Sensitive paths changed ({result.sensitive_total})")
    lines.append("")
    if not result.sensitive:
        lines.append("None.")
    for path, kind in result.sensitive:
        lines.append(f"- `{path}` ({kind})")
    if result.sensitive_total > len(result.sensitive):
        lines.append(f"- ... and {result.sensitive_total - len(result.sensitive)} more not shown")
    return title, "\n".join(lines)


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def publish(read: Any, app: Any, pr_number: int, sha: str, result: ScanResult) -> str:
    """Publish the `sync-scan` check at `sha`. Returns a fixed status; raises GateError on an API failure.

    clean -> success, flagged -> failure, unavailable -> left in progress with a note (never success). A result that is not
    publishable (not-sync) publishes nothing. The head must still be the live head, or nothing is published.
    """
    if not result.publishable:
        return "SKIPPED_NOT_SYNC"
    live = read.get(f"/repos/{gate_lib.REPO}/pulls/{pr_number}")
    if gate_lib.pr_ineligibility(live, expected_head=sha) is not None:
        return "SKIPPED_HEAD_CHANGED"
    title, summary = render(result)
    out = {"title": title, "summary": summary}
    body: dict[str, Any] = {"name": CHECK_SCAN, "head_sha": sha, "output": out}
    if result.state == "unavailable":
        body["status"] = "in_progress"
    else:
        body.update(status="completed", conclusion="success" if result.state == "clean" else "failure", completed_at=_now())
    created = app.post(f"/repos/{gate_lib.REPO}/check-runs", body)
    if not isinstance(created, dict) or created.get("head_sha") != sha or (created.get("app") or {}).get("id") != gate_lib.APP_ID:
        raise GateError("CHECK_CREATE_MISMATCH")
    return result.state.upper()


def _read_limited(path: str) -> str | None:
    if not path or not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return fh.read(MAX_BYTES + 1)
    except (OSError, UnicodeDecodeError):
        return None


def main_validate() -> int:
    expected = os.environ.get("EXPECTED_HEAD_SHA", "")
    # Only a head the shape judge called a sync PR is scanned. Anything else (not sync, or the judge itself failed) is
    # `not-sync` here: nothing is published, so an ordinary PR never gets a sync-scan check.
    shape = sync_gate.parse(_read_limited(os.environ.get("SYNC_RESULT_FILE", "")), expected)
    if shape.state != "sync":
        result = ScanResult("not-sync", head=expected) if gate_lib.is_full_sha(expected) else UNAVAILABLE
    else:
        result = parse(_read_limited(os.environ.get("SCAN_RESULT_FILE", "")), expected)
    gate_lib.write_output("scan", result.to_json(), os.environ.get("GITHUB_OUTPUT"))
    print(f"sync scan for {expected[:7]}: {result.state}")
    return 0


def main_publish() -> int:
    try:
        pr_number = gate_lib.parse_pr_number(os.environ.get("PR_NUMBER", ""))
        expected = gate_lib.require_full_sha(os.environ.get("EXPECTED_HEAD_SHA", ""))
        raw = os.environ.get("SCAN", "")
        if not raw:
            print("::notice::no sync-scan result; nothing to publish")
            return 0
        result = parse(raw, expected)
        status = publish(gate_lib.GitHub(os.environ.get("GITHUB_TOKEN", "")), gate_lib.GitHub(os.environ.get("APP_TOKEN", "")),
                         pr_number, expected, result)
        print(f"sync-scan for {expected[:7]}: {status}")
        return 0
    except GateError as exc:
        # Never fails the gate: the scan is advisory until it is made required.
        print(f"::warning::sync-scan not published: {exc.code}")
        return 0


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    if mode == "validate":
        sys.exit(main_validate())
    if mode == "publish":
        sys.exit(main_publish())
    print("usage: sync_scan.py validate|publish", file=sys.stderr)
    sys.exit(2)
