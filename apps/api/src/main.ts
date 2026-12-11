// Starts the TForge API. Set DATABASE_URL and PORT (default 3000).
import pg from "pg";
import { createApp } from "./app.ts";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const db = new pg.Pool({ connectionString: url });
const port = Number(process.env.PORT ?? 3000);
createApp(db).listen(port, () => console.log(`TForge API listening on port ${port}`));
