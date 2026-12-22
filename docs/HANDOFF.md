# Engineering Handoff — HubSpot Signal-First Account Workspace

**Written:** 2026-07-07 · **For:** any coding agent/human continuing this work (Codex,
Claude, or other). Read this FIRST, then `PLANNING_INDEX.md`, then the plan file below.

## 1. What this project is

HubSpot `crm.record.tab` app: one credible, evidence-backed reason to contact an account
now + up to 3 people (V1, SHIPPED) — expanding into a signal-first account workspace
with Trigify buying-intent signals, buying groups, and a DRAFT-only outreach engine (V2,
fully specified, build not started except Stage A).

- **Monorepo:** pnpm. `apps/api` (Hono), `apps/hubspot-extension` (React,
  `@hubspot/ui-extensions` ONLY), `packages/{db,config,validators}` (Drizzle/Postgres).
- **Iron rules:** TDD mandatory (failing test first); tenant isolation everywhere
  (tenant_id + RLS via `hap_app` role); BYO keys encrypted per tenant; no silent CRM
  writes; DRAFT-only outreach (nothing ever auto-sends); derived signals NEVER asserted
  in copy; verify before claiming done. See `CLAUDE.md` + `AGENTS.md`.

## 2. Current state (2026-07-07)

### Shipped on main

- **Stage A (Trigify signal substrate) — PR #55, squash `76025af`:** `signals`/
  `company_signal_map`/`trigify_monitors` tables (migration 0011, RLS), TrigifyClient
  (free reads; confirm-guarded subscription create), ranking port (derived-alone = 0),
  normalize + company/person matching, poller + `/admin/trigify-poll` (mounted, live-
  verified 200), TrigifyStoreAdapter composed with Exa (`REAL_SIGNAL_PROVIDERS`),
  `extractDominantSignal` skips `copyAssertable === false`, real HubSpot fetchers
  (fixtures env-gated), spend-gated monitor manager (dry-run default, fail-closed
  budget), settings key entry (`signalProviders.trigify`), extension settings UI +
  8-state verification. Suite ~1191 tests green at ship time.
