# dx META

- Declarative extension interpreter (core-v2 §3).
- Bridge: DB-stored manifest → runtime `Extension`.
- Subdirs:
  - `manifest.ts`: zod schema + `parseManifest()`.
  - `runtime.ts`: dynamic-imported `getExtRuntime()` accessors (breaks registry↔loader TDZ).
  - `loader.ts`: assembles `ExtRuntime`.
  - `interpret.tsx`: row → `Extension` translator. A stored manifest that no longer parses comes back `invalid` with the reason; the loader lists it in `unavailableById` as `manifest-invalid`, and the admin's extensions page shows it.
  - `surfaces.ts`: progressive override surface-id scheme.
  - `content-contract.ts`: what an update (or going back a version) does to entries that already exist, counted in D1; the install route answers 409 with the list until its hash is sent back.
  - `content-provider.ts`: default ContentProvider over shared `contents`.
  - `crud.ts`: auto-CRUD API route builders.
  - `edit-conflict.ts` (+ `-server.ts`): optional version check on PUT (`x-entry-version` → 409 `edit_conflict`), shared by server and editors.
  - `webhook.ts`: `on:` action webhook dispatcher.
  - `webhook-targets.ts`: what a manifest's `on:` sends and to which host, in the words the admin shows. The install route answers 409 with the new ones until their hash is sent back (no imports; client and server).
  - `route-matcher.ts`: pure compile/match for public routes (no ReDoS); safe URL-segment decode + encoded detail links.
    Also list pages (`<list>/page/<N>`).
  - `public-seo.tsx` (reads) + `seo-metadata.ts` (pure): metadata and JSON-LD of declarative public pages.
  - `public-entry.ts`, `public-list.ts`, `public-author.ts`: the one read per render of an entry / a list page, and the author name visitors may see (never the user id).
  - `seo-cache.ts` + `feed-entries.ts`: robots / sitemap / feed. Feed order and dates come from the entry's date field, else its creation, never its last edit.
    Settings, routes, sitemap and feed are cached apart (5 minutes per isolate), so robots.txt reads no content. The feed walks the
    index `contents_feed`; its date expression is `FEED_DATE_SQL` in `lib/schema.ts` and must match the migration exactly.
  - `content-totals.ts`: the total of a list (`provider.query`, the assistant's `content.*.list`), counted again only after the type
    changed. Code that removes entries or writes an `updated_at` that is not now must call `totalsChanged(type)`.
  - `slug.ts`: the one slug normaliser (Unicode letters/numbers kept), shared by server + SlugField.
  - `public-create.ts`: public anonymous create payload sanitizer.
  - `install-commit.ts`: the one D1 batch that stores a declarative extension (install, update, rollback,
    site-made section). No checks: the caller has already decided it may.
  - `site-section.ts`: what a site-made section can hold (strict allowlist), its compile to a manifest, the
    checks that an update loses no content, address conflicts and the approval preview. Pure.
  - `agent-tools.ts`: the `content.*` tools generated from each content type (list, get, create, update,
    edit_text, delete); `agent-field-schema.ts` turns manifest fields into their argument schemas.
    Shared by them and the cross-type tools: `agent-types.ts` (the content types a tool can see),
    `agent-entry.ts` (what a read and a write return, risk, previews), `agent-write.ts` (planning and
    checking a change; `core.content.update_many`), `content-find.ts` (filters, sort, cursor),
    `richtext-fields.ts` (Markdown in and out for every rich text field of an entry),
    `read-together.ts` (reads by id that start at the same moment become one query; nothing is kept).
  - `content-checks.ts`: dead internal links, pictures without alt text, relations to deleted entries.
    What can't be determined is never reported. Used by write warnings, `core.site.worklist` and
    `publish-check.ts` (title, description and these, on the unsaved form; informs, never blocks).
  - `entry-state.ts`: draft / scheduled / published as an editor sees them, and the values
    `filter.status` takes. Stored status stays draft / published; scheduled = a draft with `publish_at`.
  - `duplicate.ts`: what a copy of an entry keeps (always a new, unscheduled draft).
  - `agent-tools-site.ts`: `core.site.worklist` and `core.translation.*`.
  - `agent-page.ts`: a path (admin or public) to the entry or list it shows, and the note about it for the model.
    The title is always read here; titles and selected text go in as quoted data.
  - `agent-suggestions.ts`: what an empty assistant panel offers, counted from the site's content without the model. Only offer what the tools can finish; the assistant cannot see pictures.
  - `translation.ts`: which text of an entry's other-language version is missing or outdated
    (`content_translations`, migration 0030). Writes drafts only.
  - `views/`: generic declarative UI surfaces (platform-level — see its own META).
  - `fields/`: per-type field components + value shapers.
- Generic layers only. Extension-specific UI/surfaces do NOT belong here.
