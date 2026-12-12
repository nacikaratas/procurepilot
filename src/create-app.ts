import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Kysely } from 'kysely';
import { Clock } from './application/ports';
import { LlmProvider } from './domain/agent';
import { AppModule } from './app.module';
import { AppConfig } from './config';
import { Database } from './infrastructure/db/database';
import { AllExceptionsFilter } from './interface/http/exception.filter';

export async function createApp(options: {
  config: AppConfig;
  db: Kysely<Database>;
  clock?: Clock;
  llm?: LlmProvider;
  logger?: false;
}): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule.register(options), {
    logger: options.logger ?? ['log', 'warn', 'error'],
  });
  app.enableCors({ origin: options.config.CORS_ORIGINS.split(',').map((o) => o.trim()) });
  app.useGlobalFilters(new AllExceptionsFilter());
  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('procurepilot')
      .setDescription(
        'Procure-to-pay: requisition, RFQ, PO, goods receipt, invoice. Amount-based approval chains with segregation of duties, ' +
          '3-way matching with tolerances, and a sourcing agent that can only draft. Act as a user via the X-User-Id header (GET /v1/users).',
      )
      .setVersion('1.0.0')
      .addApiKey({ type: 'apiKey', name: 'x-user-id', in: 'header' }, 'x-user-id')
      .build(),
  );
  SwaggerModule.setup('docs', app, document);
  return app;
}
