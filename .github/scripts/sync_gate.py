"""The sync-shape verdict that travels from the unprivileged `verify-sync` job to the privileged gate (TECH-9828).

`verify-sync` runs `upstream-sync/cli.mjs gate-verify` over git objects it fetched itself, so its output is derived from
PR-controlled data. Nothing from it is passed on except what `parse` accepts here: a fixed state, a full 40-hex head,
a `sha256:<64 hex>` digest, two booleans (`empty`, `mechanical_ok`) and, when mechanical verification failed, a fixed
upper-case reason code, rebuilt as canonical JSON. Anything else (extra states, odd characters, a
missing field, no output at all) becomes `unavailable`, which the gate treats as "no sync approval is possible".

Entry point (stdlib only, run by the `verify-sync` job): reads the tool's JSON from SYNC_RESULT_FILE (may be absent),
requires its head to equal EXPECTED_HEAD_SHA, and appends `sync=<canonical json>` to $GITHUB_OUTPUT.
"""

from __future__ import annotations

import json
import os
import re
import sys
from dataclasses import dataclass
from typing import Any

import gate_lib

_DIGEST_RE = re.compile(r"sha256:[0-9a-f]{64}")
_REASON_RE = re.compile(r"[A-Z_]{1,40}")
MAX_BYTES = 4096


@dataclass(frozen=True)
class SyncShape:
    state: str  # sync | not-sync | unavailable
    head: str = ""
    digest: str = ""
    empty: bool = False
    reason: str = ""
    # TECH-11383: did every mechanical path (lockfile, migration, journal, snapshot) pass its check? False by default and
    # on any doubt: a sync path (empty or supplied diff) is open only when this is True.
    mechanical_ok: bool = False
    mechanical_reason: str = ""

    @property
    def usable(self) -> bool:
        return self.state in ("sync", "not-sync")

    def to_json(self) -> str:
        doc: dict[str, Any] = {"state": self.state}
        if self.state != "unavailable":
            doc["head"] = self.head
        if self.state == "sync":
            doc["digest"] = self.digest
            doc["empty"] = self.empty
            doc["mechanical_ok"] = self.mechanical_ok
            if not self.mechanical_ok and self.mechanical_reason:
                doc["mechanical_reason"] = self.mechanical_reason
        if self.state == "not-sync" and self.reason:
            doc["reason"] = self.reason
        return json.dumps(doc, separators=(",", ":"), sort_keys=True)


UNAVAILABLE = SyncShape("unavailable")


def parse(text: Any, expected_head: str) -> SyncShape:
    """Strictly parse the tool output (or a job output) bound to `expected_head`; anything doubtful is unavailable."""
    if not isinstance(text, str) or not text.strip() or len(text) > MAX_BYTES or not gate_lib.is_full_sha(expected_head):
        return UNAVAILABLE
    try:
        doc = json.loads(text)
    except ValueError:
        return UNAVAILABLE
    if not isinstance(doc, dict):
        return UNAVAILABLE
    state, head = doc.get("state"), doc.get("head")
    if head != expected_head or state not in ("sync", "not-sync"):
        return UNAVAILABLE
    if state == "not-sync":
        reason = doc.get("reason", "")
        return SyncShape("not-sync", head=head, reason=reason if isinstance(reason, str) and _REASON_RE.fullmatch(reason) else "")
    digest, empty, ok = doc.get("digest"), doc.get("empty"), doc.get("mechanical_ok")
    if not isinstance(digest, str) or not _DIGEST_RE.fullmatch(digest) or not isinstance(empty, bool) or not isinstance(ok, bool):
        return UNAVAILABLE
    why = doc.get("mechanical_reason")
    if ok and why is not None:
        return UNAVAILABLE  # a pass with a failure reason is inconsistent
    if not ok and not (isinstance(why, str) and _REASON_RE.fullmatch(why)):
        return UNAVAILABLE  # a failure must say which fixed reason; never a free-text or missing one
    return SyncShape("sync", head=head, digest=digest, empty=empty, mechanical_ok=ok, mechanical_reason="" if ok else why)


def main() -> int:
    expected = os.environ.get("EXPECTED_HEAD_SHA", "")
    text = None
    path = os.environ.get("SYNC_RESULT_FILE", "")
    if path and os.path.isfile(path):
        try:
            with open(path, "r", encoding="utf-8") as fh:
                text = fh.read(MAX_BYTES + 1)
        except (OSError, UnicodeDecodeError):
            text = None
    shape = parse(text, expected)
    gate_lib.write_output("sync", shape.to_json(), os.environ.get("GITHUB_OUTPUT"))
    print(f"sync shape for {expected[:7]}: {shape.state}{' ' + shape.reason if shape.reason else ''}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
