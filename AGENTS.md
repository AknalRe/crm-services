# Reneo CRM — Aturan Proyek & Anti-Slop

Setiap perubahan UI, copy, maupun landing page wajib mengikuti skill `anti-slop` ([.agents/skills/anti-slop/SKILL.md](.agents/skills/anti-slop/SKILL.md)):

- **Dilarang total** ikon `Sparkles`, `Sparkle`, `WandSparkles`, emoji sebagai ikon UI, bulatan traffic light macOS, lencana kepercayaan palsu (perisai/bintang/centang dekoratif), dan kartu bersarang.
- **Landing page / halaman publik**: bebas jargon/kode teknis internal (`PostgreSQL`, `Redis`, `WAHA`, `@g.us`, `self-hosted`, `Docker`, `SSE`, `HttpOnly`, `RBAC`, `MCP`, `endpoint API`), gunakan bahasa manfaat bisnis yang jelas, mobile-first, dan ukuran teks nyaman dibaca.
- Sebelum rilis, jalankan `npm test && npm run build` di `backend/` dan `npm run build` di `frontend/`.

## Workspace Skills Terpasang

Gunakan skill yang relevan di `.agents/skills/` sebelum mengerjakan tugas terkait:

- **UI & Anti-Slop**: [anti-slop](.agents/skills/anti-slop/SKILL.md) & [design-ui-audit](.agents/skills/design-ui-audit/SKILL.md)
- **Chat UI & Formatter**: [chat-ui-patterns](.agents/skills/chat-ui-patterns/SKILL.md)
- **Keamanan & Multi-Tenant**: [multi-tenant-security](.agents/skills/multi-tenant-security/SKILL.md)
- **Pengujian Backend**: [omnichannel-ai-testing](.agents/skills/omnichannel-ai-testing/SKILL.md)
- **Rilis, Docker & SemVer**: [release-semver](.agents/skills/release-semver/SKILL.md)

## Aturan Versioning & Rilis (SemVer)

- Gunakan **Semantic Versioning (`MAJOR.MINOR.PATCH`)** dengan tertib:
  - `PATCH` (`1.7.x`): hanya untuk bugfix kecil / perbaikan terisolasi.
  - `MINOR` (`1.x.0`): untuk penambahan fitur baru atau gabungan rilis fitur (reset `PATCH` ke `0`, hindari menumpuk ratusan patch).
  - `MAJOR` (`x.0.0`): untuk perubahan arsitektur besar atau breaking changes.
- **Single Source of Truth**: Jangan ubah `version` di `package.json` secara terpisah. Jalankan di root repo:
  - `npm run version:patch` / `npm run version:minor` / `npm run version:set -- <X.Y.Z>` untuk menyinkronkan `package.json`, `backend/package*.json`, dan `frontend/package*.json`.
  - `npm run version:check` wajib lolos (diperiksa otomatis oleh workflow Docker CI sebelum build, dan tag `vX.Y.Z` harus cocok dengan versi manifest).
