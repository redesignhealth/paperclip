// The merge gate's check of mechanical paths (TECH-11383).
//
// In the resolution diff a mechanical path (lib/mechanical.mjs) is one `mechanical <rule> <path> <blob>` line, so Argus
// never sees its content. This module is what makes that safe: every mechanical path must be PROVEN to come unchanged
// from a trusted parent, or RE-DERIVED here from git objects and compared byte for byte. A path that fails makes the
// head not approvable by the sync paths (fail closed). It does not fall back to review.
//
// Everything is decided from git objects of the scratch repository: nothing is checked out, no PR code runs. The
// rules (which paths are mechanical, the renumbering, the journal merge, the snapshot pruning) come from this
// directory of the TRUSTED master checkout, never from the PR's copy. The builder and the gate share one pure
// derivation (`deriveSettlement`, `mergeJournal` in migrations.mjs), so they agree by construction.
//
// What is checked, for every merge commit M of the first-parent chain (P1 = fork side, P2 = upstream):
//   lockfile     No lockfile path differs between P1 and M. The tool restores the fork's copy at every merge (and the
//                fork's copy is P1's), so a lockfile never changes in a sync PR. This covers all lockfile paths of the
//                merge, not only those with a mechanical line.
//   migration    The migration .sql files of M are exactly P1's files (the fork's own, never moved or edited) plus
//                upstream's new files (those in P2 but not in the merge base or P1) under the names `planRenumber`
//                gives them, with upstream's bytes. Anything else, including one of ours changed or gone, fails.
//   journal      When M's journal differs from the automatic merge of P1 and P2 (a mechanical line), it must equal
//                `mergeJournal(P1 journal, P2 journal, plan)`, or P1's journal when upstream added no migration.
//   snapshot     Every snapshot with a mechanical line must be in the set `deriveSettlement` leaves, with the bytes it
//                names, and upstream's carried snapshot must be present.
//   generated    A line for a generator output is NOT accepted here. The generators are repo code, which this trusted
//                process must not run, and the CI job that re-runs them (`verify-generated`) is not yet bound to the
//                gate. The head therefore needs a person (or an ordinary full-diff Argus approval).
// For every other commit F (a fix commit): F must not touch a lockfile, migration, journal or snapshot. A fix commit is
// shown to Argus in full, but those files have one right answer and a fix has no business changing them.
// A mechanical rule this module does not know fails: a new rule must be taught here before the gate will pass it.
//
// Content that is exactly git's own automatic merge of P1 and P2 (no mechanical line) is clean upstream code, the
// accepted risk of the sync flow, and is not re-derived: the real journal's bytes differ from `mergeJournal`'s output
// (no trailing newline), so re-deriving it for a clean merge would reject normal sync PRs.
import { git, gitOut } from "./git.mjs";
import { classifyFile, MIGRATION_JOURNAL, MIGRATION_SNAPSHOT_RE } from "./mechanical.mjs";
import { MIGRATIONS_DIR, MIGRATION_NAME_RE, deriveSettlement, mergeJournal } from "./migrations.mjs";

const META = `${MIGRATIONS_DIR}/meta`;
const BLOB_MODE = "100644";

/** A check that found the head wrong (as opposed to a git failure, which throws and is never a pass). */
class Refused extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}
const refuse = (reason) => {
  throw new Refused(reason);
};

/** `ls-tree` entries under `dir` at `rev`: Map of full path -> { mode, type, sha }. An absent directory is empty. */
function entries(cwd, rev, dir, { recursive }) {
  const raw = git(cwd, ["ls-tree", "-z", ...(recursive ? ["-r"] : []), rev, "--", `${dir}/`]).stdout;
  const out = new Map();
  for (const rec of raw.split("\0")) {
    if (!rec) continue;
    const tab = rec.indexOf("\t");
    const [mode, type, sha] = rec.slice(0, tab).split(" ");
    if (tab < 0 || !sha) throw new Error(`unexpected ls-tree record: ${JSON.stringify(rec)}`);
    out.set(rec.slice(tab + 1), { mode, type, sha });
  }
  return out;
}

const sig = (e) => (e ? `${e.mode} ${e.sha}` : null);

/** Migration files (direct children of the migrations directory) at `rev`: Map of name -> entry. */
function migrationFiles(cwd, rev) {
  const out = new Map();
  for (const [path, e] of entries(cwd, rev, MIGRATIONS_DIR, { recursive: false })) {
    const name = path.slice(MIGRATIONS_DIR.length + 1);
    if (!MIGRATION_NAME_RE.test(name)) continue;
    if (e.type !== "blob") refuse("MIGRATION_MISMATCH");
    out.set(name, e);
  }
  return out;
}

/** Numbered snapshots under meta/ at `rev`: Map of full path -> entry. */
function snapshotFiles(cwd, rev) {
  const out = new Map();
  for (const [path, e] of entries(cwd, rev, META, { recursive: true })) if (MIGRATION_SNAPSHOT_RE.test(path)) out.set(path, e);
  return out;
}

