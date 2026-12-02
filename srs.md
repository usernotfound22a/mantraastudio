# Software Requirements Specification (SRS) — SocialHub

## 1. Introduction

### 1.1 Purpose of the document

This document defines the software requirements for SocialHub, an AI-assisted omnichannel support inbox. It records the project scope, system overview, user roles, functional and non-functional requirements, external interfaces, business rules and the entity-relationship model. It is the reference document for implementation, review, testing and future maintenance.

### 1.2 Project scope

SocialHub provides one dashboard for receiving, reading, answering and analysing customer conversations from Facebook Messenger, Instagram, WhatsApp, Telegram and a custom website chat widget.

In scope:

- React + Vite dashboard for agents, admins and owners.
- Express REST API with Socket.IO realtime events.
- Self-hosted PostgreSQL accessed through the `pg` driver.
- Custom JWT authentication, bcrypt password hashing and rotating refresh tokens.
- Workspace-based multi-tenancy with owner/admin/agent roles.
- Channel adapters, unified conversations, messages and internal notes.
- FAQ knowledge base and FAQ-retrieval AI assistant with optional OpenAI/Groq rewriting.
- Scoped public API keys, signed outbound webhooks and analytics.
- Embeddable, dependency-free website widget.

Out of scope:

- Invitation emails and SLA alerts.
- Live Stripe checkout without real credentials.
- DNS-level SSRF protection for customer webhook URLs.
- Multi-instance Meta connect-token storage.

### 1.3 Project overview

The system is a monorepo with three runnable parts: the dashboard, the API server and the PostgreSQL database. Channel-specific protocols are reduced by adapters into one normalised message shape, so the inbox, AI, analytics and realtime layers do not depend on a particular social platform.

The backend owns authentication, authorization and all secret handling. Workspace membership and roles are checked in middleware on every tenant route. The dashboard communicates over REST and Socket.IO; the website widget polls because it runs on third-party pages with arbitrary CSP rules.

### 1.4 Intended audience

| Audience | How this document is used |
|---|---|
| Developers | Implement routes, services, schema changes and adapters consistently. |
| Database designers | Understand entities, relationships, keys and integrity rules. |
| Testers | Derive acceptance criteria and verification commands. |
| Project supervisor / examiner | Review architecture, requirements and design decisions. |
| Deployment engineers | Configure environment variables and understand external dependencies. |

### 1.5 Definitions, acronyms and abbreviations

| Term / abbreviation | Meaning |
|---|---|
| API | Application Programming Interface. |
| AI | Artificial Intelligence. |
| bcrypt | Password hashing algorithm used for stored passwords. |
| Channel | One connected adapter instance, identified by `type` such as `website`, `messenger` or `instagram`. |
| Conversation | One normalised customer thread, unique by `(channel_id, external_id)`. |
| ERD | Entity-Relationship Diagram. |
| FAQ | Frequently Asked Question; a knowledge-base entry used for AI retrieval. |
| HMAC | Hash-based Message Authentication Code used to sign webhooks. |
| JWT | JSON Web Token; the signed access token format used by SocialHub. |
| Member | A user linked to a workspace through `workspace_members` with a role and status. |
| Message | One inbound or outbound item inside a conversation. |
| Note | An internal agent comment that is never sent through a channel adapter. |
| REST | Representational State Transfer; the API style used by the backend. |
| SHA-256 | Hashing algorithm used for refresh tokens and API keys. |
| SRS | Software Requirements Specification. |
| Widget key | Public, unguessable channel identifier used by the website widget. |
| Workspace | The tenant boundary. Every conversation, channel, FAQ and subscription belongs to one workspace. |

### 1.6 References

| Reference | Location |
|---|---|
| Project overview and setup | `README.md` |
| Database schema | `backend/src/db/schema.sql` |
| PostgreSQL functions and analytics view | `backend/src/db/functions.sql` |
| Migration runner | `backend/scripts/migrate.js` |
| Environment template | `backend/.env.example` |
| Frontend environment template | `frontend/.env.example` |
| Local database definition | `docker-compose.yml` |
| Deployment configuration | `render.yaml`, `netlify.toml` |
| Development log | `Logbook_1_Sarthak_Ghimire.md` |

---

## 2. Overall Description

### 2.1 Product perspective

SocialHub is a monorepo:

