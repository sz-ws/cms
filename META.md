# repo META

- `src/`: core runtime + Next.js app
- `extensions/<id>/`: compile-time code extensions (own admin/public/api/kit)
- `registry/extensions/<id>/`: declarative manifests + admin/sql sources
- `e2e/`: browser tests against the production build (`e2e/README.md`)
- `scripts/eval-agent/`: does the AI assistant do the job? Run by hand, costs money (its `README.md`)
- `cms/`: mirrored dev seed copies (kept under sync with `registry/`)

Read `docs/core-v2-architecture.md` for the architecture source of truth.
