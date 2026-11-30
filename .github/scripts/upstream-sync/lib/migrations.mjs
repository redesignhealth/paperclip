// Migration numbers are settled by script (condition 1 of the sync go decision). An upstream migration whose number
// is not above the fork's highest is renumbered to follow it; the journal gets matching entries and upstream's
// newest snapshot moves to the new number. The fork's own migrations never move: deployed databases already ran them.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, gitOut } from "./git.mjs";
import { MIGRATION_JOURNAL, MIGRATION_SNAPSHOT_RE } from "./mechanical.mjs";

export const MIGRATIONS_DIR = "packages/db/src/migrations";
const META = `${MIGRATIONS_DIR}/meta`;
const KEEP_SNAPSHOTS = 5; // matches the db package's `prune:snapshots`
const pad = (n) => String(n).padStart(4, "0");
const numberOf = (name) => Number(name.slice(0, 4));

export const MIGRATION_NAME_RE = /^\d{4}_.+\.sql$/;

export function listMigrationNames(cwd, rev) {
  return gitOut(cwd, ["ls-tree", "--name-only", `${rev}:${MIGRATIONS_DIR}`], { allowFail: true })
    .split("\n")
    .filter((f) => MIGRATION_NAME_RE.test(f));
}

/** Full paths of the numbered snapshots under meta/ at `rev`. */
export function listSnapshotPaths(cwd, rev) {
  return gitOut(cwd, ["ls-tree", "-r", "--name-only", rev, "--", META], { allowFail: true })
    .split("\n")
    .filter((p) => MIGRATION_SNAPSHOT_RE.test(p));
}

/**
 * Plan the renumbering. `masterNames` are the fork's migration files, `added` the upstream step's new ones (file
 * names, no directory). Returns [{ from, to }] for every added file, in order. `to === from` when no change is needed.
 */
export function planRenumber(masterNames, added) {
  const used = new Set(masterNames.map(numberOf));
  let next = Math.max(-1, ...used) + 1;
  const plan = [];
  for (const from of [...added].sort()) {
    const n = numberOf(from);
    if (n >= next && !used.has(n)) {
      plan.push({ from, to: from });
      used.add(n);
      next = n + 1;
    } else {
      plan.push({ from, to: `${pad(next)}_${from.slice(5)}` });
      used.add(next);
      next += 1;
    }
  }
  return plan;
}

/** Append upstream's journal entries for the planned files to the fork's journal, with fresh idx and rising `when`. */
export function mergeJournal(masterJournalText, theirsJournalText, plan) {
  const ours = JSON.parse(masterJournalText);
  const theirs = JSON.parse(theirsJournalText);
  const tagMap = new Map(plan.map((p) => [p.from.replace(/\.sql$/, ""), p.to.replace(/\.sql$/, "")]));
  const entries = [...ours.entries];
  // idx is not the array position: the real journal has gaps (and one repeated idx), so continue from the highest.
  let idx = Math.max(-1, ...entries.map((e) => e.idx ?? -1));
  let when = Math.max(0, ...entries.map((e) => e.when ?? 0));
  for (const entry of theirs.entries) {
    if (!tagMap.has(entry.tag)) continue;
    when = Math.max(when + 1, entry.when ?? 0);
    idx += 1;
    entries.push({ ...entry, idx, tag: tagMap.get(entry.tag), when });
  }
  return `${JSON.stringify({ ...ours, entries }, null, 2)}\n`;
}

/**
 * What settling a merge leaves, as a pure function of the two sides (no git, no files). `settleMigrations` (the
 * builder) applies exactly this, and the merge gate recomputes it from git objects and compares (TECH-11383), so the
 * two cannot drift apart. Inputs: the migration file names at the merge base, the fork side (`master`) and upstream's
 * side (`theirs`); the numbered snapshot paths of the fork side; the set of snapshot paths upstream has.
 * Returns { plan, snapshots: [{ path, from: "fork" | "upstream", source }] } with `snapshots` the final, pruned set
 * in order: `from: "fork"` entries are the fork's own file at `path`, an `upstream` entry is upstream's file at `source`.
 */