| Component | Technology | Responsibility |
|---|---|---|
| `frontend/` | React 18, Vite, TanStack Query, Tailwind, Socket.IO client | Dashboard, settings, analytics, widget preview |
| `frontend/widget/` | Plain ES5 JavaScript | Customer-facing embeddable chat widget |
| `backend/` | Node.js ES modules, Express, Socket.IO, `pg` | REST API, authorization, adapters, AI pipeline, webhooks |
| PostgreSQL | Self-hosted via `docker-compose.yml` | Persistent application data |

The backend owns authentication and authorization. There is no external auth provider, database RLS or hosted data API.

### 2.2 User classes

| Role | Capabilities |
|---|---|
| Owner | Full workspace control, billing, members, channels, FAQs and inbox. |
| Admin | Channels, FAQs, team, inbox and analytics; no billing ownership transfer. |
| Agent | Inbox, conversations, messages, notes and assigned work. |
| Customer / visitor | Sends messages through the website widget or a connected social channel. |
| External system | Meta, Stripe, OpenAI/Groq and customer webhook endpoints. |

### 2.3 Operating environment

- Node.js 20+ and npm 10+.
- PostgreSQL 16, normally started with `docker compose up -d`.
- Backend default port `4000`; frontend preview default port `4173`; dev server `5173`.
- Environment configuration through `backend/.env` and `frontend/.env`.
- Google OAuth, Meta, Stripe, OpenAI and Groq are optional integrations.

### 2.4 System architecture

| Layer | Main modules | Responsibility |
|---|---|---|
| Presentation | `AppContext.jsx`, route screens, widget script | Authentication state, server state, realtime cache updates, customer chat |
| API | `src/routes`, `src/modules`, `src/middleware` | REST endpoints, zod validation, workspace/role guards, error mapping |
| Services | `src/services` | Conversations, channels, FAQs, AI, analytics, subscriptions, webhooks |
| Integration | `src/adapters`, `src/plugins`, `src/services/meta-inbox-sync.service.js` | Channel adapters, AI providers/behaviours, Meta and widget ingestion |
| Data | `src/db/database.js`, `schema.sql`, `functions.sql` | pg pool, query helpers, transactions, schema and atomic RPCs |
| Realtime | `src/services/socket.service.js`, `message-broadcast.service.js` | Workspace/conversation rooms and message events |

### 2.5 Design constraints

- All tenant-scoped reads and writes must be filtered by `workspace_id`.
- Authorization is enforced in backend middleware before handlers execute.
- Passwords are bcrypt hashes; access tokens are signed JWTs; refresh tokens are stored only as SHA-256 hashes.
- Secrets such as Meta credentials and webhook signing secrets are encrypted at rest.
- Channel types are validated against the loaded adapter registry, not a database enum.
- The schema is re-runnable; destructive reset requires `npm run db:reset`.

### 2.6 Data model / ERD

The diagram below is generated from `backend/src/db/schema.sql`. It includes all 17 tables and the `vw_conversation_metrics` analytics view.