- Security audit PASSED (report-only; 3 LOW/INFO advisories). Live smoke: SHIP-WITH-NOTES.
- **Supabase advisor fix (PR #72, migration `0012_tenants_rls_and_rest_revoke`):** the
  `tenants` bootstrap table had no RLS (deliberate 0007 exclusion) and Supabase's default
  `anon`/`authenticated` PostgREST grants made it publicly readable/writable. 0012
  enables RLS on `tenants` (never FORCE — owner runs migrations/lifecycle) with
  `tenants_read_all` (SELECT, any granted role — tenant resolution, nonce sweeps, and
  uninstall flows read tenants BEFORE tenant context exists) + `tenants_app_role_write`
  (ALL, `hap_app` only), and revokes ALL `anon`/`authenticated` grants on every public
  table/sequence incl. default privileges. **Applied to production 2026-07-07 and
  verified live:** grants = 0 rows (was 77 each), anon-key REST probe → 401 "permission
  denied". Contract tests: `packages/db/src/schema/__tests__/tenants-rls.test.ts`;
  the RLS write-path suite grants `hap_app` membership to its test login role (models
  production posture). Suite 126 files / 1199 tests green.
- **PROD MIGRATION GOTCHA:** `packages/db/drizzle.config.ts` loads `.env.test.local`
  with `override: true`, so `DATABASE_URL=<prod> pnpm db:migrate` silently migrates the
  LOCAL docker DB and still prints success. To migrate prod: `mv .env.test.local /tmp/`,
  run the migrate, move it back, then VERIFY on prod (`drizzle.__drizzle_migrations`
  row count must grow).
- **Test infra:** local test DB required — `pnpm test:db:up` (docker compose postgres
  :5433 + migrations + `.env.test.local` scaffold); vitest globalSetup fail-fast
  preflight. NEVER weaken the `ALLOW_TEST_AUTH` guard in `packages/config/src/env.ts`.
- **Deploy:** Vercel project `hap-signal-workspace-staging` (the only one; serves
  https://hap.mandigital.dev), **Hobby plan** → daily Vercel cron + 6-hourly GitHub
  Actions `trigify-poll.yml` (repo secret `CRON_SECRET` is SET, workflow verified live).
- **main is push-protected** — every change lands via PR (docs changes included).

### HubSpot-only delivery — 2026-12-19 (read this before the older notes)

Branch `feature/hubspot-only-delivery`, built on `codex/chatprd-rounds-8-9-sync` (PR #77).
Decision and rules: PRD delta §2n. It replaces every Woodpecker item further down.

- Woodpecker is out of the code, settings, card and API docs. `no-woodpecker.test.ts` keeps it
  out of the code. The Woodpecker notes further down this file are history, not instructions.
- `POST /api/outreach/:companyId/sequence-enrollments` enrolls one approved person. Logic in
  `apps/api/src/services/outreach/enroll.ts`, copy rules in `sequence-copy.ts`, HubSpot calls
  in `apps/api/src/lib/hubspot-sequences.ts`. No screen calls it yet; that is the Outreach tab.
- Every attempt is a row in `outreach_sequence_enrollments`, saved before HubSpot is called:
  preparing → sending → enrolled, failed or unknown. `unknown` blocks the contact until HubSpot
  settles it: its active enrollment, the last sequence it keeps on the contact, or an hour
  without either. `unresolved` is final: that angle may have gone out, so it is never repeated.
  Read the header of `enroll.ts` before changing the order of its steps.
- Token refresh runs in its own transaction under a lock per account (`separately` in
  `tenant-tx.ts`). Two requests refreshing at once could disconnect the account before.
- Migration `0015` adds that table and drops the two campaign tables from `0013`, which only
  existed for Woodpecker. It stops if they hold rows. Not applied to production.
- Who is asking now comes only from HubSpot's signed query string. Before, a `portalId` or
  `userId` in a POST body won, which could have crossed tenants.
- Known gap, older than this work: the Trigify poll looks up companies by domain with a plain
  database pool (`poll-company-match-deps.ts`). Under production's restricted role that client
  cannot read the HubSpot token, so the lookup finds nothing. Fix it with the Signals tab.
- Companies with more than 100 contacts or activities now load (HubSpot's batch limit).
- It needs, per tenant: a `tenant_users` row with the rep's connected address, an enabled
  angle, and `outreach_config.settings.hubspotSequences` (schema in
  `packages/validators/src/outreach.ts`).
- New optional HubSpot scopes (`hubspot-scopes.ts` and `app-hsmeta.json`). Existing installs
  must reconnect once before they can send.
- `scripts/hubspot-sequence-check.ts` checks a real sequence (read only by default), creates
  the contact fields, and can enroll one test contact.
- Live test, 2026-12-21, portal 1969772: contact fields `hap_email_subject`, `hap_touch_1`,
  `hap_touch_2` (group "Account plan outreach"), templates "Account plan test 1" and "2", and
  private sequence 326992252 "Account plan app test (please ignore)" (email, then a reply one
  business day later). The check passes. The only enrollment tried was refused with
  `SequenceError.UNSUBSCRIBED`: nothing was sent. Copy was saved and read back first; the test
  contact's fields were emptied afterwards. **No email has gone out through the app yet**, so
  enrollment itself and paragraph breaks in a real email are unproven. Next: enroll a
  subscribed contact Romeo approves.
- HubSpot's refusal reasons are mapped to clear errors (`contact_unsubscribed`,
  `contact_cannot_receive_email`, `sender_inbox_not_connected`). Only `UNSUBSCRIBED` has been
  seen live; the other names come from HubSpot's help centre.
- **Production database is unreachable** since at least 2026-12-10 (`/admin/keep-alive` → 503
  `database_unreachable`; `/health` does not touch the database). It answered on 2026-09-07.
  Find the Supabase project and resume it, or create a new one and run all migrations.
- HubSpot ends v4 APIs on 2027-03-30 and v1–v3 in September 2027. `hubspot-client.ts` and
  `oauth.ts` still use them. New calls use `2026-09`.

### Branch implementation note — 2026-07-08

Branch `codex/chatprd-rounds-8-9-sync` adds the first backend + HubSpot UI-extension
wiring for round-16/17 items:

- Settings API/config now has encrypted provider-key slots for Apollo, HarvestAPI, and
  Woodpecker in addition to Exa, HubSpot enrichment, Trigify, and LLM settings.
- Record-tab card has compact People prospecting controls for no-people/empty states and a
  reuse-first Woodpecker campaign picker that asks the backend for existing campaigns before
  adding a person.
- Backend routes added:
  - `POST /api/people/:companyId/prospect/preview`
  - `POST /api/people/:companyId/prospect/accept`
  - `POST /api/outreach/:companyId/woodpecker/campaigns/suggestions`
  - `POST /api/outreach/:companyId/woodpecker/campaign-members`
- Mintlify docs scaffold lives under `docs/mintlify`, including install, legal links,
  provider-key operations, People prospecting API, and Woodpecker outreach API pages.
- Local verification on 2026-07-08: `pnpm lint`, `pnpm build`, and full `pnpm test`
  passed (133 files / 1225 tests).

Not yet live-verified: Apollo, HarvestAPI, and Woodpecker vendor calls need tenant provider
keys configured in Settings. HubSpot project upload is still blocked in this local worktree
until a real `hubspot.config.yml` / `hsprofile.<profile>.json` and CLI-authenticated account
are available. The Vercel backend root may return 404; the test surface is `/health` plus the
HubSpot `crm.record.tab` and app settings extension.

### Open items from Stage A

- ONE authorized live Trigify monitor subscribe (1 credit) still UNUSED — do it via the
  settings UI with a LinkedIn **person** profile (person-level signal types; a company
  page 400s). Test portal: **147062576**. Budget is fail-closed: set
  `provider_config.settings.creditBudget` first.
- Extension not yet uploaded to the portal (`hs project upload`).
- Duplicate ChatPRD QA docs (`f704414e`, `7aed1d8b`) — user deletes manually.

### V2: fully specified, not built

Plan: `.claude/tasks/trigify-signals-into-account-planning.md` — Stage B tasks 13–19c
(+17a-d, 14b, 14c, 15d). Feedback through round 17 plus the HubSpot recent-intent
correction, settings-interaction correction, and signal-cleanup/angle-credit correction
is recorded in the plan, delta, repo-local ChatPRD mirrors, and Magic Patterns. Rounds
16-17 still need cloud verification if the
ChatPRD MCP is reachable. Key decisions (details in plan/delta):

1. 8-tab UI: Overview / People / Buying Group / Signals / Outreach / Data Gaps / Plan /
   Context.
2. Buying Group = OrgChartHub-style org chart, AI-generated + fully editable (replace-
   person via CRM contact picker in BOTH views, placeholders, edits survive Regenerate);
   sync to HubSpot via associations-v4 labels (opt-in; native = Enterprise-only, no API).
   The role list/org chart must use the same real people count as the People tab; if
   People has 3 prospects, Buying Group cannot show 7 named role occupants.
3. Overview = one top executive summary + separate Why Now + Top Signals + **This
   Outreach** + Key People + **Blockers & Risks**. Top Signals stays above This Outreach;
   blockers complement the outreach summary instead of replacing it. No-open-deal records
   show account-development metrics instead of blank deal cards. No-data records show a
   configurable **Build this account workspace** state where the rep selects modules and
   sees output-based credit ranges before running.
4. Data Gaps tab = working queue for missing/stale CRM properties, enrichment/research
   outputs, and coverage inputs only. It replaces CRM Gap/Data Quality callouts in
   Signals. Do **not** show account/business states ("no open deal"), Woodpecker/provider
   setup, or credit-pool/rep-budget issues as Data Gaps; those are Overview/Settings
   blockers. Valid examples: missing LinkedIn URL, outdated title, too few prospected
   people, missing relevant procurement/legal contact, too few observed signals, missing
   company firmographics/domain/website/LinkedIn/industry. Actions can research, enrich,
   create HubSpot tasks, update CRM explicitly, or mark not needed. No silent CRM writes.
5. Plan tab = pure editable account plan; plan edits VISIBLY rebuild outreach.
6. Outreach tab = AI-ranked targets, per-person cadence, status machine
   Building→Draft→In review→Approved→Exported, approve-gate; REBUILD LOCKOUT (grayed +
   server rejects stale approve/export).
7. THREADING invariant: follow-ups always reply in first email's thread (Woodpecker
   subject:null steps 2+; QA hard-fails new subjects).
8. Exports: HubSpot TASKS = default (one task per touch w/ approved copy; API cannot
   inject copy into sequences — enrollment = {contactId,senderEmail,sequenceId} ONLY);
   sequences = template motions w/ mandatory disclaimer; Woodpecker = THE full-custom-
   copy channel (LinkedIn steps: PROFILE_VISIT/CONNECTION_REQUEST/DIRECT_MESSAGE/INMAIL)
   and is **campaign-reuse-first**: add people to an existing account/angle/signal
   campaign by default; do not create one Woodpecker campaign per person.
9. Angles: campaign-level (Interview/Feedback/Event×3/Direct + prompt-to-angle w/
   research); GOVERNANCE: create/edit in Settings behind superadmin, per-angle
   enabled-for-reps, server-side enforcement; QA hard-fails angle violations.
10. Warm intro: manual mutual connections (min 3; each REQUIRES name + validated
   LinkedIn URL), enrich (HubSpot/Apollo/research), score/rank, editable DM,
   "Open in LinkedIn + copy message" (compose deep link works; BODY PREFILL IMPOSSIBLE
   → clipboard). CTD.ai = optional V2.5 warm-path provider. Warm-paths chips in UI.
11. Credits & tiers (round 6, numbers gated on pricing research): managed-keys vs BYO on
   one credit-metering system (`credit_ledger`); Free trial 100 credits / Pro from
   $99/mo (we manage keys EXCEPT Woodpecker) / Enterprise (BYO + custom + full-service).
   Apollo PROMOTED to the prospecting/enrichment provider. Reps can generate full account
   workspace outputs ad hoc from a company record if tenant credits and their personal
   daily/weekly/monthly caps allow it; every credit CTA shows projected range + rep
   remaining + tenant remaining. Clicking generate does not debit; debits happen only for saved outputs or
   usable returned data. HubSpot-source reads/fixes cost 0 credits.
   Open decision: show underlying API sources on managed tier (recommend yes).
   9b. Settings IA (round 7): native HubSpot app settings page (new-platform settings
   component) replaces the hosted settings app (now fallback); superadmin/admin-only
   w/ server-side role checks; provider taxonomy Signals/Research/People(Apollo+
   Harvest)/Delivery(Woodpecker BYO always)/AI; BYO key fields only on Enterprise
   plans; no manual monitor form (card-contextual only).
   9c. Round 8 (2026-07-07): Overview tab =
   summary hub (Tracking/monitors, ranked Top signals across ALL sources incl. Apollo,
   buying-group coverage, outreach+warm-paths status, plan one-liner — all deep-linked);
   signals ranked hottest-first w/ heat/tier indicator + broader Trigify signal variety;
   Sales-Hub-Enterprise note DELETED from Buying Group; **multi-stakeholder outreach
   must cross-reference colleagues' outreach** (engine coordinates roster-wide,
   "Cross-ref" chips per step, QA hard-fails missing/fabricated/out-of-order
   references); settings: shared Toggle component fixed (knob escaped pill when ON);
   notification/property-write controls were later removed from active V2; pricing
   CONFIRMED Pro 500 credits/mo + never-expiring top-ups, per-contact pricing logic in
   `planning/chatprd/PRICING_AND_PACKAGING.md`. Delta §2d is the canonical record.
   9d. Round 9 (2026-07-07): **Team & access RBAC** — the portal's users are fetched from
   HubSpot's user endpoints (Owners API `/crm/v3/owners` and/or User Provisioning
   `/settings/v3/users`; docs-check + scope pinned by the round-9 research, see plan
   task 15c); superadmin assigns app role (superadmin>admin>rep) + toggles app access
   per user + sets a **per-rep monthly credit budget** (enforced at debit time,
   fail-closed). New **Usage & logs** settings tab (admin-only): per-rep usage rollup +
   filterable activity/audit log (who/action/target/credits/result). New tables
   `tenant_users` + `usage_events` (tenant-scoped RLS). **Credit sizing re-examined**
   (`planning/chatprd/CREDIT_ECONOMICS_AND_SIZING.md`): 500/mo margin is safe, but the
   real constraint is recurring monitor credits; 500 stays PROVISIONAL pending
   real-usage data from the logs; open decision = decouple monitors from the credit
   pool. Delta §2e is canonical. Permissions model = §"App roles & permissions" below.
   9e. Round 10 (2026-07-07): **Woodpecker campaign reuse** — the Outreach UI/Magic
   Patterns wireframe must prompt before creating campaigns. On Woodpecker export/add
   person, suggest existing campaigns by account + angle + signal/channel (pitch/direct
   can use Angle + Signal); primary CTA = Add to selected campaign, secondary =
   Create new campaign, with View all campaigns search/filter. Personalization happens
   through snippets/custom fields and per-prospect copy, not separate campaigns/sequences.
   9f. Round 11 (2026-07-07): **Overview/Data Gaps/first-run credits** — Overview has one
   top executive summary, a separate Why Now callout, Top Signals above This Outreach,
   and Blockers & Risks without deleting the outreach mini-summary; Data Gaps is a new
   tab between Outreach and Plan/Context; no-deal and no-data company records have
   explicit wireframes; reps can generate a full account plan ad hoc with projected
   credits and remaining daily/weekly/monthly caps shown before debit. Delta §2g is canonical.
   9g. Round 12 (2026-07-07): **Data Gap property discipline** — Data Gaps must only
   suggest missing/stale properties or coverage inputs that improve plan context.
   Required contact fields: City, Country, Country Code, Employment Role, Employment
   Seniority, Employment Sub Role, First Name, Job Title, Last Name, LinkedIn URL,
   State/Region, State/Region Code. Required company fields: Annual revenue, City,
   Company domain name, Company keywords, Company name, Country/Region, Country/Region
   Code, Description, Employee range, Industry, LinkedIn company page, Number of
   employees, Phone number, Revenue range, State/Region, State/Region Code, Street
   Address, Web Technologies, Website URL, Year founded. Optional company fields: Total
   Money Raised, X account handle. Use the "Hubspot Company Enrichment Taxonomy" Google
   Sheet for revenue ranges, employee ranges, industries, keywords, and web technologies.
   9h. Round 13 (2026-07-07): **Configurable generation + HubSpot signals** — no-data
   first run is a module picker, not one full-plan bundle. Account research lives in
   Context and is low-cost; buying-group regenerate is low-cost; people
   prospecting/enrichment is the main output-based spend. Buying Group supports empty/
   manual build states and multiple flexible role slots while preserving the real-people
   count invariant. Sync to HubSpot is explicit only and uses sync/write copy/icons.
   People cards show required contact fields. Signals filter by company/contact level and
   type, show timestamps/provenance/CRM engagement summaries, remove Copy Link, and treat
   Apollo enrichment as a data event unless paired with observable buying intent.
   HubSpot's built-in company property **Recent Intent Signals** is the default zero-credit
   HubSpot intent read path for companies that HubSpot is tracking; if HubSpot is not
   tracking the company, show a tracking-required state instead of interpreting the empty
   property as no intent. Settings adds superadmin custom HubSpot signal rules from fetched
   properties, lists/memberships, behavioral event definitions, and record-created events;
   these render as HubSpot-source 0-credit signals with expiration/lookback.
   9i. Round 14 (2026-07-08): **Settings interactions + API-backed admin UX** — Settings
   starts with a Settings Overview, then Plan & Billing, Team Budgets, Providers, Themes,
   HubSpot Signals, and Outreach Angles. No horizontal settings-tab scrollbar.
   **New Rule** must open a form and create a HubSpot signal rule through the settings
   API/serverless path; **Buy Top-Up Credits** must open package selection and create a
   checkout session. Themes are tenant-scoped and token-driven. Team Budgets edits
   daily/weekly/monthly caps per rep and the debit path enforces every configured window.
   Free trial = 100 credits. Enterprise/custom BYOA states must be specified and enforced
   server-side. Outreach Angles has a full admin editor for any angle and server-side
   enforcement.
   9j. Round 15 (2026-07-08): **Scenario separation + corrected HubSpot signals** — the
   active Magic artifact is one coherent Pro managed / populated account design. No-data,
   no-deal, Trial, and Enterprise/BYOA are separate prototype flows/artifacts or named
   specs, not scenario switchers inside the active UI. Notifications/webhooks are removed
   from active Settings and V2 scope. HubSpot signal rules are event-based only:
   Property Changed (object, property, operator, value), List Membership Changed (fetched
   list + membership event), Behavioral Event Occurred (fetched event definition/property
   + condition), and Record Created (object created). No workflow/webhook/custom-code
   choices, no invented signal-strength field, no internal property keys or production
   implementation copy in UI.
   9k. Round 16 (2026-07-08): **People prospecting filters aligned to Apollo/Harvest** —
   Prospect more lives only in People. The modal has grouped filters for provider route,
   role/title, location, contact data, company fit, Harvest lead search, and LinkedIn
   evidence. Apollo = structured people search and contact enrichment/reveal; HarvestAPI =
   LinkedIn lead search/profile/post evidence. Preview/dedupe is 0 app credits; debit only
   accepted usable contacts. Provider/key/rate-limit/vendor billing blockers are Settings
   blockers, not Data Gaps. Buying Group has only mapping/Open People flows.
   9l. Round 17 (2026-07-08): **Signal cleanup + angle rebuild credits** — Signal tab
   explanatory cards/data-event panels/generic evidence footers are removed; heat badges
   render one line (`A/88`); changing a campaign angle after drafts exist regenerates
   copy/QA and debits included people x 8 credits by the current table.
