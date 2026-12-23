# lib META

- Framework glue that does not live inside any specific feature.
- `auth.ts`: session + cookie + role gating. 1.50.0: `getSessionAccess()` (the
  out-of-scope user + a custom role's access map), `isFullAdmin()`.
- `access-scope.ts`, `access-guards.ts` (pages), `access-api.ts` (APIs): the doors
  a custom role (角色與權限) passes through. Inside a door it runs as admin; the rules
  for which page / route needs which level live in `ext/admin-access.ts`.
  `withinAdminPage()` narrows a door to one page inside a handler or provider;
  `canEditCurrentPage()` and `adminPageLevels()` tell screens which write controls
  to draw.
- `admin-nav.ts`: the admin sidebar menu and sections (layout + roles matrix share it).
- `staff-roles.ts`: custom roles in D1 (`staff_roles`, `users.staff_role_id`).
- `cf.ts`: Cloudflare env accessors (`getEnv`, `getDB`, `getStorage`).
- `db.ts`: drizzle wrapper (uses `getDB()`). A failed query's error says which query, never the values in it.
- `security.ts`: origin check + timing-safe compare.
- `csp.ts`: every Content-Security-Policy string (zero deps: `next.config.ts` loads it
  and sends them all as fixed headers). Public pages enforce a static script policy
  (`'unsafe-inline'`, `https:`), and their Report-Only policy allows `https:` for images,
  connections, frames and forms so analytics hits do not report; admin/API stay Report-Only.
- `stamps.ts`: the version stamps behind the settings and extension-runtime memos — the
  SQL and the exact string formats, shared by every path that computes them.
- `request-stamps.ts`: one round trip per request for the settings + runtime stamps
  (`getRequestStamps`, React-cached, and remembered in the request scope for route
  handlers and cron); a write drops the remembered pair (`forgetRequestStamps`). It does not read
  the whole settings table: rows are counted again only when the newest `updated_at` or `rowid`
  moved, or after a minute. Code that deletes settings rows must run `SETTINGS_REMOVED_SQL` after.
- `cold-snapshot.ts`: a cold isolate's first read — stamps, the whole settings table,
  enabled extension ids and every `declarative_extensions` row in one D1 batch. The
  settings memo and the extension loader use it only when its stamps equal the
  request's; invalidation drops it.
- `content-export.ts` writes the export file and `content-import.ts` puts its entries back, checked by the same rules as
  `provider.create` (`checkedContentData`); neither fires content hooks. `content-import-file.ts` reads the file in the
  browser. `content-format.ts` holds what they share. A new column on `contents` needs a place in `content-import.ts`:
  until then a file that carries it is reported as `newer_site`.
- `revisions.ts` (capture, prune, list) and `revision-restore.ts`: content version history.
- `content-trash.ts` (migration 0031): a deleted entry moves, with its history, to its own tables for
  `trash-window.ts` days, then `jobs.ts` (`trash-purge`) deletes it. It is the ONLY file that may read
  those tables, so nothing that reads `contents` can show a deleted entry. A new column on `contents` or
  `content_revisions` needs the same column there (`test/content-trash.test.ts` fails otherwise).
  A version knows its origin (person, assistant, one MCP connection); only a person's own
  quick saves merge. People's and agents' versions are kept in separate quotas, plus the
  newest version of each published slug. Restoring brings back content, never the published
  state or the schedule; `onlyIfLatest` undoes one write and refuses once the entry changed.
- `write-origin.ts`: who is writing (AsyncLocalStorage). Opened only by `invokeAgentTool`;
  no scope means a person, or a job.
- `forwarding-address.ts`: a slug an entry was published under → its present slug.
- `rate-limit.ts`: shared `hitRateLimit` (D1 KV-style table). Password sign-in takes an attempt
  before it checks the password (`takeLoginAttempt`) and gives it back on success.
- `mcp/` (1.59.0): AI connections — the OAuth 2.1 authorization server behind `/api/mcp`.
  `site.ts` (switch `core.mcp.enabled`, origin, discovery documents, CORS/OAuth responses),
  `clients.ts` (dynamic registration, redirect URI rules), `grants.ts` (connections, codes,
  tokens, who may connect), `consent.ts` (authorize request checks, session-bound consent
  ticket), `crypto.ts` (PKCE, hashing, ticket signing). Only full admins can connect.
- `media-upload.ts` (1.60.0): `saveMediaUpload` + the 25 MB cap, shared by `/api/media/upload`
  and the AI upload tool. `remote-image.ts`: turns a URL (server-side fetch; http/https only,
  no credentials, no private hosts, redirects re-checked per hop, timeout, size cap) or base64
  into bytes whose image format is sniffed (`image-dimensions.ts#sniffImageFormat`).
- `file-metadata.ts`: removes what a photo or video says about itself (place, time, device, XMP/IPTC notes) by
  blanking it in place: no re-encoding, nothing moves, only orientation, colour and HDR data stay. JPEG, PNG,
  WebP, AVIF/HEIC, MP4/MOV. Keep lists, not remove lists. A file it doesn't fully understand is left untouched.
  `storage.ts#putFile` runs it on every upload (it goes by the bytes, not the declared type) and records the result
  in the object's metadata (`loc`); `cleanStoredFiles` does the same for older files, in batches. Not covered:
  photos inside PDFs or archives, drone subtitles, video handed over as a stream by a plugin.
- `ai-notes.ts` (1.60.0): `core.ai.notes` key, 2000-character cap and normalisation.
- `ai-skills.ts`: the owner's AI skills (`core.ai.skills`) and the length limits plugin skills share.
  Pure (zod only) so the settings card (`AiSkillsManager`) and the validator use one schema.
- `extra-fields.ts`: additional fields an admin adds per content type
  (`core.content.extraFields`; values in `data.extra`). Pure (zod only) so the settings
  manager and editors share it; `extra-fields-server.ts` reads the setting. Anything that
  leaves the admin (Content API, inlined script data, webhooks) goes through
  `publicExtras`.
- `site-notice.ts`: the one-line site announcement (`core.notice.*`) — pure rules shared
  by the settings validator and `site-notice-server.ts` (`getSiteNotice()`, read by public
  frames; dates count in the site time zone, re-checked every request).
- `status-filter.ts`: multi-select status filters in list URLs (`?status=a,b`, repeated
  params and the old single value all parse; unknown values are reported).
- `utils.ts`: `cn(...)` etc.
- `observe/`: error reporting (GlitchTip / Sentry protocol). `sentry-options.ts` is
  pure + type-only imports on purpose — the Worker entry (`custom-worker.ts`) reaches
  it. `report.ts` decides where the DSN comes from and is the only place that binds
  the SDK at runtime.
- Don't import extension code here. Don't import UI here.
