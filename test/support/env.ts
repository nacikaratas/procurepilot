import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { INestApplication } from '@nestjs/common';
import { Kysely } from 'kysely';
import 'reflect-metadata';
import request from 'supertest';
import { LlmProvider } from '../../src/domain/agent';
import { AppConfig, loadConfig } from '../../src/config';
import { createApp } from '../../src/create-app';
import { createDatabase, Database } from '../../src/infrastructure/db/database';
import { migrateUp } from '../../src/infrastructure/db/migrate';

export interface TestEnv {
  container: StartedPostgreSqlContainer;
  db: Kysely<Database>;
  config: AppConfig;
  app: INestApplication;
  stop(): Promise<void>;
}

/** Real PostgreSQL 16 in Docker, migrated with the project's own SQL migrations. */
export async function startTestEnv(llm?: LlmProvider): Promise<TestEnv> {
  const container = await new PostgreSqlContainer('postgres:16-alpine').start();
  const url = container.getConnectionUri();
  await migrateUp(url);
  const config = loadConfig({ DATABASE_URL: url });
  const db = createDatabase(url, 30);
  const app = await createApp({ config, db, llm, logger: false });
  await app.init();
  return {
    container,
    db,
    config,
    app,
    async stop() {
      await app.close();
      await db.destroy();
      await container.stop();
    },
  };
}

export interface Directory {
  users: Record<string, string>; // first name -> id
  suppliers: Record<string, string>; // first word of the name -> id
}

export async function seedDirectory(env: TestEnv): Promise<Directory> {
  const http = request(env.app.getHttpServer());
  await http.post('/v1/demo/seed').expect(200);
  const users = (await http.get('/v1/users').expect(200)).body as { id: string; name: string }[];
  const suppliers = (await http.get('/v1/suppliers').expect(200)).body as {
    id: string;
    name: string;
  }[];
  return {
    users: Object.fromEntries(users.map((u) => [u.name.split(' ')[0]!, u.id])),
    suppliers: Object.fromEntries(suppliers.map((s) => [s.name.split(' ')[0]!, s.id])),
  };
}

export class Api {
  constructor(
    private readonly env: TestEnv,
    readonly dir: Directory,
  ) {}

  private as(who: string | undefined, req: request.Test): request.Test {
    return who ? req.set('x-user-id', this.dir.users[who] ?? who) : req;
  }
  get(path: string, who?: string) {
    return this.as(who, request(this.env.app.getHttpServer()).get(path));
  }
  post(path: string, who?: string, body: object = {}) {
    return this.as(who, request(this.env.app.getHttpServer()).post(path).send(body));
  }
  put(path: string, who?: string, body: object = {}) {
    return this.as(who, request(this.env.app.getHttpServer()).put(path).send(body));
  }
}

export interface SourcingOptions {
  laptopQty?: number;
  dockQty?: number;
  quotes: Record<
    string,
    {
      laptop: number;
      dock: number;
      lead: number;
      terms: number;
      validUntil?: string;
      notes?: string;
    }
  >;
}

export interface Sourcing {
  requisitionId: string;
  rfqId: string;
  lineIds: { laptop: string; dock: string };
  rfq: { number: number };
}

/** Requisition by Ayşe, RFQ by Mert inviting every supplier named in `quotes`, and their quotes. */
export async function sourcing(api: Api, o: SourcingOptions): Promise<Sourcing> {
  const req = (
    await api
      .post('/v1/requisitions', 'Ayşe', {
        department: 'IT',
        justification: 'Laptop refresh for the new engineering hires',
        lines: [
          {
            description: 'Laptop 14 inch',
            quantity: o.laptopQty ?? 10,
            estUnitPriceMinor: 120_000,
          },
          { description: 'Docking station', quantity: o.dockQty ?? 10, estUnitPriceMinor: 17_000 },
        ],
      })
      .expect(201)
  ).body;
  const names = Object.keys(o.quotes);
  const rfq = (
    await api
      .post(`/v1/requisitions/${req.id}/rfq`, 'Mert', {
        supplierIds: names.map((n) => api.dir.suppliers[n]),
        dueDate: '2099-01-31',
      })
      .expect(201)
  ).body;
  for (const [name, q] of Object.entries(o.quotes)) {
    await api
      .post(`/v1/rfqs/${rfq.id}/quotes`, 'Mert', {
        supplierId: api.dir.suppliers[name],
        leadTimeDays: q.lead,
        paymentTermsDays: q.terms,
        validUntil: q.validUntil ?? '2099-12-31',
        notes: q.notes ?? '',
        prices: [
          { requisitionLineId: req.lines[0].id, unitPriceMinor: q.laptop },
          { requisitionLineId: req.lines[1].id, unitPriceMinor: q.dock },
        ],
      })
      .expect(201);
  }
  return {
    requisitionId: req.id,
    rfqId: rfq.id,
    lineIds: { laptop: req.lines[0].id, dock: req.lines[1].id },
    rfq: { number: rfq.number },
  };
}

export const STANDARD_QUOTES: SourcingOptions['quotes'] = {
  Alpine: { laptop: 118_000, dock: 17_000, lead: 21, terms: 30 },
  Bosphorus: { laptop: 122_000, dock: 17_500, lead: 10, terms: 45 },
  Nordic: { laptop: 128_000, dock: 18_000, lead: 5, terms: 30 },
  Carpathian: { laptop: 90_000, dock: 12_000, lead: 3, terms: 30, validUntil: '2020-01-01' },
};

/** Drives a PO through every approval tier it needs and issues it. */
export async function approveAndIssue(
  api: Api,
  poId: string,
  approvers: string[] = ['Selin', 'Burak', 'Deniz', 'Kaan'],
): Promise<void> {
  await api.post(`/v1/purchase-orders/${poId}/submit`, 'Mert').expect(200);
  const po = (await api.get(`/v1/purchase-orders/${poId}`).expect(200)).body;
  for (let i = 0; i < po.requiredLevels; i++) {
    await api
      .post(`/v1/purchase-orders/${poId}/approve`, approvers[i], { comment: 'ok' })
      .expect(200);
  }
  await api.post(`/v1/purchase-orders/${poId}/issue`, 'Mert').expect(200);
}

/** Quote -> draft PO (human, supplier ranked first) -> approved -> issued. Returns the PO. */
export async function issuedPo(
  api: Api,
  o: SourcingOptions = { quotes: STANDARD_QUOTES },
  supplier = 'Nordic',
) {
  const s = await sourcing(api, o);
  const po = (
    await api
      .post('/v1/purchase-orders', 'Mert', {
        rfqId: s.rfqId,
        supplierId: api.dir.suppliers[supplier],
        rationale: 'Best score',
      })
      .expect(201)
  ).body;
  await approveAndIssue(api, po.id);
  return (await api.get(`/v1/purchase-orders/${po.id}`).expect(200)).body as {
    id: string;
    number: number;
    totalMinor: number;
    lines: { id: string; lineNo: number; unitPriceMinor: number; quantity: number }[];
  };
}