12. Mintlify docs task 19b (repo `romeoman/mintlify-docs`, `mint` CLI, deploy on push).

**App roles & permissions (round 9):** three app roles layered on HubSpot's own perms —
**superadmin** (billing, provider keys, angle governance, roles + per-rep budgets, view
logs), **admin** (settings + logs; no billing/roles), **rep** (workspace use; own usage
visible; no settings). All role/budget/log routes enforce the role SERVER-SIDE, tenant-
scoped by RLS; the HubSpot user roster requires the users-read scope and degrades to an
empty state if not granted. App scopes ≠ installer day-to-day visibility (CLAUDE.md rule).

**OpenClaw engine port:** track its CURRENT state — commits `177929a` (breakup retired,
LinkedIn frameworks/steps) + F-series (15-key slot contract, signal_json contact
identity, constant-time Woodpecker webhook compare).

## 3. External surfaces & registries

- **ChatPRD** (source-of-truth PRDs, project "Account Planning in HubSpot"):
  https://app.chatprd.ai/drive/projects/1775585518010-account-planning-in-hubspot —
  **ROUNDS 8-15 SYNCED 2026-07-08** via direct authenticated ChatPRD MCP after the
  Codex `mcp login chatprd` flow. **ROUNDS 16-17 LOCAL MIRROR ADDED 2026-07-08**;
  verify/sync the new markers in ChatPRD cloud if absent. Existing docs were updated with
  round markers including
  `ChatPRD sync addendum — round 11 overview/data gaps/ad hoc credits — 2026-07-07`
  `ChatPRD sync correction — round 11 single executive summary and This Outreach — 2026-07-07`,
  `ChatPRD sync addendum — round 12 data-gap property discipline — 2026-07-07`,
  `ChatPRD sync addendum — round 13 configurable generation and HubSpot signals — 2026-07-07`,
  `ChatPRD sync correction — round 13 HubSpot recent intent property — 2026-07-07`,
  `ChatPRD sync addendum — round 14 settings interactions and API-backed admin UX — 2026-07-08`,
  `ChatPRD sync addendum — round 15 scenario-separated prototypes and corrected HubSpot signal rules — 2026-07-08`, and
  the local markers
  `ChatPRD sync addendum — round 16 Apollo/Harvest prospecting filters — 2026-07-08` and
  `ChatPRD sync correction — round 17 signal cleanup and angle rebuild credits — 2026-07-08`;
  Pricing was refreshed from
  `planning/chatprd/PRICING_AND_PACKAGING.md`; the NEW "Credit Economics & Sizing"
  doc was created as `faa0a41d-407b-4fe9-83b9-e7a6845a2a86`. The earlier 2026-07-06
  export-settings/Mintlify pending re-sync was also resolved in Database, Technical
  Design, and Repo Draft & Execution Checklist.
  Remaining ChatPRD cleanup is UI-only: move root-level docs into the project if still
  needed and archive duplicate QA docs (`f704414e`, `7aed1d8b`). MCP: `chatprd` (HTTP,
  OAuth, can flap across restarts — retry once, then re-auth with `codex mcp login
  chatprd` if needed).

