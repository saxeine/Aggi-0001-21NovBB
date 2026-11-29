# CI workflow (needs a one-time manual step)

`ci.yml` in this folder is the GitHub Actions workflow for this repo. It lives
here instead of `.github/workflows/` because the automation token used to push
these commits lacks GitHub's `workflows` permission, so pushes containing files
under `.github/workflows/` are rejected outright.

## Enable it (30 seconds)

```bash
mkdir -p .github/workflows
git mv aDOCS/ci/ci.yml .github/workflows/ci.yml
git commit -m "ci: enable GitHub Actions workflow"
git push
```

Or drag the file into `.github/workflows/` in the GitHub web UI.

## What it runs

| Step | Command | Catches |
| --- | --- | --- |
| Install | `npm ci` | lockfile drift |
| Typecheck | `npm run lint` (`tsc --noEmit`, strict) | the 17 null/undefined bugs that strict mode surfaced |
| Rules lint | `npm run lint:rules` | `allow read, write: if true` reintroduced on a user-data collection |
| Tests | `npm run test:maggi` | 89 assertions: RAG pipeline, hybrid fusion, citations, toast bus |
| Build | `npm run build` | Tailwind/PostCSS and bundling regressions that typecheck misses |

Locally, `npm run verify` runs all of it in one go.
