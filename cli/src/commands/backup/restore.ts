// `cms restore <dir>`: run a backup into an empty database, then read every table
// back and compare it with the manifest. The local database by default; the live one
// only with --remote, and the database name typed out. A database that already has a
// table is always refused: nothing is ever overwritten.

import path from "node:path";
import type { Ctx, Outcome, PlanItem } from "../../frame/context.js";
import { CliError, isCliError } from "../../frame/errors.js";
import { readSite } from "../../site/site.js";
import { againCommand } from "../connect.js";
import { confirmPlan, withFlag } from "../confirm.js";
import { plural } from "../format.js";
import { wranglerSignedIn } from "../deploy/project.js";
import { openDatabase, SECRETS_NOTE } from "./backup.js";
import type { SiteDatabase } from "./database.js";
import { readBackup, SQL_FILE, type Manifest } from "./files.js";
import { readRows, rowCounts, RowDigest } from "./rows.js";
import { existingObjects, readSchema } from "./schema.js";

function notEmpty(db: SiteDatabase, found: string[]): CliError {
  return new CliError({
    code: "DATABASE_NOT_EMPTY",
    message: `The ${db.where} database ${db.name} already has ${plural(found.length, "table")} (${found.slice(0, 5).join(", ")}${found.length > 5 ? ", …" : ""}). Nothing was changed.`,
    hint:
      db.where === "live"
        ? "A backup is only restored into an empty database. Create one (wrangler d1 create <name>), put its name and id in wrangler.jsonc for the DB binding, then run this again before cms deploy."
        : "A backup is only restored into an empty database. Stop the dev server and move .wrangler/state/v3/d1 away, then run this again.",
    data: { tables: found },
  });
}

async function confirmLive(ctx: Ctx, database: string): Promise<void> {
  const given = typeof ctx.values.confirm === "string" ? ctx.values.confirm : undefined;
  if (given !== undefined && given !== database) {
    throw new CliError({ code: "BAD_VALUE", message: `--confirm ${given} does not match the database name ${database}; nothing was changed.` });
  }
  if (given === database && ctx.values.yes === true) return;
  if (!ctx.interactive) {
    throw new CliError({
      code: "CONFIRMATION_REQUIRED",
      message: "Restoring into the live database needs --yes and --confirm <database-name> together.",
      next: [withFlag(againCommand(ctx), "--dry-run")],
    });
  }
  const typed = (await ctx.prompt.text(`Type the database name (${database}) to restore into it`)).trim();
  if (typed !== database) throw new CliError({ code: "CANCELLED", message: "Nothing was changed.", hint: `The name typed was not ${database}.` });
}

/** Tables whose rows are not what the manifest says. */
async function differences(db: SiteDatabase, manifest: Manifest): Promise<string[]> {
  const { tables } = await readSchema(db);
  const counts = await rowCounts(db, tables);
  const wrong: string[] = [];
  for (const expected of manifest.tables) {
    const table = tables.find((t) => t.name === expected.name);
    if (!table) {
      wrong.push(expected.name);
      continue;
    }
    const digest = new RowDigest(table);
    for await (const row of readRows(db, table, counts.get(table.name)!)) digest.add(row);
    if (digest.rows !== expected.rows || digest.hex() !== expected.sha256) wrong.push(expected.name);
  }
  return wrong;
}

async function restore(ctx: Ctx, db: SiteDatabase, dir: string, manifest: Manifest): Promise<void> {
  try {
    await ctx.progress(`Restoring into ${db.name}`, () => db.runFile(path.join(dir, SQL_FILE)));
  } catch (e) {
    if (!isCliError(e) || e.code !== "WRANGLER_FAILED") throw e;
    throw new CliError({ code: "RESTORE_FAILED", message: `The backup was not restored: ${e.message}`, hint: "wrangler runs the file as one unit, so the database should still be empty. Running this again checks that first.", next: [againCommand(ctx)] });
  }
  const wrong = await ctx.progress("Comparing with the backup", () => differences(db, manifest));
  const orphans = await db.query("PRAGMA foreign_key_check");
  if (wrong.length === 0 && orphans.length === 0) return;
  throw new CliError({
    code: "RESTORE_MISMATCH",
    message: wrong.length > 0 ? `Restored, but these tables do not match the backup: ${wrong.join(", ")}.` : `Restored, but ${plural(orphans.length, "row")} refer to a row that does not exist.`,
    hint: "Do not use this database: start again with an empty one, or take a new backup.",
    data: { tables: wrong, orphans: orphans.length },
  });
}

export async function runRestore(ctx: Ctx): Promise<Outcome> {
  const site = await readSite(ctx.cwd, String(ctx.values.config));
  const live = ctx.values.remote === true;
  const dir = path.resolve(ctx.cwd, ctx.positionals[0]);
  const manifest = await readBackup(dir);
  const db = await openDatabase(ctx, site, live);
  if (live && !(await wranglerSignedIn(ctx.exec, ctx.cwd))) {
    throw new CliError({ code: "AUTH_REQUIRED", message: "wrangler is not signed in to Cloudflare; it imports the SQL file.", hint: "Run `pnpm exec wrangler login`, or set CLOUDFLARE_API_TOKEN (both cf and wrangler use it).", next: ["pnpm exec wrangler login", againCommand(ctx)] });
  }
  const found = await ctx.progress(`Reading ${db.name}`, () => existingObjects(db));
  if (found.length > 0) throw notEmpty(db, found);
  if (manifest.core !== null && site.coreVersion !== null && manifest.core !== site.coreVersion) {
    ctx.warn("CORE_DIFFERS", `The backup is from core ${manifest.core}; this site has ${site.coreVersion}. An older core may not know newer tables. Apply missing migrations after restoring${live ? " (cms deploy does)" : " (pnpm db:migrate:local)"}.`);
  }
  const rows = manifest.tables.reduce((n, t) => n + t.rows, 0);
  const plan: PlanItem[] = [{ action: "restore", type: "d1", name: `${db.name} (${db.where}): ${plural(manifest.tables.length, "table")}, ${plural(rows, "row")}` }];
  const lines = ["   Plan", `   + d1      ${plan[0].name}`, `             from ${manifest.source.worker}, ${manifest.createdAt.slice(0, 16).replace("T", " ")} UTC`, "", `   ${SECRETS_NOTE}`];
  const data = { dir, database: db.name, where: db.where, tables: manifest.tables.length, rows };
  if (ctx.values["dry-run"] === true) return { data: { ...data, dryRun: true }, plan, text: [...lines, "", "   Dry run: nothing was changed."].join("\n") };
  if (!ctx.json) ctx.say(["", ...lines, ""].join("\n"));
  if (live) await confirmLive(ctx, db.name);
  else await confirmPlan(ctx, plan, "Restore this backup?");
  await restore(ctx, db, dir, manifest);
  return {
    data: { ...data, verified: true },
    plan,
    text: [
      `Restored ${plural(manifest.tables.length, "table")} and ${plural(rows, "row")} into the ${db.where} database ${db.name}; every table matches the backup.`,
      "   The search index is empty and fills itself at the next search in the admin.",
      ...(live ? ["   Next: cms deploy (it applies any newer migrations)."] : []),
    ].join("\n"),
  };
}