### ChatPRD sync — RESOLVED (rounds 8-15); ROUNDS 16-17 LOCAL MIRROR

**Status:** rounds 8-15 are now in the ChatPRD cloud docs. Verification readbacks on
2026-07-08 found the sync markers in each changed document, plus Pricing/Credit checks
for Free trial 100 credits, output-based account generation, top-up checkout, and
daily/weekly/monthly rep caps. Rounds 16-17 are recorded repo-locally and in Magic
Patterns; sync/verify their markers in ChatPRD cloud if the MCP surface is available.

**ChatPRD project:** https://app.chatprd.ai/drive/projects/1775585518010-account-planning-in-hubspot

**Repo source → ChatPRD target mapping (all paths relative to repo root):**

| Repo source (canonical)                                             | Round | ChatPRD target doc (UUID)                                      |
| ------------------------------------------------------------------- | ----- | -------------------------------------------------------------- |
| `planning/chatprd/V2_OUTREACH_EXPANSION_PRD_DELTA.md` §2d           | 8     | "Specs for the AI prototype" + "Feature Implementation Spec"   |
| `planning/chatprd/V2_OUTREACH_EXPANSION_PRD_DELTA.md` §2e           | 9     | "Security & Permission Gates" + "Technical Design Document"    |
| `planning/chatprd/V2_OUTREACH_EXPANSION_PRD_DELTA.md` §2f           | 10    | Prototype/feature/technical/database/QA/handoff docs            |
| `planning/chatprd/V2_OUTREACH_EXPANSION_PRD_DELTA.md` §2g           | 11    | Prototype/product/feature/technical/database/pricing/QA/handoff |
| `planning/chatprd/V2_OUTREACH_EXPANSION_PRD_DELTA.md` §2h           | 12    | Prototype/product/feature/technical/database/QA/handoff         |
| `planning/chatprd/V2_OUTREACH_EXPANSION_PRD_DELTA.md` §2i           | 13    | Prototype/product/feature/technical/database/pricing/credit/QA/handoff |
| `planning/chatprd/V2_OUTREACH_EXPANSION_PRD_DELTA.md` §2j           | 14    | Prototype/product/feature/technical/database/pricing/credit/QA/handoff |
| `planning/chatprd/V2_OUTREACH_EXPANSION_PRD_DELTA.md` §2k           | 15    | Prototype/product/feature/technical/database/pricing/credit/QA/handoff |
| `planning/chatprd/V2_OUTREACH_EXPANSION_PRD_DELTA.md` §2l           | 16    | Prototype/product/feature/technical/database/pricing/credit/QA/handoff |
| `planning/chatprd/V2_OUTREACH_EXPANSION_PRD_DELTA.md` §2m           | 17    | Prototype/product/feature/technical/database/pricing/credit/QA/handoff |
| `planning/chatprd/PRICING_AND_PACKAGING.md` (per-contact + top-ups) | 8/9   | "Pricing & Packaging" (`0b2aae63-a4de-4ebe-bf13-41124843cf2b`) |
| `planning/chatprd/CREDIT_ECONOMICS_AND_SIZING.md` (NEW doc)         | 9     | "Credit Economics & Sizing" (`faa0a41d-407b-4fe9-83b9-e7a6845a2a86`) |
| `tenant_users` + `usage_events` schema (delta §2e / plan task 15c)  | 9     | "Database Schema Design" (`8554b95a-...`)                      |
| `account_data_gaps` + `account_generation_runs` schema (delta §2g/§2h) | 11-12 | "Database Schema Design" (`8554b95a-...`)                      |
| `docs/HANDOFF.md` (this file)                                       | 8-15  | "Engineering Handoff" (`b018a084-a75c-4d27-89ae-91db4f4be454`) |