```mermaid
erDiagram
    USERS ||--o{ REFRESH_TOKENS : "owns"
    USERS |o--o{ SYSTEM_SETTINGS : "last updated by"
    USERS |o--o{ WORKSPACES : "created"
    WORKSPACES ||--o{ WORKSPACE_MEMBERS : "has"
    USERS ||--o{ WORKSPACE_MEMBERS : "joins"
    USERS |o--o{ WORKSPACE_MEMBERS : "invited"
    WORKSPACES ||--o{ FAQS : "contains"
    USERS |o--o{ FAQS : "created"
    WORKSPACES ||--o{ CHANNELS : "owns"
    USERS |o--o{ CHANNELS : "connected"
    WORKSPACES ||--o{ SOCIAL_ACCOUNTS : "owns"
    USERS |o--o{ SOCIAL_ACCOUNTS : "connected"
    WORKSPACES ||--o{ CONVERSATIONS : "contains"
    CHANNELS ||--o{ CONVERSATIONS : "carries"
    USERS |o--o{ CONVERSATIONS : "assigned"
    FAQS |o--o{ CONVERSATIONS : "last AI answer"
    WORKSPACES ||--o{ MESSAGES : "contains"
    CONVERSATIONS ||--o{ MESSAGES : "thread"
    CHANNELS ||--o{ MESSAGES : "delivered through"
    USERS |o--o{ MESSAGES : "sent by"
    WORKSPACES ||--o{ NOTES : "contains"
    CONVERSATIONS ||--o{ NOTES : "thread"
    USERS |o--o{ NOTES : "authored"
    MESSAGES ||--o| MESSAGE_FEEDBACK : "rated by"
    CONVERSATIONS ||--o{ MESSAGE_FEEDBACK : "context"
    WORKSPACES ||--o{ MESSAGE_FEEDBACK : "scoped to"
    USERS |o--o{ MESSAGE_FEEDBACK : "rated"
    WORKSPACES ||--o{ UNANSWERED_QUESTIONS : "tracks"
    CONVERSATIONS |o--o{ UNANSWERED_QUESTIONS : "asked in"
    CHANNELS |o--o{ UNANSWERED_QUESTIONS : "logical channel"
    WORKSPACES ||--|| SUBSCRIPTIONS : "billed by"
    WORKSPACES ||--o{ API_KEYS : "issues"
    USERS |o--o{ API_KEYS : "created"
    WORKSPACES ||--o{ WEBHOOK_ENDPOINTS : "configures"
    WEBHOOK_ENDPOINTS ||--o{ WEBHOOK_DELIVERIES : "delivers"
    WORKSPACES ||--o{ WEBHOOK_DELIVERIES : "scoped to"
    CONVERSATIONS ||--|| VW_CONVERSATION_METRICS : "rolled up by"
    CHANNELS ||--|| VW_CONVERSATION_METRICS : "channel type"

    USERS {
        bigint id PK
        uuid auth_user_id UK
        varchar email UK
        varchar password_hash
        varchar full_name
        varchar avatar_url
        varchar job_title
        varchar phone
        varchar meta_user_id UK
        varchar google_sub UK
        text status
        timestamptz last_login_at
        timestamptz email_verified_at
        timestamptz created_at
        timestamptz updated_at
    }

    REFRESH_TOKENS {
        bigint id PK
        bigint user_id FK
        varchar token_hash UK
        timestamptz expires_at
        timestamptz revoked_at
        timestamptz created_at
    }

    SYSTEM_SETTINGS {
        varchar setting_key PK
        text setting_value
        bigint updated_by FK
        timestamptz updated_at
    }

    WORKSPACES {
        bigint id PK
        varchar name
        varchar slug UK
        varchar logo_url
        varchar timezone
        varchar locale
        jsonb business_hours
        varchar support_name
        boolean ai_enabled
        boolean ai_auto_send
        jsonb ai_handover_keywords
        jsonb settings
        bigint created_by FK
        timestamptz created_at
        timestamptz updated_at
    }

    WORKSPACE_MEMBERS {
        bigint id PK
        bigint workspace_id FK
        bigint user_id FK
        text role
        text status
        bigint invited_by FK
        timestamptz invited_at
        timestamptz joined_at
        timestamptz created_at
        timestamptz updated_at
    }

    FAQS {
        bigint id PK
        bigint workspace_id FK
        varchar question
        text answer
        jsonb keywords
        jsonb tags
        varchar category
        text source
        integer match_count
        integer no_match_count
        timestamptz last_matched_at
        boolean is_active
        bigint created_by FK
        timestamptz created_at
        timestamptz updated_at
    }

    CHANNELS {
        bigint id PK
        bigint workspace_id FK
        varchar type
        varchar name
        varchar external_id
        text status
        boolean is_default
        jsonb config
        varchar last_error
        bigint connected_by FK
        timestamptz created_at
        timestamptz updated_at
    }

    SOCIAL_ACCOUNTS {
        bigint id PK
        bigint workspace_id FK
        varchar platform
        varchar external_id
        varchar name
        varchar avatar_url
        text encrypted_access_token
        timestamptz token_expires_at
        jsonb scopes
        text status
        bigint connected_by FK
        jsonb metadata
        timestamptz created_at
        timestamptz updated_at
    }

    CONVERSATIONS {
        bigint id PK
        bigint workspace_id FK
        bigint channel_id FK
        varchar external_id
        varchar contact_external_id
        varchar contact_name
        varchar contact_avatar_url
        varchar contact_email
        varchar contact_locale
        varchar subject
        text status
        text priority
        bigint assignee_id FK
        integer unread_count
        timestamptz last_message_at
        varchar last_message_preview
        text last_message_direction
        boolean ai_enabled
        boolean ai_handover
        varchar ai_handover_reason
        timestamptz ai_handover_at
        bigint ai_last_faq_id FK
        decimal ai_confidence
        text ai_summary
        jsonb ai_lead_tags
        boolean ai_resolved
        integer ai_message_count
        timestamptz first_response_at
        integer first_response_seconds
        timestamptz resolved_at
        jsonb tags
        jsonb metadata
        timestamptz created_at
        timestamptz updated_at
    }

    MESSAGES {
        bigint id PK
        bigint workspace_id FK
        bigint conversation_id FK
        bigint channel_id FK
        varchar external_id
        text direction
        text sender_type
        bigint sender_id FK
        varchar sender_name
        varchar sender_avatar_url
        text body
        jsonb attachments
        text status
        varchar error_message
        boolean is_ai_handover
        varchar intent
        timestamptz sent_at
        timestamptz delivered_at
        timestamptz read_at
        timestamptz edited_at
        jsonb metadata
        timestamptz created_at
        timestamptz updated_at
    }

    NOTES {
        bigint id PK
        bigint workspace_id FK
        bigint conversation_id FK
        bigint user_id FK
        text body
        jsonb mentions
        boolean pinned
        timestamptz created_at
        timestamptz updated_at
    }

    MESSAGE_FEEDBACK {
        bigint id PK
        bigint message_id FK
        bigint conversation_id FK
        bigint workspace_id FK
        bigint user_id FK
        text rating
        varchar comment
        timestamptz created_at
        timestamptz updated_at
    }

    UNANSWERED_QUESTIONS {
        bigint id PK
        bigint workspace_id FK
        varchar question
        bigint conversation_id FK
        bigint channel_id
        integer occurrences
        timestamptz first_asked_at
        timestamptz last_asked_at
    }

    SUBSCRIPTIONS {
        bigint id PK
        bigint workspace_id FK
        text plan
        text status
        text billing_period
        integer seats
        integer messages_used
        integer messages_limit
        integer ai_replies_used
        integer ai_replies_limit
        varchar stripe_customer_id
        varchar stripe_subscription_id
        varchar stripe_price_id
        timestamptz current_period_start
        timestamptz current_period_end
        boolean cancel_at_period_end
        timestamptz canceled_at
        timestamptz created_at
        timestamptz updated_at
    }

    API_KEYS {
        bigint id PK
        bigint workspace_id FK
        varchar name
        varchar key_prefix
        char key_hash UK
        jsonb scopes
        timestamptz last_used_at
        timestamptz expires_at
        timestamptz revoked_at
        bigint created_by FK
        timestamptz created_at
    }

    WEBHOOK_ENDPOINTS {
        bigint id PK
        bigint workspace_id FK
        varchar url
        jsonb events
        varchar signing_secret
        text status
        varchar description
        integer failure_count
        smallint last_status
        timestamptz last_attempt_at
        timestamptz last_success_at
        varchar disabled_reason
        timestamptz created_at
    }

    WEBHOOK_DELIVERIES {
        bigint id PK
        bigint endpoint_id FK
        bigint workspace_id FK
        varchar event
        jsonb payload
        bigint sequence
        text status
        timestamptz claimed_at
        smallint attempt
        smallint max_attempts
        timestamptz next_attempt_at
        smallint response_status
        varchar error
        integer duration_ms
        timestamptz created_at
        timestamptz delivered_at
    }

    VW_CONVERSATION_METRICS {
        bigint conversation_id PK
        bigint workspace_id
        varchar channel_type
        text status
        bigint assignee_id
        timestamptz created_at
        timestamptz last_message_at
        integer first_response_seconds
        boolean ai_handover
        boolean ai_resolved
        timestamptz resolved_at
        integer ai_message_count
        bigint inbound_messages
        bigint outbound_messages
    }
```

