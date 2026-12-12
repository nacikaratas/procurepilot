import { DynamicModule, Module } from '@nestjs/common';
import { Kysely } from 'kysely';
import { AgentService } from './application/agent-service';
import { InvoiceService } from './application/invoice-service';
import { OrderService } from './application/order-service';
import { Clock, systemClock, UnitOfWork } from './application/ports';
import { ReportService } from './application/report-service';
import { SourcingService } from './application/sourcing-service';
import { LlmProvider } from './domain/agent';
import { AppConfig } from './config';
import { Database } from './infrastructure/db/database';
import { KyselyUnitOfWork } from './infrastructure/db/unit-of-work';
import { FakeLlmProvider } from './infrastructure/llm/fake-llm';
import { HostileDemoProvider } from './infrastructure/llm/hostile-demo-llm';
import { OpenAiCompatProvider } from './infrastructure/llm/openai-compat';
import { DemoSeeder } from './infrastructure/seed/demo-seeder';
import {
  ActorResolver,
  AgentController,
  CLOCK,
  DEMO_SEEDER,
  DirectoryController,
  InvoiceController,
  PurchaseOrderController,
  ReportController,
  SourcingController,
  UOW,
} from './interface/http/controllers';

export function buildProvider(config: AppConfig): LlmProvider {
  if (config.LLM_PROVIDER === 'openai')
    return new OpenAiCompatProvider(config.LLM_BASE_URL, config.LLM_API_KEY, config.LLM_MODEL);
  if (config.LLM_PROVIDER === 'hostile-demo') return new HostileDemoProvider();
  return new FakeLlmProvider();
}

@Module({})
export class AppModule {
  /** Composition root: the only place where ports are bound to adapters. */
  static register(options: {
    config: AppConfig;
    db: Kysely<Database>;
    clock?: Clock;
    llm?: LlmProvider;
  }): DynamicModule {
    const { config, db } = options;
    const clock = options.clock ?? systemClock;
    const uow = new KyselyUnitOfWork(db);
    const orders = new OrderService(uow, clock);
    const provider = options.llm ?? buildProvider(config);
    return {
      module: AppModule,
      controllers: [
        DirectoryController,
        SourcingController,
        AgentController,
        PurchaseOrderController,
        InvoiceController,
        ReportController,
      ],
      providers: [
        { provide: UOW, useValue: uow as UnitOfWork },
        { provide: CLOCK, useValue: clock },
        { provide: DEMO_SEEDER, useValue: new DemoSeeder(db, clock) },
        ActorResolver,
        { provide: SourcingService, useValue: new SourcingService(uow, clock) },
        { provide: OrderService, useValue: orders },
        { provide: InvoiceService, useValue: new InvoiceService(uow) },
        { provide: ReportService, useValue: new ReportService(uow) },
        { provide: AgentService, useValue: new AgentService(uow, clock, orders, provider) },
      ],
    };
  }
}
