---
name: multi-tenant-security
description: >-
  Use whenever creating, modifying, or auditing backend routes, services, webhooks, database queries,
  outbound HTTP requests, or authentication/RBAC logic in Reneo CRM to enforce multi-tenant isolation,
  SSRF protection, secret hygiene, and authorization boundaries.
---
# Multi-Tenant & Security Checklist (Reneo CRM)

## 1. Tenant Isolation (Mandatory)
- Derive the caller's tenant using `getRequestCompanyId(req)` in Fastify routes or `getActiveCompanyId(companyId)` in services.
- For background/cron/webhook jobs without an HTTP request context, wrap execution in `runWithCompany(companyId, ...)` and explicitly pass `companyId` to `liveEvents.emitForCompany(companyId, ...)`.
- Every Drizzle `SELECT`, `UPDATE`, and `DELETE` on tenant-owned tables (`aiKnowledgeBooks`, `aiKnowledgeItems`, `aiSkills`, `aiMcpServers`, `channelAccounts`, `contacts`, `conversations`, `chatMessages`, `campaigns`, `scheduledPosts`, `whatsappStatusViews`, `callSessions`, `products`) MUST include `eq(table.companyId, companyId)`.
- Every `INSERT` MUST explicitly set `companyId` (never rely silently on schema default `'company_default'`).
- Media `.meta` sidecars and disk/DB blobs MUST record normalized `companyId` and validate ownership before read, list, or delete.
- Shared internal WAHA sessions for `DEFAULT_COMPANY_ID` must never claim `t_*` sessions owned by secondary companies.

## 2. Outbound Requests, SSRF & Secret Hygiene
- Validate all user/tenant-supplied external URLs through `assertSafeExternalUrl()` (`backend/src/services/urlGuard.ts`) before `axios`/HTTP calls, with `maxRedirects: 0` (or per-hop revalidation) and bounded `maxContentLength`.
- Never reuse stored API keys or tokens (`resolveSlotApiKey`, `assertExternalGowsEngine`, `PATCH /mcp-servers/:id`) when the request changes `baseUrl` or `endpointUrl` to a different origin unless a fresh secret is explicitly provided.
- Mask secrets and internal tokens on `GET` endpoints (return `has<Secret>: boolean`) and restrict platform-wide OAuth/SaaS configuration mutations to `authUser.isPlatformAdmin`.

## 3. Authentication, RBAC & Webhooks
- Never grant `ADMIN` privileges from unverified email string matching for non-admin accounts; prevent registering accounts with another tenant's `ownerEmail`.
- Non-admin agents with `settings.agents` may only assign permissions they already hold (subset rule) and must never elevate their own role/permissions.
- Enforce `assertConversationAccess(conv, authUser)` (`conversations.view_all`) across all conversation detail, message, and media endpoints.
- Verify cryptographic webhook signatures (`X-Hub-Signature-256` with `crypto.timingSafeEqual` for Meta, `X-Telegram-Bot-Api-Secret-Token` for Telegram) and validate `publicId` formats (`/^[a-zA-Z0-9_-]{4,80}$/`) before proxying external billing calls.

## 4. Verification
- Run `cd backend && npm test && npm run build` and add regression tests for any new isolation, SSRF, or RBAC boundary.