---

## 3. Functional Requirements

| ID | Requirement | Acceptance criteria |
|---|---|---|
| FR-01 | Account registration and login | A user can register with email/password or Google OAuth, receive access and refresh JWTs, and retrieve their profile. |
| FR-02 | Refresh-token rotation | Refreshing a token revokes the old token and issues a new access/refresh pair. |
| FR-03 | Workspace bootstrap | Registration creates a user, workspace, active owner membership and free subscription. |
| FR-04 | Membership management | Owners/admins can add, list, change roles and remove members; a member can join by slug/invite code. |
| FR-05 | Channel connection | Owners/admins can create, list, update and delete channels; secrets are stripped from public responses. |
| FR-06 | Channel adapters | Every built-in or plugin channel is normalised into one inbound message shape before persistence. |
| FR-07 | Webhook ingestion | Signed Meta webhooks are verified before database access and deduplicated by external id. |
| FR-08 | Unified inbox | Members can list, search and filter conversations by status, channel, assignee, unread state and cursor. |
| FR-09 | Conversation operations | Agents can assign, unassign, change status, mark read and toggle AI handover. |
| FR-10 | Messaging | Agents can send messages; delivery is persisted first with status `queued` and can be retried after failure. |
| FR-11 | Internal notes | Agents can create, edit and delete notes; notes are never delivered through adapters. |
| FR-12 | FAQ knowledge base | Admins can create, import, edit, archive and delete FAQs; search returns ranked results. |
| FR-13 | AI assistant | The assistant gates on quotas/settings, retrieves an FAQ, applies a confidence threshold and records gaps. |
| FR-14 | Unanswered questions | Repeated unanswered questions are deduplicated and can be resolved into a new FAQ. |
| FR-15 | Analytics | Overview, AI, FAQ, agent and export reports use workspace-scoped SQL over `vw_conversation_metrics`. |
| FR-16 | Billing | Plans and usage counters are enforced locally; Stripe checkout is optional. |
| FR-17 | Public API | Workspace-scoped API keys with explicit scopes provide `/api/v1` access. |
| FR-18 | Outbound webhooks | Signed, retryable, per-endpoint event deliveries are auditable in `webhook_deliveries`. |
| FR-19 | Website widget | A widget key and visitor id bootstrap a private conversation without a dashboard login. |
| FR-20 | Realtime updates | Socket.IO pushes workspace and conversation events to the dashboard. |
| FR-21 | Plugin systems | Channel adapters, AI providers/behaviours and API/webhook capabilities are loaded from contracts at boot. |

