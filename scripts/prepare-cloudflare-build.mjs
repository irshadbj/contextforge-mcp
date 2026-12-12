import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const configPath = fileURLToPath(new URL("../apps/worker/wrangler.toml", import.meta.url));
const config = await readFile(configPath, "utf8");
const databaseId = process.env.D1_DATABASE_ID?.trim();

if (!databaseId) {
  if (config.includes('database_id = "REPLACE_WITH_D1_DATABASE_ID"')) {
    throw new Error(
      "D1_DATABASE_ID is missing. Add it as a Workers Builds build variable, or configure the database_id in your private local wrangler.toml."
    );
  }
  console.log("Using the D1 database ID already configured in wrangler.toml.");
} else {
  if (!/^[a-f0-9-]{36}$/i.test(databaseId)) {
    throw new Error("D1_DATABASE_ID must be a valid Cloudflare D1 database UUID.");
  }

  const updated = config.replace(
    /^database_id\s*=\s*"[^"]*"/m,
    `database_id = "${databaseId}"`
  );

  if (updated === config && !/^database_id\s*=\s*"[^"]*"/m.test(config)) {
    throw new Error("Could not find the D1 database_id setting in apps/worker/wrangler.toml.");
  }

  await writeFile(configPath, updated, "utf8");
  console.log("Configured the D1 binding for this build.");
}
