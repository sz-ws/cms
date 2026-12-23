# (admin) META

- Admin shell lives here: `layout.tsx` wraps every page with sidebar + shell.
- `login/` + `setup/`: pre-auth entry surfaces. `/setup` speaks the browser's language until one is saved,
  and saves it as the admin and content language.
- `admin/`: post-auth dashboard — ext, extensions, media, roles, settings, users.
- `admin/ext/[extId]/[[...page]]`: declarative + code-extension admin page dispatch.
- Code extensions MAY contribute extra admin pages from `extensions/<id>/admin/`.

This route group is the **only** path through which the /admin shell renders.
