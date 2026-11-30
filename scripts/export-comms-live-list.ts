import { writeFileSync } from "node:fs";
import { createDb } from "../packages/db/src/index.js";
import { loadConfig } from "../server/src/config.js";
import { exportCommsLiveList } from "../server/src/services/comms-live-list.js";

// Usage: pnpm comms:live-list --out live-paperclip.json
// --out writes the file directly, so pnpm banners and large pipes cannot corrupt the JSON.
// Without --out the JSON goes to stdout. A purged (deleted) agent is absent from the list, not "terminated".
async function main() {
  const outIndex = process.argv.indexOf("--out");
  const outPath = outIndex === -1 ? null : process.argv[outIndex + 1];
  if (outIndex !== -1 && !outPath) throw new Error("--out needs a file path");
  const config = loadConfig();
  const dbUrl =
    process.env.DATABASE_URL?.trim()
    || config.databaseUrl
    || `postgres://paperclip:paperclip@127.0.0.1:${config.embeddedPostgresPort}/paperclip`;
  const json = JSON.stringify(await exportCommsLiveList(createDb(dbUrl)));
  if (outPath) return writeFileSync(outPath, json);
  // Exit only after stdout has flushed: process.exit() right after a large piped write truncates it.
  await new Promise<void>((resolve) => process.stdout.write(`${json}\n`, () => resolve()));
}

main().then(() => process.exit(0), (error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
