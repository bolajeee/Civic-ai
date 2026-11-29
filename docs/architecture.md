# Architecture overview

This describes the system as built. The original design (a Python/FastAPI AI service, Redis, `/api/v1` routes, Tailwind and TanStack Query) was superseded; the reasons are in [product-and-technical-defense.md](product-and-technical-defense.md), sections 6 and 14.

```text
Citizen app (Flutter) ──HTTPS──► API (Fastify, Node.js) ◄──HTTPS── Government dashboard (React)
                                   │  routes + in-process workers
                                   ├──► PostgreSQL 17 + PostGIS + pgvector (system of record, job queues)
                                   ├──► Supabase Storage (private report photos)
                                   └──► Providers: OpenAI, Vertex AI, Firebase, Termii/Twilio, Geoapify, Resend
```

## Components

### Citizen app (`apps/citizen`)
- Flutter + Dart, Android and iOS. Feature-first layout (`lib/features/<feature>`), `go_router`, `provider`, `dio`, `flutter_secure_storage`.
- Talks only to the API. The base URL comes from `--dart-define=API_BASE_URL`.
- Offline queue with idempotent uploads (`clientSubmissionId`), report history, notifications, and SOS ([sos.md](sos.md)).

### Government dashboard (`apps/government`)
- React 19 + TypeScript + Vite. No router library, no CSS framework, no data-fetching library: views are top-level components (`ReportsView`, `ClustersView`, `MapView` with Leaflet, `ReviewQueueView`, `AdminView`), all HTTP goes through `src/api.ts`, and styling is plain CSS with tokens in `src/design-system.css`.
- In development, Vite forwards `/api` to the API on port 3000.

### API (`services/api`)
- Fastify 5, TypeScript, ESM. Raw SQL through `pg` (`src/db.ts`), connecting as the table owner. zod schemas validate requests (`src/schemas`).
- `@supabase/supabase-js` is used only for Storage, with the service-role key. Photos are private and served through signed, time-limited URLs.
- Routes are not versioned:

| Prefix | Purpose |
|---|---|
| `/api/auth` | Citizen sign-up, sign-in (password, Google, Apple), refresh, password reset |
| `/api/reports` | Citizen reports: multipart submit with 1–5 photos, history, detail |
| `/api/geo` | Location search (Geoapify) |
| `/api/sos`, `/t/:token` | SOS alerts, trusted contacts, live tracking page |
| `/api/notifications` | Citizen inbox, push devices, preferences |
| `/api/gov/auth`, `/api/gov/admin` | Government sign-in, invites, accounts |
| `/api/gov/dashboard` | Overview figures and the map |
| `/api/gov/reports` | Report search and detail |
| `/api/gov/issue-clusters` | Clusters, evidence, review actions, priority, compiled reports and approvals |
| `/api/gov/states` | Nigerian states for scoping |
| `/api/health`, `/api/health/live`, `/api/health/ready`, `/api/metrics` | Health and metrics |

### Background workers (inside the API process)
There is no separate AI service. Each worker is a polling loop over a durable job table in Postgres, started from `src/index.ts` and off unless its flag is set:

| Worker | Flag | Provider |
|---|---|---|
| Classification | `AI_CLASSIFICATION_ENABLED` | OpenAI vision |
| Severity | `AI_SEVERITY_ENABLED` | OpenAI vision |
| Text embedding | `AI_EMBEDDINGS_ENABLED` | OpenAI embeddings |
| Image embedding | `AI_IMAGE_EMBEDDINGS_ENABLED` | Vertex AI |
| Image embedding, shadow mode | `AI_LOCAL_IMAGE_EMBEDDINGS_ENABLED` | DINOv2-small on CPU, in process |
| Duplicate candidates | `AI_DUPLICATE_DETECTION_ENABLED` | Postgres only |
| Clustering | `AI_CLUSTERING_ENABLED` | Postgres only |
| Priority | `AI_PRIORITY_ENABLED` | Postgres only |
| Push, SOS SMS | Firebase / SMS settings | Firebase, Termii or Twilio |

- Jobs are claimed with `FOR UPDATE SKIP LOCKED`, retried with backoff, and capped at a few attempts. A job left mid-run by a crash is reclaimed after 10 minutes (AI) or 5 minutes (push and SMS).
- A worker processes jobs back to back while its queue has work, and waits its 3 s poll interval only when the queue is empty or a poll fails.
- AI never silently changes citizen data. Low-confidence results become review candidates, and operator merge/split/remove actions are audited in append-only tables.
- Details: [ai_strategy.md](ai_strategy.md). Measured throughput: [product-and-technical-defense.md, section 12.1](product-and-technical-defense.md#121-measured-pipeline-capacity-local-scale-test-2026-11-28).

### Database (`supabase/migrations`)
- PostgreSQL 17 with PostGIS (locations, the map, radius search; `set_location_state()` assigns each location's state) and pgvector (text and image vectors).
- Every schema change is a new timestamped migration. Every `public` table has RLS enabled, so Supabase's auto-generated REST API exposes nothing; only the API touches data. See [database.md](database.md).

## System boundaries

**CivicAI owns:**
- Citizen reports and media
- Geographic information
- AI classifications and confidence
- Duplicate detection and issue clustering
- Severity and priority scoring
- Issue lifecycle and government review
- Generated PDF reports

**CivicAI does not own:**
- Another agency's internal workflow or database
- Agency-specific case management
- Electronic inter-agency integrations
- Government procurement or physical dispatch

## Security controls

- **Authentication:** 15-minute JWT access tokens with refresh tokens. Citizens and government users sign in separately; the government role and level are re-checked in the database on each request, not trusted from the token. MFA for government accounts is not built yet ([shipping.md](shipping.md)).
- **Data isolation:** citizens only reach their own reports. STATE government accounts see only rows whose location falls in their state; FEDERAL accounts see everything (`src/lib/gov-scope.ts`).
- **Images:** MIME type and size checks before upload, private bucket, signed temporary URLs.
- **Rate limiting:** 300 requests a minute per IP by default, tighter on authentication (30), location search (20) and SOS routes. Set `TRUST_PROXY=true` behind a reverse proxy so limits apply to the real client IP.
- **Hardening:** safe error responses, redacted logs, graceful shutdown. See [hardening.md](hardening.md).
