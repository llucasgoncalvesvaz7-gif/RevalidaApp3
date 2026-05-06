# Revalida — 2ª Fase

Plataforma de treino multiplayer para a prova prática do Revalida (OSCE), onde médicos formandos praticam estações clínicas em tempo real com um parceiro.

## Run & Operate

- `pnpm --filter @workspace/revalida run dev` — app web (porta via `$PORT`)
- `pnpm run typecheck` — typecheck completo
- Required env: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `SESSION_SECRET`
- Supabase SQL migrations em `artifacts/revalida/supabase/` (rodar no SQL Editor do dashboard)

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- React 18 + Vite + Wouter (roteamento)
- Supabase (Auth, Postgres, Realtime presence + broadcast)
- shadcn/ui + Tailwind v4 + Framer Motion
- Artifact: `artifacts/revalida` (kind: web)

## Where things live

```
artifacts/revalida/src/
  contexts/         TrainingContext.tsx (estado central), RealtimeContext.tsx, AuthContext.tsx
  lib/              realtimeStateManager.ts, multiplayerSessionService.ts, analyticsService.ts,
                    sessionService.ts, profileService.ts, checklistService.ts
  hooks/            useSessionHeartbeat.ts
  pages/training/   UsuariosLista, SelecaoPapel, PacienteConfig, MedicoEspera, Estacao
  components/training/ ConnectionBanner.tsx, InviteModal, MatchmakingOverlay, StationTimer
artifacts/revalida/supabase/  SQL migrations (01–07)
```

DB schema source of truth: `artifacts/revalida/supabase/` (files 01–07)

## Architecture decisions

- **RealtimeStateManager** is a plain class (not React state) that wraps Supabase presence + broadcast channels; TrainingContext subscribes to it and mirrors state into React.
- **Authoritative timer**: `timer_started_at` (UTC timestamp) is stored in DB and broadcast; both clients compute remaining time by subtracting elapsed. Timer freezes locally when partner disconnects and resumes from remaining seconds on reconnect.
- **isHost** is determined deterministically: `userId < partnerId` lexicographically — no coordination needed; both sides compute the same answer.
- **Session persistence** (`multiplayer_sessions` table): both users call `createOrGetMultiplayerSession()` concurrently — host inserts, guest hits unique conflict and fetches the existing row. RLS allows both participants to insert/update.
- **Recovery flow**: on auth resolve, `TrainingContext` calls `getActiveSessionForUser()`, restores all state, and sets `recoveryRoute`; `SessionRecoveryHandler` (in `App.tsx`) navigates once then clears the route.
- **Mock users** (IDs starting with `"u-"`) never touch the DB; all resilience code is gated on `isRealPartnerId()`.

## Product

- Multiplayer OSCE training with role selection (médico / paciente), checklist stations, real-time PEP scoring, impresso liberation, and session history with XP/ranking
- InstaCheck matchmaking, direct invite system, solo repeat mode
- **Solo mode** (`/treino/solo`): practice alone with real timer + self-PEP evaluation — `partnerId = "__solo__"`, `isRealPartnerId` returns false, no DB writes, PEP tab unlocked immediately
- Resilience layer: persistent sessions, recovery after browser refresh, heartbeat (15s), partner disconnect detection with 2-min grace period, frozen timer, ConnectionBanner UX

## User preferences

- Português brasileiro em toda a UI
- Não quebrar convites, InstaCheck, papéis, timer, rankings, saveSession, PEP, avaliações ao adicionar resiliência

## Gotchas

- Run SQL migrations in order (01–07) in Supabase SQL Editor before using multiplayer features
- `07_multiplayer_sessions.sql` requires `public.set_updated_at()` function from `01_profiles.sql` to already exist
- Never import between artifacts — shared logic lives in `lib/`
- `heartbeatSession()` is fire-and-forget (void) — never await it
- Mock sessions (non-real partner IDs) bypass all DB persistence
- Solo mode uses `partnerId = "__solo__"` — `isRealPartnerId` returns false, no Realtime, no DB, no simulated PEP marks (user self-evaluates)

## Pointers

- See `.local/skills/pnpm-workspace` for workspace structure
- See `.local/skills/react-vite` for Vite/React patterns
- Supabase dashboard: manage RLS, view `multiplayer_sessions`, monitor Realtime
