// The site's D1 database as `cms backup` and `cms restore` see it: a query and "run
// this SQL file". The live database is read through the Cloudflare port, like every
// other read; the local one (`.wrangler/state`, what `pnpm dev` uses) through the
// project's wrangler. SQL files go through wrangler in both cases: only it has D1's
// file import.
//
// `wrangler d1 export` is not used: it refuses a database with a virtual table (the
// site's FTS5 search index), and its text encoding is lossy (a value holding both a
// line break and the two characters \n comes back with two line breaks).

import { firstJsonValue } from "../../cloudflare/cf-output.js";
import type { AccountApi } from "../../cloudflare/port.js";
import { resolveWranglerCommand, type ExecResult } from "../../exec.js";
import type { Ctx } from "../../frame/context.js";
import { CliError } from "../../frame/errors.js";
import type { Site, SiteD1 } from "../../site/site.js";

export type Row = Record<string, unknown>;

export interface SiteDatabase {
  where: "live" | "local";
  name: string;
  query(sql: string): Promise<Row[]>;
  runFile(file: string): Promise<void>;
}

/** The database behind the DB binding (the tag cache is rebuilt by itself). */
export function siteD1(site: Site): SiteD1 {
  const db = site.d1.find((d) => d.bindings.includes("DB"));
  if (!db) throw new CliError({ code: "CONFIG_INVALID", message: 'wrangler.jsonc has no D1 database with the binding "DB".' });
  return db;
}

function wranglerFailure(result: ExecResult): string {
  const json = firstJsonValue(result.stdout) as { error?: { text?: unknown } } | undefined;
  if (typeof json?.error?.text === "string") return json.error.text;
  const lines = `${result.stderr}\n${result.stdout}`.split("\n").map((l) => l.trim()).filter(Boolean);
  // Never the whole output: a failing statement is quoted with the data in it.
  return (lines.find((l) => /error|✘/i.test(l)) ?? lines[lines.length - 1] ?? `wrangler exited with code ${result.code}`).slice(0, 300);
}

async function wrangler(ctx: Ctx, args: readonly string[], env?: Record<string, string>): Promise<ExecResult> {
  const { cmd, prefix } = resolveWranglerCommand(ctx.cwd);
  const result = await ctx.exec(cmd, [...prefix, ...args], { cwd: ctx.cwd, ...(env ? { env } : {}) });
  if (result.code !== 0) throw new CliError({ code: "WRANGLER_FAILED", message: `wrangler d1 execute failed: ${wranglerFailure(result)}` });
  return result;
}

export function localDatabase(ctx: Ctx, site: Site): SiteDatabase {
  const { name } = siteD1(site);
  const execute = (args: readonly string[]) => wrangler(ctx, ["d1", "execute", name, "--local", "--json", "--config", site.configPath, ...args]);
  return {
    where: "local",
    name,
    query: async (sql) => {
      const value = firstJsonValue((await execute(["--command", sql])).stdout) as { results?: Row[] }[] | undefined;
      if (!Array.isArray(value)) throw new CliError({ code: "WRANGLER_FAILED", message: "wrangler d1 execute printed no JSON." });
      return value[0]?.results ?? [];
    },
    runFile: async (file) => void (await execute(["--file", file])),
  };
}

export function liveDatabase(ctx: Ctx, site: Site, api: AccountApi, accountId: string): SiteDatabase {
  const { name, id } = siteD1(site);
  if (!id) {
    throw new CliError({ code: "CONFIG_INVALID", message: `${name} has no database_id in wrangler.jsonc, so there is no live database.`, next: ["cms status"] });
  }
  return {
    where: "live",
    name,
    query: (sql) => api.d1Query(id, sql),
    runFile: async (file) =>
      void (await wrangler(ctx, ["d1", "execute", name, "--remote", "--yes", "--config", site.configPath, "--file", file], { CLOUDFLARE_ACCOUNT_ID: accountId })),
  };
}
