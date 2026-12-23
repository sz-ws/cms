# dx/views META

- **Generic** declarative UI surfaces used as fallbacks.
- Lives here iff it satisfies BOTH:
  - Reusable across every declarative content type (not tied to any one extension).
  - No auth/permissions assumption (admin surfaces assume `requireAuth` at dispatch).
    1.50.0: the admin collection, form and inbox surfaces read `canEditCurrentPage()`
    (lib/access-guards.ts) only to hide write controls from a view-only custom role;
    the CRUD API still enforces access.
- Current set:
  - `CollectionView` (admin collection).
  - `FormViewPage` + `FormView` (admin create/edit; ALSO used for public `view:"form"` via `mode:"public"`).
    `StatusToggle` + `PublishScheduleControl` are the publish controls; custom layouts
    (extensions/blog/layout.tsx) reuse them so publishing works the same everywhere.
    Both editors run on `use-entry-editing.tsx`: a save carries the version the entry was
    loaded with (`../edit-conflict.ts`; `EditConflictDialog` when someone saved first),
    unsaved text is kept on this device and offered back (`local-draft.ts`, cleared after a
    save and on sign-out), and leaving with unsaved changes asks first (`leave-guard.ts`;
    the settings page and the admin style editor register there too, and one question covers them all).
    `enter-submit.ts`: Enter in an input does not save. `AdminFormSurface` re-mounts the form
    when the page brings a newer entry and nothing is unsaved.
    `PublishCheck` sits under the status in both editors; custom layouts pass it their `build`.
    `StatusBadge` (saved state, with the scheduled time) and `DuplicateButton` are on the page, above
    whichever editor it shows.
    Public mode marks every empty required field at once and moves focus (first error, new step, thank-you
    heading). Server codes are translated by `field-errors.ts` in both modes, never shown raw.
    The floating save bar is `inert` while hidden (it lies over the bottom of the page), and the form keeps
    room under itself while it shows, so the publish controls can scroll clear of it.
  - `RevisionHistory`: a version is shown the way its fields look (`revision-snapshot.ts`), never as stored keys and JSON.
  - `InboxView` + `InboxTable` (submission types): there is no create or edit page. A link to one message is
    `<list>?open=<id>` — build links to entries with `entryHref()` (`../submission.ts`), never by hand.
  - `TrashView` + `TrashTable` (`<list>/trash`, entries and inbox alike): restore, or delete for good.
    `TrashLink` is the way in, on the list and the inbox.
  - `ListView` (public list, with previous / next links when there are more pages).
  - `DetailView` (public detail). `forwardOrNotFound()` replaces `notFound()` for a slug with
    no published entry: 307 to the entry's present address, else 404. Overrides use it too.
    With `fieldSlot`, each shown field is the default content of that slot (`publicDetailFieldSlot(type)` in
    `ext/core-slots.ts`). `interpret.tsx` passes it only while no override is registered for the page.
    In draft preview it ends with `PreviewBar` (edit, ask the assistant, end the preview), which asks
    `/api/preview/links` what to offer after it shows. A stored page never has it; an override has no bar.
  - `richtext-render.tsx`: the first image of a page loads eagerly, images in text are lazy and keep their
    space (`media-dims.ts`); links inside the site are ordinary links, unsafe ones are printed as text.
  - `media-dims.ts` reads each picture's size and library alt text; the alt text is used where the
    content has none of its own.
- `lazy.tsx` is where server components import the client components of this folder from. The loader
  reaches `interpret.tsx` from the root layout, and Next sends every client module a server entry can
  reach to every page, so a direct import puts the admin's editor and tables on every public page.
  Types come from the component's own file (`import type`). `scripts/public-page-graph.test.ts`
  (`pnpm test:cli`) fails when a direct import comes back.
- **DO NOT** add extension-specific components here. An extension's own frontend kit
  belongs under `extensions/<id>/` — never imported by manifest, never living in this dir.
- Progressive override (per surface) is handled via `src/ext/overrides.ts`,
  keyed by `surfaceIds.*` from `src/ext/dx/surfaces.ts`.