---

## 4. Non-Functional Requirements

| ID | Category | Requirement |
|---|---|---|
| NFR-01 | Security | No plaintext passwords, refresh tokens, API keys or webhook secrets in the database. |
| NFR-02 | Tenant isolation | Every workspace route requires JWT authentication, workspace membership and an explicit workspace context. |
| NFR-03 | Validation | zod validates bodies, params and queries at the route boundary. |
| NFR-04 | Errors | `AppError` plus a single error handler maps domain and PostgreSQL errors to stable response codes. |
| NFR-05 | Reliability | Delivery rows survive outages; retries use leases and exponential backoff. |
| NFR-06 | Auditability | `npm run routes` walks the live router stack and fails if a tenant route loses a guard. |
| NFR-07 | Performance | Common inbox, analytics and webhook queries are backed by indexes listed in `schema.sql`. |
| NFR-08 | Portability | Database access uses standard PostgreSQL SQL and the `pg` driver; no hosted backend dependency remains. |
| NFR-09 | Maintainability | Channel differences are isolated in adapters; AI retrieval is isolated in `faq.service.js`. |
| NFR-10 | Observability | Structured pino logs report DB latency, plugin loading, webhook worker state and startup warnings. |

---

## 5. External Interface Requirements

### 5.1 REST API

| Interface | Examples | Consumer |
|---|---|---|
| Authentication | `/api/auth/register`, `/login`, `/refresh`, `/me`, `/google`, `/logout` | Dashboard |
| Workspace | `/api/workspaces`, `/members`, `/invite`, `/join` | Dashboard |
| Channels | `/api/channels`, `/catalogue`, `/meta/oauth/start`, `/regenerate-widget-key` | Dashboard, Meta callbacks |
| Inbox | `/api/conversations`, `/stats`, `/:id/messages`, `/:id/notes` | Dashboard |
| FAQs | `/api/faqs`, `/search`, `/import`, `/unanswered` | Dashboard, AI service |
| Analytics | `/api/analytics/overview`, `/ai`, `/faqs`, `/agents`, `/export` | Dashboard |
| Billing | `/api/billing/plans`, `/checkout`, `/subscription` | Dashboard, Stripe webhook |
| Public API | `/api/api-keys`, `/api/v1/me`, `/api/v1/conversations` | Customer integrations |
| Widget | `/api/widget/config`, `/messages`, `/events` | Website widget |
| Webhooks | `/api/webhooks/:channelType`, `/api/webhooks/stripe` | Meta, Stripe |

### 5.2 Realtime interface

- Socket.IO is mounted on the same API server.
- Dashboard clients join workspace and conversation rooms after JWT authentication.
- `message:new` is emitted after a message is persisted.
- The widget polls instead of opening a socket.

### 5.3 Third-party interfaces

