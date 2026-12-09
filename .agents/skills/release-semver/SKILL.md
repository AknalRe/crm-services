---
name: release-semver
description: >-
  Use whenever bumping versions, modifying Docker/Nginx/CI configurations, or running pre-release
  validation checks across the Reneo CRM monorepo.
---
# Release, SemVer & Deployment Parity (Reneo CRM)

## 1. SemVer Manifest Synchronization
- Follow Semantic Versioning (`MAJOR.MINOR.PATCH`):
  - `PATCH`: isolated bugfixes (`npm run version:patch`)
  - `MINOR`: new features or feature bundles (`npm run version:minor`)
  - `MAJOR`: breaking architectural changes (`npm run version:set -- X.0.0`)
- Never edit `version` manually in individual `package.json` files. Always run root `npm run version:*` scripts and verify with `npm run version:check` so all 5 manifests (`package.json`, `backend/package*.json`, `frontend/package*.json`) remain synchronized.

## 2. Docker, Nginx & Entrypoint Hygiene
- Keep `frontend/nginx.conf` and `deploy/nginx-unified.conf` aligned for SSE unbuffering (`/api/events`, `/api/public/calls/*/events`), WebSocket relay (`/calls/ws`), 50 MB upload limits, SEO/legal/crawler routes, `X-Forwarded-*` headers, `server_tokens off`, and `X-Content-Type-Options: nosniff`.
- Use `npm ci` (never `npm install`) in all Dockerfiles and include `COPY public ./public/` in frontend builds.
- Never print raw `$DATABASE_URL`, secrets, or API keys in `deploy/entrypoint.sh` logs; supervise background Node and Nginx processes so both shut down gracefully on `SIGTERM`/`SIGINT` and container health fails if either exits.

## 3. Pre-Release Verification Gate
1. `npm run version:check` (root)
2. `cd backend && npm test && npm run build`
3. `cd frontend && npm run build`
4. Confirm `.github/workflows/ci.yml` and `.github/workflows/docker-publish.yml` execute version checks, backend tests, and builds before publishing images.
