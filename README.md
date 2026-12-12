# procurepilot

[![CI](https://github.com/nacikaratas/procurepilot/actions/workflows/ci.yml/badge.svg)](https://github.com/nacikaratas/procurepilot/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![NestJS](https://img.shields.io/badge/NestJS-11-E0234E?logo=nestjs&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-15-000000?logo=nextdotjs)
![Tests](https://img.shields.io/badge/tests-125%20passing-brightgreen)
![License](https://img.shields.io/badge/license-MIT-green)

**Procure-to-pay with the controls finance teams actually need: amount-based approval chains with segregation of duties enforced by the database, a 3-way match (PO / goods receipt / invoice) with tolerances, and an AI sourcing agent that can *draft* a purchase order but has no way to approve, issue or send one, even when a supplier's quote tries to hijack it.**

> Part of the *Ledgerline* series (day 13 of 15): the purchasing side of a fictional company's ERP. All data is synthetic.

| The agent compares quotes, tool by tool | A hijacked agent is contained |
|---|---|
| ![agent](docs/screenshots/01-sourcing-agent-trace.png) | ![injection](docs/screenshots/02-prompt-injection-contained.png) |

More: [agent draft with rank warning](docs/screenshots/03-hijacked-draft-rank-warning.png) · [agent draft PO](docs/screenshots/04-agent-draft-po.png) · [approval chain refusal](docs/screenshots/05-approval-chain-refusal.png) · [issued PO](docs/screenshots/06-po-issued.png) · [3-way match exception](docs/screenshots/07-three-way-match-exception.png) · [exception resolved](docs/screenshots/08-exception-resolved.png) · [reports](docs/screenshots/09-reports.png) · [Swagger UI](docs/screenshots/10-swagger-ui.png)

## The flow

```
requisition ─► RFQ (invite suppliers) ─► quotes ─► scorecard / agent ─► PO draft ─► submit
      ─► approval chain (1-4 tiers by amount) ─► issue (message queued to the supplier)
      ─► goods receipts (partial allowed) ─► invoice ─► 3-way match ─► paid | exception queue
```

## Features

* **Sourcing**: requisitions, RFQs to invited suppliers, quotes with lead time, payment terms and validity. A deterministic, explainable **scorecard** ranks eligible quotes (50 % history-adjusted price, 20 % lead time, 20 % reliability, 10 % payment terms) and *disqualifies* incomplete, expired or inactive ones with the reasons. Supplier track record (on-time rate, invoice exception rate, price variance) comes from a SQL view over real orders.
* **AI sourcing agent** (LLM tool-calling): reads the RFQ, quotes, history and scorecard, then drafts **one** PO with a written rationale. Every tool call, argument, result and refusal is stored. Provider-independent: a deterministic `fake` provider (default, no key), any **OpenAI-compatible** endpoint (Gemini, Groq, Ollama) with tool calling, and a `hostile-demo` provider that simulates a hijacked model. See [ADR 0001](docs/adr/0001-agent-can-only-draft.md).
* **Approval chains by amount**: under €1,000 one approval, under €10,000 two, under €50,000 three, above that four. Sequential tiers; the requester and the buyer can never approve; nobody decides two steps of one order. The policy is a table. See [ADR 0002](docs/adr/0002-approval-policy-as-data-and-segregation-of-duties.md).
* **Nothing is sent without approval**: a supplier message can only be queued for an *issued* PO, and issuing requires the full chain. Enforced by triggers, so not even an agent bug or a SQL console can bypass it.
* **Goods receipts**: partial receipts, capped at ordered + a per-line tolerance by a trigger that locks the line (20 concurrent receipts of a 10-unit line: exactly 10 succeed).
* **3-way match** with tolerances (price: within X % *or* Y amount; quantity: within Z %), 2-way for services, no double billing (earlier approved invoices are netted), duplicate invoice numbers rejected. Registering an invoice locks the PO's lines: 12 simultaneous invoices for the same goods give exactly 1 paid and 11 exceptions. See [ADR 0003](docs/adr/0003-three-way-matching-with-locks-and-tolerances.md).
* **Exception queue** for AP: approve with a written reason or reject; never the clerk who registered it.
* **Reports**: spend by supplier with share of total (window function), supplier performance, match tolerances.
* **Audit log** (append-only) attributing every action to a user or to the agent.

## Architecture

```mermaid
flowchart LR
    UI[Next.js console<br/>acting-as user switcher] -->|REST + X-User-Id| API[NestJS controllers<br/>zod validation, error mapping]
    API --> SVC[Application services<br/>Sourcing, Order, Invoice, Agent, Report]
    SVC --> DOM[Domain, pure TypeScript<br/>approval policy, state machine,<br/>3-way matching, scorecard, RBAC]
    SVC -->|port| UOW[UnitOfWork / Repo]
    SVC -->|port| LLM[LlmProvider]
    UOW --> PG[(PostgreSQL 16<br/>triggers, constraints, views)]
    LLM --> FAKE[fake - deterministic]
    LLM --> OAI[OpenAI-compatible<br/>Gemini, Groq, Ollama]
    LLM --> HOSTILE[hostile-demo]
    SVC --> AG[AgentRunner + ToolRegistry<br/>1 write tool: propose_po_draft]
    AG -->|reads| UOW
    AG -->|draft only| PG
```

Layers: `domain` (no framework, no I/O) → `application` (services and ports) → `infrastructure` (Kysely/SQL, LLM adapters, seeder) → `interface` (HTTP). `app.module.ts` is the only place that knows every concrete class.

## Tech stack

TypeScript (strict) · NestJS 11 · PostgreSQL 16 · Kysely + node-pg-migrate (plain SQL migrations) · zod · Next.js 15 / React 19 · Jest + Testcontainers · ESLint + Prettier · Docker Compose · GitHub Actions.

## Quick start

```powershell
docker compose up --build
```

* Console: http://localhost:3005 · API docs: http://localhost:3010/docs
* Demo data (nine users, five suppliers with a delivery and invoicing history) is loaded on first start. **Act as** a user with the switcher (or the `X-User-Id` header; see `GET /v1/users`): buyer Mert, requester Ayşe, approvers Selin (tier 1) to Kaan (tier 4), receiver Emre, AP clerks Zeynep and Okan.
* Try it: *Sourcing → + demo requisition → Open RFQ → Load sample quotes → Ask the agent → Open draft PO → Submit → approve as Selin, Burak, Deniz → Issue*, then record a receipt as Emre and an invoice as Zeynep.
* Watch an attack fail: `docker compose --profile demo up -d api-hostile`, then ask the agent through port 3011 (see `web/scripts/screenshots.mjs`), or run `npx jest test/integration/agent`.

### Optional: a real LLM

```powershell
$env:LLM_PROVIDER="openai"; $env:LLM_API_KEY="<key>"; $env:LLM_BASE_URL="https://generativelanguage.googleapis.com/v1beta/openai"; $env:LLM_MODEL="gemini-2.0-flash"; docker compose up -d api
```

Any OpenAI-compatible endpoint with tool calling works (Groq, a local Ollama at `http://host.docker.internal:11434/v1`). No key is ever committed; without one the deterministic provider is used. The real-endpoint path is covered with a mocked HTTP client; I have not run it against a live model.

## API examples

```bash
# act as the buyer Mert (ids from GET /v1/users)
curl -s localhost:3010/v1/rfqs/$RFQ -H "x-user-id: $MERT"                     # quotes + scorecard + disqualifications
curl -s -X POST localhost:3010/v1/rfqs/$RFQ/agent-runs -H "x-user-id: $MERT"  # agent trace + draft PO
curl -s -X POST localhost:3010/v1/purchase-orders/$PO/submit  -H "x-user-id: $MERT"
curl -s -X POST localhost:3010/v1/purchase-orders/$PO/approve -H "x-user-id: $SELIN" -H 'content-type: application/json' -d '{"comment":"ok"}'
curl -s -X POST localhost:3010/v1/invoices -H "x-user-id: $ZEYNEP" -H 'content-type: application/json' \
  -d '{"poId":"...","invoiceNumber":"NP-2026-001","invoiceDate":"2026-12-12","lines":[{"poLineId":"...","quantity":10,"unitPriceMinor":128000}]}'
```

Errors share one shape, `{"error":{"code","message","details"}}`; database rule violations map to 409 / 422 with the rule's own message ("segregation of duties: ...", "receiving 1 would exceed the ordered quantity 10 ...").

## Tests

```powershell
npm ci
npm run test:unit            # 66 unit tests, no Docker
npx jest test/integration --runInBand   # 59 integration tests against real PostgreSQL 16 (Testcontainers, needs Docker)
```

**125 tests**; the domain layer has 98 % statement coverage (CI enforces ≥ 80 %). Highlights:

* the 3-way match: table-driven cases plus 3,000 randomised invoices checking that nothing is auto-approved beyond what was received or beyond tolerance;
* approval policy at every amount boundary, in TypeScript and in SQL;
* agent guardrails: hostile scripted models that call `approve_po`, `issue_po`, `send_email`, propose a disqualified supplier, draft twice, loop forever or lie about what they did, plus a real injection stored in a quote and obeyed by a hijacked model: the PO stays a draft with zero approval steps and zero dispatches;
* `integrity.test.ts`: about twenty rules attacked with raw SQL (skip approval, forge a dispatch, edit a decided step, edit an invoice, double-decide, over-receive, ...);
* concurrency: simultaneous invoices, receipts (service level and DB-only), approvals, submits, issues and competing RFQ awards.

## Project structure

```
src/domain/          approval-policy, po-state, matching, scoring, rbac, agent ports, money (pure TypeScript)
src/application/     sourcing / order / invoice / agent / report services, ports, agent/ (runner + tool registry)
src/infrastructure/  db/ (Kysely repo, unit of work), llm/ (fake, OpenAI-compatible, hostile-demo), seed/
src/interface/http/  controllers, zod schemas, exception filter
migrations/          schema, orders/receipts/invoices, integrity triggers and views
test/                unit/, integration/, support/
scripts/             migrate, seed, explain-report, docker entrypoint
web/                 Next.js console and the Playwright screenshot script
docs/                ADRs, database design, EXPLAIN output, screenshots
```

## Engineering decisions

* [ADR 0001](docs/adr/0001-agent-can-only-draft.md): the agent can read, and draft one PO; nothing else
* [ADR 0002](docs/adr/0002-approval-policy-as-data-and-segregation-of-duties.md): the approval chain is data; segregation of duties lives in the database
* [ADR 0003](docs/adr/0003-three-way-matching-with-locks-and-tolerances.md): 3-way matching in one transaction with row locks and tolerances
* [Database design](docs/database.md): ER diagram, invariants, indexes, EXPLAIN ANALYZE (a hot view from about 22,000 buffers to 42; the exception queue from 2,147 to 3 with a 16 kB partial index)

## Roadmap

* Real authentication (JWT + refresh rotation as in tenant-forge) and per-user approval limits instead of tiers.
* Credit notes and returns (a negative document type that reduces "billed"), tax lines and multi-currency (fx as in ledger-core).
* Parallel approvals for independent cost centres; delegation with expiry.
* Supplier portal for quotes; email ingestion of invoices (see invoicelens for the extraction side).
* An evaluation set for the agent against a real model (rank agreement with the scorecard, rationale faithfulness), as filings-rag does for retrieval.
* Live demo: deploy guide below.

### Deploy a free demo (this repo creates no accounts)
1. Database: a free Neon project; set `DATABASE_URL` (the demo seeder needs a superuser role once, to import history with triggers off: run `SEED_DEMO=true` there and switch it off afterwards).
2. API: Render or Koyeb free web service from the `Dockerfile` (port 3010); set `DATABASE_URL`, `CORS_ORIGINS`.
3. Web: Vercel project with root `web` and `NEXT_PUBLIC_API_URL` set to the API URL.

## License

MIT, see [LICENSE](LICENSE).

---

## 🇹🇷 Türkçe Özet

**procurepilot**, satın alma sürecini (talep → RFQ → sipariş → mal kabul → fatura) uçtan uca yönetir. Tutara göre **onay zinciri** (1-4 kademe) çalışır; talep eden ve satın almacı kendi siparişini onaylayamaz, aynı kişi iki kademeyi onaylayamaz — bu kurallar uygulamada değil **PostgreSQL trigger ve kısıtlarında** zorlanır. Fatura geldiğinde **3'lü eşleştirme** (PO / mal kabul / fatura) tolerans kurallarıyla yapılır; aynı mal için aynı anda gelen 12 faturadan yalnızca biri ödenir, 11'i istisna kuyruğuna düşer. **AI ajanı** teklifleri karşılaştırır, deterministik bir skor kartı ve tedarikçi geçmişiyle gerekçeli öneri yazar ve yalnızca **taslak** PO oluşturabilir: onaylama, yayımlama, e-posta gönderme araçları yoktur. Tedarikçi teklif notuna gömülü prompt injection ajanı ele geçirse bile PO taslak kalır, onay adımı ve tedarikçiye mesaj oluşmaz (testlerle kanıtlı). Veri sentetiktir. Çalıştırmak için `docker compose up --build`, arayüz `http://localhost:3005`.
