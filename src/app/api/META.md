# api META

- All server-side endpoints.
- `account/*`: the signed-in person's own account: `identities` (linked sign-ins), `avatar`, and
  `entries` (their account entries from the `AccountEntries` slot, for a stored account overview
  that asks after it shows; 2.x).
- `admin/attention`: which admin pages have something waiting, for the dot in the sidebar; any
  signed-in person, only for pages they can open (1.77.0).
- `admin/agent/*`: the assistant (admin only). `chat` runs one stretch of work, `stop` ends a run, `execute` carries
  out a change set the server itself issued: it takes item ids, never tool names or arguments. `chat` also takes the
  page the panel was opened from (a path and the selected text only); what is on that page is read here, never sent.
- `preview`: turns draft preview on and off for an editor. `preview/links`: what the preview bar offers for one page.
- `auth/*`: session login/logout.
- `callback/*`: provider callback ingress (payment/extraction/...).
- `export`: downloads the content as NDJSON (full admin). `export/restore` puts entries from that file back, one small
  batch per call; it only looks unless `write` is true, and replaces what differs only with `overwrite`.
- `ext/[extId]/*`: extension API dispatch (auto-CRUD for declarative content).
- `extensions/*`: extension registry API (install/uninstall).
- `files/*`: R2-backed file streaming.
- `media/*`: media library (upload/list/delete); `clean` removes the place from older photos, one batch per call.
- `mcp`: AI connections' MCP endpoint (bearer from `oauth/*`); `oauth/{register,token,revoke}`
  for the apps, `oauth/authorize` for the consent screen's buttons; `ai-connections/[id]`
  disconnects from Settings (1.59.0). Discovery lives in `app/.well-known/`.
- `registry/*`: registry install endpoints. `install` also updates and goes back a version; scripts, a changed source and changes that harm existing content each need their own confirmation in the request.
- `roles/*`: custom staff roles (admin only; 1.50.0).
- `settings/*`: extension settings persistence.
- `users/*`: admin user CRUD.
- `setup`: first-run bootstrap.
- Server-only. Do not import client components here.
