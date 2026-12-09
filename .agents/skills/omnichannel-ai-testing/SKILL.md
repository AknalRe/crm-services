---
name: omnichannel-ai-testing
description: >-
  Use whenever writing, updating, or running backend unit/integration tests for Reneo CRM AI Agent,
  WAHA, Omnichannel webhooks, Media serving, RBAC, Calling, or Domain Guard.
---
# Omnichannel & AI Testing Guide (Reneo CRM)

## 1. Test Runner & Manifest Registration
- Backend uses Node's built-in test runner via `ts-node`:
  `cd backend && npm test`
- Every new `backend/src/**/*.test.ts` file MUST be added explicitly to the `test` script in `backend/package.json`.
- Also run `cd backend && npm run build` (`tsc`) to ensure production code compiles cleanly.

## 2. Fastify Route Testing Pattern
- Spin up an isolated `Fastify()` instance inside tests and register the target router with its prefix (e.g., `/api/channels`, `/api/media`, `/api/ai-agent`).
- Inject synthetic session auth via an `onRequest` hook setting `req._authResolved = true` and `req._authUser = <AuthUserSession>` (avoid live DB connections in unit tests).
- Always restore mutated `process.env` variables, temporary directories (`os.tmpdir()`), and monkeypatched service methods inside `try { ... } finally { ... }` and close the Fastify app (`await app.close()`).

## 3. Required Regression Coverage
- **Security & Isolation**: Test both `DEFAULT_COMPANY_ID` (`'company_default'` / `'default'`) and secondary tenant IDs (`'company_other'`), plus cross-tenant 401/403 denials and SSRF blocklists (`urlGuard.test.ts`).
- **AI & Tools**: Verify fallback isolation, `resolveSlotApiKey` origin checks, vision/tool payload handling, and catalog preset invariants without relying on external LLM network calls.
- **Media & Streaming**: Test signed URLs (`m_tok`), byte-range headers (including suffix `bytes=-N` and `416`), and safe `Content-Disposition` / `X-Content-Type-Options: nosniff`.
