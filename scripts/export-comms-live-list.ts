import { createDb } from "../packages/db/src/index.js";
import { loadConfig } from "../server/src/config.js";
import { exportCommsLiveList } from "../server/src/services/comms-live-list.js";

async function main() {
  const config = loadConfig();
  const dbUrl =
    process.env.DATABASE_URL?.trim()
    || config.databaseUrl
    || `postgres://paperclip:paperclip@127.0.0.1:${config.embeddedPostgresPort}/paperclip`;
  console.log(JSON.stringify(await exportCommsLiveList(createDb(dbUrl))));
}

void main().then(() => process.exit(0), (error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
