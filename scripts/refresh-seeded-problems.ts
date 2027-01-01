// Updates the stored copy of specific built-in questions in dz_problems after the built-in file was corrected.
// Only rows still marked source = 'seed' are changed; a question you edited by hand is reported and left alone.
// Usage: npx tsx scripts/refresh-seeded-problems.ts            (shows what would change)
//        npx tsx scripts/refresh-seeded-problems.ts --apply    (writes the change)
import fs from "node:fs";
import path from "node:path";
import { ACCENTURE_ALL_PROBLEMS } from "../src/data/problems/accenture/accentureProblems";
import { GOOGLE_ALL_PROBLEMS } from "../src/data/problems/google/googleProblems";
import { ZOMATO_ALL_PROBLEMS } from "../src/data/problems/zomato/zomatoProblems";
import { problemsPool } from "../src/lib/problemsDb";

const IDS = [
  "zom-sde2-s1-r1-q1", "zom-sde2-s1-r1-q2", "acc-adv-s1-r2-q1",
  "acc-ase-s10-r2-q1", "goog-intern-s4-r1-q2", "zom-sde2-s5-r1-q1",
];
const apply = process.argv.includes("--apply");

if (!process.env.DATABASE_URL) {
  for (const file of [".env.local", ".env"]) {
    try {
      const match = fs.readFileSync(path.join(process.cwd(), file), "utf8").match(/^\s*DATABASE_URL\s*=\s*"?([^"\r\n]+)"?/m);
      if (match) { process.env.DATABASE_URL = match[1].trim(); break; }
    } catch { /* try the next environment file */ }
  }
}

const BUILT_IN: Record<string, unknown> = { ...ACCENTURE_ALL_PROBLEMS, ...GOOGLE_ALL_PROBLEMS, ...ZOMATO_ALL_PROBLEMS };

async function main() {
  if (!process.env.DATABASE_URL) { console.log("DATABASE_URL is not set: nothing is stored in a database, so there is nothing to refresh."); return; }
  const pool = await problemsPool();
  const rows = (await pool.query("SELECT id, source FROM dz_problems WHERE id = ANY($1)", [IDS])).rows as Array<{ id: string; source: string }>;
  const stored = new Map(rows.map((r) => [r.id, r.source]));
  for (const id of IDS) {
    if (!stored.has(id)) { console.log(`${id}: not in the database (the built-in version is used) - nothing to do`); continue; }
    if (stored.get(id) !== "seed") { console.log(`${id}: edited by hand (source=${stored.get(id)}) - left alone, fix it in the question editor`); continue; }
    if (!apply) { console.log(`${id}: would be refreshed`); continue; }
    await pool.query("UPDATE dz_problems SET data = $2::jsonb, updated_at = $3 WHERE id = $1 AND source = 'seed'", [id, JSON.stringify(BUILT_IN[id]), new Date().toISOString()]);
    console.log(`${id}: refreshed`);
  }
  await pool.end?.();
}
main().catch((e) => { console.error("Failed:", e instanceof Error ? e.message : e); process.exit(1); });