| System | Use | Required configuration |
|---|---|---|
| Google OAuth | Optional sign-in | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` |
| Meta Graph API | Page connection, webhook subscription, outbound sends | Meta app, `WEBHOOK_BASE_URL`, encrypted app credentials |
| Stripe | Optional checkout and subscription events | `STRIPE_SECRET_KEY`, price ids, webhook secret |
| OpenAI / Groq | Optional rewriting of retrieved FAQ answers | Provider API key and model |
| Customer webhook endpoint | Receives signed SocialHub events | URL, subscribed events, encrypted signing secret |

### 5.4 Webhook delivery contract

| Header | Meaning |
|---|---|
| `X-SocialHub-Event` | Event name, for example `message.created`. |
| `X-SocialHub-Delivery` | Delivery id, safe for consumer deduplication. |
| `X-SocialHub-Sequence` | Per-endpoint monotonic sequence. |
| `X-SocialHub-Timestamp` | Unix timestamp in seconds. |
| `X-SocialHub-Signature` | `sha256=<hex>` HMAC over `timestamp + "." + rawBody`. |

A 2xx response counts as delivered. Other statuses are retried with exponential backoff until `max_attempts` is reached.

---

## 6. Business Rules and Constraints

### 6.1 Business rules

| Rule | Description |
|---|---|
| Tenant boundary | A workspace owns channels, conversations, messages, notes, FAQs, subscriptions, API keys and webhook endpoints. |
| Role hierarchy | Owner has full control; admin manages operational settings; agent works the inbox. |
| Assignment | A conversation may be unassigned; only an agent or higher can claim or release it. |
| AI gating | The assistant stays silent when workspace/channel AI is disabled, quota is exhausted or confidence is below the threshold. |
| Handover | Once `ai_handover` is true, the AI remains silent for that conversation. |
| Notes isolation | Notes are internal and must never be sent through a channel adapter. |
| FAQ retrieval | The assistant answers only from active FAQs; unanswered questions are recorded for later knowledge-base work. |
| Message persistence | Outbound messages are stored before delivery attempts, so failures remain visible and retryable. |
| API key scope | An API key can only access its own workspace and the scopes granted to it. |
| Webhook security | Signing secrets are encrypted at rest and timestamps older than five minutes are rejected. |

### 6.2 Data integrity rules

| Rule | Constraint |
|---|---|
| One membership per user per workspace | `UNIQUE (workspace_members.workspace_id, workspace_members.user_id)` |
| One workspace slug | `UNIQUE (workspaces.slug)` |
| One subscription per workspace | `UNIQUE (subscriptions.workspace_id)` |
| One remote account per channel type | `UNIQUE (channels.type, channels.external_id)` |
| One conversation per external thread on a channel | `UNIQUE (conversations.channel_id, conversations.external_id)` |
| One webhook message deduplication key | `UNIQUE (messages.channel_id, messages.external_id)` |
| One rating per AI message | `UNIQUE (message_feedback.message_id)` |
| One unanswered question per workspace text | `UNIQUE (unanswered_questions.workspace_id, unanswered_questions.question)` |
| One signed webhook sequence per endpoint | `UNIQUE (webhook_deliveries.endpoint_id, webhook_deliveries.sequence)` |
| Logical-only relation | `unanswered_questions.channel_id` has no FK constraint; it is a logical reference to `channels.id`. |
| Derived view | `vw_conversation_metrics` is a view over `conversations` and `channels`, not a base table. |

All `created_by`, `connected_by`, `updated_by`, `assignee_id`, `sender_id`, `invited_by` and similar user references use `ON DELETE SET NULL`. Workspace-owned child rows generally use `ON DELETE CASCADE`. Refresh tokens use `ON DELETE CASCADE` from users.

### 6.3 Assumptions and dependencies

- PostgreSQL is reachable through `DATABASE_URL`.
- `JWT_SECRET` is at least 32 random characters.
- Google sign-in requires configured OAuth credentials.
- Live Meta sends require a public HTTPS `WEBHOOK_BASE_URL` and approved app permissions.
- Stripe, OpenAI and Groq are optional; offline FAQ answers work without them.
- The dashboard uses `VITE_API_URL` and `VITE_SOCKET_URL` to locate the backend.
- Destructive database reset is an explicit operator action, never part of a normal migration.

### 6.4 Verification

| Check | Command |
|---|---|
| Schema/function presence | `npm run db:check-schema` |
| Apply migrations | `npm run db:migrate` |
| Environment + DB health | `npm run check` |
| Dependency contract tests | `npm test` |
| Route/guard audit | `npm run routes` |
| Analytics queries | `npm run verify:analytics` |
| Public API + webhook checks | `npm run verify:api` |
| Frontend production build | `npm run build` from `frontend/` |