function changedPaths(cwd, from, to) {
  return git(cwd, ["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, to]).stdout.split("\0").filter(Boolean);
}

function blobText(cwd, rev, path) {
  const r = git(cwd, ["cat-file", "blob", `${rev}:${path}`], { allowFail: true });
  if (r.status !== 0) refuse("JOURNAL_NOT_DERIVABLE");
  return r.stdout;
}

/** The blob sha git would give `text` (hash only, no filters, nothing written). */
const blobShaOf = (cwd, text) => gitOut(cwd, ["hash-object", "--stdin", "--no-filters", "-t", "blob"], { input: text });

function verifyMerge(cwd, c) {
  const [p1, p2] = c.parents;
  const known = (rule) => rule === "lockfile" || rule === "migration-sql" || rule === "migration-journal" || rule === "migration-snapshot" || rule.startsWith("generated:");

  for (const m of c.mechanical) if (!known(m.rule)) refuse("UNKNOWN_RULE");
  if (c.mechanical.some((m) => m.rule.startsWith("generated:"))) refuse("GENERATED_NOT_VERIFIED");

  if (changedPaths(cwd, p1, c.sha).some((p) => classifyFile(p).rule === "lockfile")) refuse("LOCKFILE_CHANGED");

  // Migrations: derive what the tool leaves from the two sides, then require M to be exactly that.
  const base = gitOut(cwd, ["merge-base", p1, p2]);
  const files1 = migrationFiles(cwd, p1);
  const files2 = migrationFiles(cwd, p2);
  const snaps1 = snapshotFiles(cwd, p1);
  const snaps2 = snapshotFiles(cwd, p2);
  const { plan, snapshots } = deriveSettlement({
    baseNames: [...migrationFiles(cwd, base).keys()],
    masterNames: [...files1.keys()],
    theirsNames: [...files2.keys()],
    masterSnapshots: [...snaps1.keys()],
    theirsSnapshots: new Set(snaps2.keys()),
  });

  const expectedSql = new Map(files1);
  for (const { from, to } of plan) expectedSql.set(to, files2.get(from));
  const actualSql = migrationFiles(cwd, c.sha);
  if (actualSql.size !== expectedSql.size) refuse("MIGRATION_MISMATCH");
  for (const [name, e] of expectedSql) if (sig(actualSql.get(name)) !== sig(e)) refuse("MIGRATION_MISMATCH");

  const line = (path) => c.mechanical.find((m) => m.path === path);
  const matches = (m, expected) => (m.status === "D" ? expected === null : `${m.mode} ${m.blob}` === expected);

  const journalLine = line(MIGRATION_JOURNAL);
  if (journalLine) {
    let expected;
    if (plan.length > 0) {
      let text;
      try {
        text = mergeJournal(blobText(cwd, p1, MIGRATION_JOURNAL), blobText(cwd, p2, MIGRATION_JOURNAL), plan);
      } catch (error) {
        if (error instanceof Refused) throw error;
        refuse("JOURNAL_NOT_DERIVABLE"); // a journal that does not parse as JSON
      }
      expected = `${BLOB_MODE} ${blobShaOf(cwd, text)}`;
    } else {
      expected = sig(entries(cwd, p1, MIGRATIONS_DIR, { recursive: true }).get(MIGRATION_JOURNAL));
    }
    if (!matches(journalLine, expected)) refuse("JOURNAL_MISMATCH");
  }

  const expectedSnaps = new Map(snapshots.map((s) => [s.path, s.from === "fork" ? snaps1.get(s.path) : snaps2.get(s.source)]));
  for (const m of c.mechanical.filter((x) => x.rule === "migration-snapshot")) {
    if (!matches(m, sig(expectedSnaps.get(m.path)))) refuse("SNAPSHOT_MISMATCH");
  }
  const actualSnaps = snapshotFiles(cwd, c.sha);
  for (const s of snapshots) {
    if (s.from === "upstream" && sig(actualSnaps.get(s.path)) !== sig(expectedSnaps.get(s.path))) refuse("SNAPSHOT_MISMATCH");
  }
}

function verifyFix(cwd, c) {
  for (const p of changedPaths(cwd, c.parents[0], c.sha)) {
    const rule = classifyFile(p).rule;
    if (rule === "lockfile" || rule?.startsWith("migration-")) refuse("FIX_TOUCHES_MECHANICAL");
  }
}

/**
 * Verify every mechanical path of a sync-shaped chain. `chain` is the `collect` array of buildResolutionDiff (oldest
 * first). Returns { ok: true } or { ok: false, reason } with `reason` a fixed upper-case code. A git failure throws:
 * the caller reports it as "unavailable", never as a pass.
 */
export function verifyMechanical(cwd, chain) {
  try {
    for (const c of chain) {
      if (c.parents.length === 2) verifyMerge(cwd, c);
      else if (c.parents.length === 1) verifyFix(cwd, c);
      else refuse("OCTOPUS_OR_ROOT");
    }
  } catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason };
    throw error;
  }
  return { ok: true };
}
