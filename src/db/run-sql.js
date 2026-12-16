const fs = require("node:fs/promises");
const path = require("node:path");
const { Client } = require("pg");
const dotenv = require("dotenv");

dotenv.config({ path: ".env.local" });
dotenv.config();

async function main() {
  const sqlPath = process.argv[2];
  if (!sqlPath) {
    throw new Error("Provide a SQL file path.");
  }

  const resolvedSqlPath = path.resolve(process.cwd(), sqlPath);
  const sql = await fs.readFile(resolvedSqlPath, "utf8");
  if (!sql.trim()) {
    throw new Error(`SQL file is empty: ${sqlPath}`);
  }

  if (process.argv.includes("--check")) {
    console.log(`SQL file exists and is non-empty: ${sqlPath}`);
    return;
  }

  const connectionString = process.env.POSTGRES_URL || process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("Set POSTGRES_URL or DATABASE_URL before running database scripts.");
  }

  const client = new Client({ connectionString });
  let transactionStarted = false;
  try {
    await client.connect();
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query(sql);
    await client.query("COMMIT");
    transactionStarted = false;
    console.log(`Executed SQL file: ${sqlPath}`);
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error(
          "Failed to roll back database script:",
          rollbackError instanceof Error ? rollbackError.message : rollbackError,
        );
      }
    }
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
