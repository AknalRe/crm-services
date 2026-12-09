---
name: chat-ui-patterns
description: >-
  Use whenever building or modifying chat threads, message bubbles, AI simulators, rich text formatters,
  URL rendering, or responsive inbox composers in Reneo CRM frontend components.
---
# Chat UI & Messaging Patterns (Reneo CRM)

## 1. Bubble Orientation & Visual Parity
- **Live Inbox (`Conversations.tsx`, `ConversationPeekPreview.tsx`)**:
  - Inbound customer messages align **left** (`items-start` / `justify-start`, `bg-white border-gray-200`).
  - Outbound agent/bot replies align **right** (`items-end` / `justify-end`, `bg-slate-100 border-slate-200`).
- **AI Simulator (`AiTestSimulatorPanel.tsx`)**:
  - Simulated customer prompt aligns **right** (`items-end`, `bg-indigo-50/90 border-indigo-200`, shows `<CheckCheck />` status).
  - Bot AI response and AI typing/loading bubble align **left** (`items-start`, `bg-white border-gray-200`).
- Collapse AI execution traces (`Jejak Eksekusi Model`) by default on successful replies; expand automatically only when an error occurs or user toggles it open.
- Never render nested bordered cards inside bubbles; use flat `divide-y` lists on subtle `bg-slate-50/80` containers.

## 2. Safe Rich Text & URL Handling
- Render message bodies with the shared formatter (`frontend/src/lib/formatChatMessage.tsx`) supporting Markdown `**bold**`, WhatsApp `*bold*`, `_italic_`, `~strike~`, `` `inline code` ``, fenced ```` ```code``` ```` blocks (stripping language tags and using `overflow-x-auto`), blockquotes, and clickable URLs with balanced parentheses.
- Never render raw HTML (`dangerouslySetInnerHTML`) or raw unvalidated URLs in `<a href>` or `window.open`. Always pass external/media/preview URLs through `sanitizeSafeUrl()` (`frontend/src/lib/url.ts`).
- Use Lucide `<CheckCheck />` / `<Check />` icons instead of Unicode `✓✓` or `★`.

## 3. Tailwind v3, Mobile & Accessibility Rules
- Use **only valid Tailwind CSS v3.4 utilities** — never emit Tailwind v4 classes (`shadow-xs`, `shadow-2xs`, `backdrop-blur-xs`, `rounded-tl-xs`, `rounded-tr-xs`, `py-0.2`).
- Never nest `<button>` inside `<button>`. Give every icon-only button an `aria-label`.
- Keep mobile touch targets `>= 40px`, form inputs/textareas at `text-base sm:text-sm` (preventing iOS auto-zoom), and fixed bottom composers padded with `pb-[env(safe-area-inset-bottom)]`.
- Reset draft text, `replyingToMessage`, and attachment queues on conversation switch, and guard async message appends against `activeConvIdRef.current`.

## 4. Verification
- Run `cd frontend && npm run build` and verify zero invalid Tailwind v4 classes (`rg "(shadow-2?xs|backdrop-blur-xs|rounded-t[lr]-xs|py-0\\.2)" frontend/src/`) and zero `Sparkles` imports.