export function deriveSettlement({ baseNames, masterNames, theirsNames, masterSnapshots, theirsSnapshots }) {
  const known = new Set([...baseNames, ...masterNames]);
  const plan = planRenumber(masterNames, theirsNames.filter((n) => !known.has(n)));
  const entries = new Map(masterSnapshots.map((path) => [path, { path, from: "fork", source: path }]));
  if (plan.length > 0) {
    const last = plan[plan.length - 1];
    const source = `${META}/${last.from.slice(0, 4)}_snapshot.json`;
    if (theirsSnapshots.has(source)) {
      const path = `${META}/${last.to.slice(0, 4)}_snapshot.json`;
      entries.set(path, { path, from: "upstream", source });
    }
  }
  const sorted = [...entries.keys()].sort();
  return { plan, snapshots: sorted.slice(Math.max(0, sorted.length - KEEP_SNAPSHOTS)).map((path) => entries.get(path)) };
}

const show = (cwd, rev, path) => git(cwd, ["show", `${rev}:${path}`], { allowFail: true });

/**
 * Settle migrations inside a merge in progress (`git merge --no-commit`). Returns { plan, actions }.
 *  - upstream's added migration files are renamed to follow the fork's highest number
 *  - _journal.json = the fork's journal plus upstream's entries for those files
 *  - snapshots = the fork's snapshots plus upstream's newest added snapshot at its new number, pruned to the latest 5
 */
export function settleMigrations(cwd, { master, base, theirs }) {
  const actions = [];
  const { plan, snapshots } = deriveSettlement({
    baseNames: listMigrationNames(cwd, base),
    masterNames: listMigrationNames(cwd, master),
    theirsNames: listMigrationNames(cwd, theirs),
    masterSnapshots: listSnapshotPaths(cwd, master),
    theirsSnapshots: new Set(listSnapshotPaths(cwd, theirs)),
  });

  for (const { from, to } of plan) {
    if (from === to) continue;
    git(cwd, ["mv", "-f", `${MIGRATIONS_DIR}/${from}`, `${MIGRATIONS_DIR}/${to}`]);
    actions.push(`renumbered ${from} -> ${to}`);
  }

  if (plan.length > 0) {
    const merged = mergeJournal(show(cwd, master, MIGRATION_JOURNAL).stdout, show(cwd, theirs, MIGRATION_JOURNAL).stdout, plan);
    writeFileSync(join(cwd, MIGRATION_JOURNAL), merged);
    git(cwd, ["add", "--", MIGRATION_JOURNAL]);
    actions.push(`journal: fork entries plus ${plan.length} upstream entr${plan.length === 1 ? "y" : "ies"}`);
  } else {
    git(cwd, ["checkout", master, "--", MIGRATION_JOURNAL], { allowFail: true });
    actions.push("journal: fork copy (upstream added no migration)");
  }

  // Snapshots: exactly the set `deriveSettlement` names. The fork's files come back from the fork, upstream's newest
  // added snapshot comes in under its new number, and every other numbered snapshot is dropped.
  const wanted = new Set(snapshots.map((s) => s.path));
  const inIndex = gitOut(cwd, ["ls-files", "--", META]).split("\n").filter((p) => MIGRATION_SNAPSHOT_RE.test(p));
  for (const p of inIndex) if (!wanted.has(p)) git(cwd, ["rm", "-f", "-q", "--", p]);
  for (const s of snapshots) {
    if (s.from === "fork") {
      git(cwd, ["checkout", master, "--", s.path]);
      continue;
    }
    const snap = show(cwd, theirs, s.source);
    if (snap.status !== 0) throw new Error(`cannot read upstream's ${s.source}`);
    writeFileSync(join(cwd, s.path), snap.stdout);
    git(cwd, ["add", "--", s.path]);
    actions.push(`snapshot: upstream's ${s.source.split("/").pop()} carried as ${s.path.split("/").pop()} (upstream's schema only: confirm with the db generator)`);
  }
  return { plan, actions };
}