**Other repo paths a syncing agent needs:**

- Execution plan (all rounds, tasks 13–19c incl. 15c RBAC): `.claude/tasks/trigify-signals-into-account-planning.md`
- Round-by-round delta (§2a–§2m, synced through round 15; rounds 16-17 local mirror): `planning/chatprd/V2_OUTREACH_EXPANSION_PRD_DELTA.md`
- Planning index (resolves any moved paths): `PLANNING_INDEX.md`

**Remaining ChatPRD UI-only cleanup:** root-level docs — "Pricing & Packaging"
(`0b2aae63-...`), "Engineering Handoff" (`b018a084-...`), and possibly "Credit Economics
& Sizing" (`faa0a41d-...`) — should be moved into the project if still in the drive root;
duplicate QA docs (`f704414e`, `7aed1d8b`) should be archived/deleted. These are UI
actions in ChatPRD, not MCP calls.

- **Magic Patterns** (canonical clickable UI): editor `xmdzva7bxdn4ubmtrbvs35`, active
  artifact `cabc6dbd-2310-4332-bd37-e34d5e134a0f` (round 17 Signal cleanup and
  campaign-angle rebuild credits, round 16 Apollo/Harvest People prospecting filters,
  round 15 scenario separation, Notification/webhook removal,
  corrected event-based HubSpot signal-rule builder,
  Settings Overview, working New Rule/top-up CTAs, Themes, Team Budgets daily/weekly/
  monthly caps, and extensive Outreach Angles editor; built on round 13 configurable generation,
  output-based credits, flexible buying-group roles, real signal filters, and HubSpot
  recent-intent/default signal-rule settings; built on v17 round-12 property-only Data Gaps, v16 round-11
  Overview layout fix, v15 blocked-budget toggle, v14
  Data Gaps/no-data empty state, v13 Woodpecker reuse-first modal, v11 round-9 Team
  & access + Usage & logs settings tabs, and v9/v10 round-8 Overview hub/ranked
  signals/cross-ref outreach/toggle cleanup) —
  the editor is collaborative, so always call `get_artifact` for the CURRENT active
  artifact instead of trusting a cached ID. `v2/*` files; `v2/AppV2.tsx` switches
  between the workspace view (8 tabs) and the settings view (header settings button →
  `AppSettingsChromeV2`, back link returns). **COMPLETE — published through round 17
  (2026-07-08):** all 8 workspace tabs incl. Data Gaps; Overview has one top Executive
  Summary, separate Why Now, Top Signals above This Outreach, Blockers & Risks,
  and account/settings/budget
  blockers kept out of Data Gaps; DataGapsTab now only shows missing/stale CRM
  properties, enrichment/research outputs, signal coverage, or prospect coverage;
  PeopleTab has a Prospect more modal with grouped filters aligned to Apollo People
  Search/Enrichment and HarvestAPI LinkedIn Lead/Profile/Post APIs, provider route,
  request preview, HubSpot dedupe, output-based accepted-contact credits, and one-line
  CTA buttons;
  BuyingGroupTab uses the same 3 real People-tab contacts and shows unfilled roles as
  gaps instead of inventing extra people; OutreachTab keeps angle picker read-only for
  reps, warm intro w/ required LinkedIn URLs, rebuild lockout, three-way export, thread
  badges, signal chips, and Woodpecker reuse-first campaign selection; and the
  app-settings page inside accurate Connected-Apps chrome
  (AppSettingsChromeV2) with internal tabs Settings Overview | Plan & Billing | Team
  Budgets | Providers | Themes | HubSpot Signals | Outreach Angles. No-data/no-deal/Trial/
  Enterprise/BYOA variants live as separate flows/specs, not in-product scenario controls.
  In-CRM surfaces TRANSLATE to
  `@hubspot/ui-extensions`; the settings page is a native app settings component
  (src/app/settings/), NOT a hosted web app (that's fallback only).
- **OpenClaw sources** (read-only reference, OrbStack VM): user says
  `/home/romeoman/openclaw-infra/...` = macOS
  `/Users/romeoman/OrbStack/openclaw-vm/home/romeoman/openclaw-infra/...`.
  Key: `outreach-engine/` (envelope pipeline, signal ranking, trigify client/monitors,
  Apollo in `signals_source.py`), `runtime-workspace/live/skills/` (outreach-command /
  cadence-strategist / copywriter / copy-qa / apollo-api / woodpecker / trigify).
- **Trigify account:** MAX tier, 30-day lookback, key in the VM's `openclaw-infra/.env`
  (`TRIGIFY_API_KEY`) — reads free, ONLY subscription-create spends (confirm-gated).

## 4. The working loop (user's standing rule)

EVERY decision syncs to ALL THREE surfaces in the same session: ChatPRD docs + Magic
Patterns design + repo plan/delta (via small squash-merged PRs — main is protected).
If a surface is unreachable, record a PENDING block in the delta header and clear it
when back. History of this loop: PRs #57–#65.

## 5. Where to resume

1. Finish any in-flight design/ChatPRD syncs (check delta header for PENDING blocks).
2. Pricing research → finalize the "Pricing & Packaging" ChatPRD doc numbers.
3. Stage B build: run `/team-build .claude/tasks/trigify-signals-into-account-planning.md`
   equivalent — dependency order in the plan (Stage B: 13 → 14/14b/15 → 16/17/17a-d →
   18/19/19b → validate). TDD per task, worktree `.worktrees/`, PR per stage.
4. Live smoke leftovers from §2 above.

## 6. Secrets & env inventory (NAMES only — never commit values)

`CRON_SECRET` (Vercel project env + GitHub Actions repo secret — both set),
`DATABASE_URL` (Supabase pooler prod / local :5433 test via `.env.test.local`),
`HUBSPOT_CLIENT_SECRET`, `ROOT_KEK` (repo-root `.env`), tenant provider keys live
encrypted in `provider_config` (AES-256-GCM, decrypt at point of use only),
`TRIGIFY_API_KEY` (VM `.env`, user's own account), `HUBSPOT_TEST_PORTAL_ID=147062576`.
