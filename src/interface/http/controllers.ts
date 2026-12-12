import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Injectable,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AgentService } from '../../application/agent-service';
import { InvoiceService } from '../../application/invoice-service';
import { OrderService } from '../../application/order-service';
import { UnitOfWork } from '../../application/ports';
import { ReportService } from '../../application/report-service';
import { SourcingService } from '../../application/sourcing-service';
import { DomainError } from '../../domain/errors';
import { Actor } from '../../domain/rbac';
import {
  createPoSchema,
  decisionSchema,
  invoiceSchema,
  quoteSchema,
  receiptSchema,
  requisitionSchema,
  resolveSchema,
  rfqSchema,
  toleranceSchema,
  uuid,
} from './schemas';
import { ZodPipe } from './zod.pipe';

export const UOW = Symbol('UOW');
export const CLOCK = Symbol('CLOCK');
export const DEMO_SEEDER = Symbol('DEMO_SEEDER');

const ID = new ZodPipe(uuid);
const USER_HEADER = 'x-user-id';

/**
 * Demo-grade identity: the acting user comes from the X-User-Id header. Authorization (roles, tiers, segregation of
 * duties) is real; authentication is deliberately out of scope here (see tenant-forge for JWT + refresh rotation).
 */
@Injectable()
export class ActorResolver {
  constructor(@Inject(UOW) private readonly uow: UnitOfWork) {}

  async resolve(userId: string | undefined): Promise<Actor> {
    if (!userId)
      throw new DomainError(
        'UNAUTHENTICATED',
        `send the acting user in the ${USER_HEADER} header (see GET /v1/users)`,
      );
    if (!uuid.safeParse(userId).success)
      throw new DomainError('UNAUTHENTICATED', `${USER_HEADER} must be a user id`);
    const user = await this.uow.read.getUser(userId);
    if (!user) throw new DomainError('UNAUTHENTICATED', 'unknown user');
    return user;
  }
}

@ApiTags('Directory')
@Controller()
export class DirectoryController {
  constructor(
    @Inject(UOW) private readonly uow: UnitOfWork,
    @Inject(DEMO_SEEDER) private readonly seeder: { seed(): Promise<{ seeded: boolean }> },
  ) {}

  @Get('health')
  health() {
    return { status: 'ok' };
  }

  @Get('v1/users')
  @ApiOperation({ summary: 'Users you can act as (send the id in X-User-Id)' })
  users() {
    return this.uow.read.listUsers();
  }

  @Get('v1/suppliers')
  suppliers() {
    return this.uow.read.listSuppliers();
  }

  @Post('v1/demo/seed')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Idempotent: load demo users, suppliers and a delivery/invoicing history',
  })
  seed() {
    return this.seeder.seed();
  }
}

@ApiTags('Sourcing')
@ApiSecurity(USER_HEADER)
@Controller('v1')
export class SourcingController {
  constructor(
    private readonly sourcing: SourcingService,
    private readonly actors: ActorResolver,
    @Inject(UOW) private readonly uow: UnitOfWork,
  ) {}

  @Post('requisitions')
  async createRequisition(
    @Headers(USER_HEADER) user: string,
    @Body(new ZodPipe(requisitionSchema)) body: z.infer<typeof requisitionSchema>,
  ) {
    return this.sourcing.createRequisition(await this.actors.resolve(user), body);
  }

  @Get('requisitions')
  requisitions() {
    return this.uow.read.listRequisitions();
  }

  @Post('requisitions/:id/rfq')
  @ApiOperation({ summary: 'Open a request for quotation and invite suppliers' })
  async createRfq(
    @Headers(USER_HEADER) user: string,
    @Param('id', ID) id: string,
    @Body(new ZodPipe(rfqSchema)) body: z.infer<typeof rfqSchema>,
  ) {
    return this.sourcing.createRfq(await this.actors.resolve(user), id, body);
  }

  @Get('rfqs')
  rfqs() {
    return this.uow.read.listRfqs();
  }

  @Get('rfqs/:id')
  @ApiOperation({
    summary: 'RFQ with quotes and the deterministic scorecard (ranking, disqualifications)',
  })
  rfq(@Param('id', ID) id: string) {
    return this.sourcing.getRfq(id);
  }

  @Post('rfqs/:id/quotes')
  async quote(
    @Headers(USER_HEADER) user: string,
    @Param('id', ID) id: string,
    @Body(new ZodPipe(quoteSchema)) body: z.infer<typeof quoteSchema>,
  ) {
    return this.sourcing.recordQuote(await this.actors.resolve(user), id, body);
  }
}

@ApiTags('Procurement agent')
@ApiSecurity(USER_HEADER)
@Controller('v1/rfqs/:id/agent-runs')
export class AgentController {
  constructor(
    private readonly agent: AgentService,
    private readonly actors: ActorResolver,
  ) {}

  @Post()
  @ApiOperation({
    summary:
      'Let the agent compare the quotes and draft a PO (a draft only: a human still submits and approves)',
  })
  async run(@Headers(USER_HEADER) user: string, @Param('id', ID) id: string) {
    return this.agent.run(await this.actors.resolve(user), id);
  }

  @Get()
  runs(@Param('id', ID) id: string) {
    return this.agent.runs(id);
  }
}

@ApiTags('Purchase orders')
@ApiSecurity(USER_HEADER)
@Controller('v1/purchase-orders')
export class PurchaseOrderController {
  constructor(
    private readonly orders: OrderService,
    private readonly actors: ActorResolver,
    @Inject(UOW) private readonly uow: UnitOfWork,
  ) {}

  @Post()
  @ApiOperation({
    summary:
      'Draft a PO from a supplier quote (prices come from the quote). Not ranked #1? A reason is required.',
  })
  async create(
    @Headers(USER_HEADER) user: string,
    @Body(new ZodPipe(createPoSchema)) body: z.infer<typeof createPoSchema>,
  ) {
    const actor = await this.actors.resolve(user);
    const draft = await this.orders.createDraft(
      { kind: 'user', actor },
      body.rfqId,
      body.supplierId,
      body.rationale,
    );
    return this.orders.get(draft.poId);
  }

  @Get()
  list() {
    return this.uow.read.listPos();
  }

  @Get(':id')
  get(@Param('id', ID) id: string) {
    return this.orders.get(id);
  }

  @Post(':id/submit')
  @HttpCode(200)
  async submit(@Headers(USER_HEADER) user: string, @Param('id', ID) id: string) {
    return this.orders.submit(await this.actors.resolve(user), id);
  }

  @Post(':id/approve')
  @HttpCode(200)
  async approve(
    @Headers(USER_HEADER) user: string,
    @Param('id', ID) id: string,
    @Body(new ZodPipe(decisionSchema)) body: z.infer<typeof decisionSchema>,
  ) {
    return this.orders.decide(await this.actors.resolve(user), id, 'approve', body.comment);
  }

  @Post(':id/reject')
  @HttpCode(200)
  async reject(
    @Headers(USER_HEADER) user: string,
    @Param('id', ID) id: string,
    @Body(new ZodPipe(decisionSchema)) body: z.infer<typeof decisionSchema>,
  ) {
    return this.orders.decide(await this.actors.resolve(user), id, 'reject', body.comment);
  }

  @Post(':id/issue')
  @HttpCode(200)
  @ApiOperation({ summary: 'Issue an approved PO: queues the message to the supplier' })
  async issue(@Headers(USER_HEADER) user: string, @Param('id', ID) id: string) {
    return this.orders.issue(await this.actors.resolve(user), id);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(@Headers(USER_HEADER) user: string, @Param('id', ID) id: string) {
    return this.orders.cancel(await this.actors.resolve(user), id);
  }

  @Post(':id/receipts')
  @ApiOperation({
    summary:
      'Record a goods receipt (partial receipts allowed; capped at ordered + tolerance by the database)',
  })
  async receive(
    @Headers(USER_HEADER) user: string,
    @Param('id', ID) id: string,
    @Body(new ZodPipe(receiptSchema)) body: z.infer<typeof receiptSchema>,
  ) {
    return this.orders.receive(await this.actors.resolve(user), id, body);
  }
}

@ApiTags('Invoices')
@ApiSecurity(USER_HEADER)
@Controller('v1')
export class InvoiceController {
  constructor(
    private readonly invoices: InvoiceService,
    private readonly actors: ActorResolver,
    @Inject(UOW) private readonly uow: UnitOfWork,
  ) {}

  @Post('invoices')
  @ApiOperation({
    summary: 'Register a supplier invoice: PO / receipt / invoice are matched in one transaction',
  })
  async register(
    @Headers(USER_HEADER) user: string,
    @Body(new ZodPipe(invoiceSchema)) body: z.infer<typeof invoiceSchema>,
  ) {
    return this.invoices.register(await this.actors.resolve(user), body);
  }

  @Get('invoices')
  list(@Query('status') status?: string) {
    return this.uow.read.listInvoices(status);
  }

  @Get('invoices/:id')
  get(@Param('id', ID) id: string) {
    return this.invoices.get(id);
  }

  @Post('invoices/:id/resolve')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Resolve an exception: approve (with a written reason) or reject. Not the clerk who registered it.',
  })
  async resolve(
    @Headers(USER_HEADER) user: string,
    @Param('id', ID) id: string,
    @Body(new ZodPipe(resolveSchema)) body: z.infer<typeof resolveSchema>,
  ) {
    return this.invoices.resolve(await this.actors.resolve(user), id, body.decision, body.reason);
  }

  @Get('tolerance-rules')
  tolerances() {
    return this.uow.read.getTolerances();
  }

  @Put('tolerance-rules')
  async setTolerance(
    @Headers(USER_HEADER) user: string,
    @Body(new ZodPipe(toleranceSchema)) body: z.infer<typeof toleranceSchema>,
  ) {
    await this.invoices.updateTolerance(await this.actors.resolve(user), body.supplierId, body);
    return this.uow.read.getTolerances();
  }
}

@ApiTags('Reports')
@Controller('v1/reports')
export class ReportController {
  constructor(private readonly reports: ReportService) {}

  @Get('overview')
  overview() {
    return this.reports.overview();
  }

  @Get('spend')
  @ApiOperation({
    summary: 'Committed and invoiced spend per supplier with share of total (window function)',
  })
  spend() {
    return this.reports.spend();
  }

  @Get('supplier-performance')
  @ApiOperation({
    summary: 'On-time delivery, invoice exception rate and price variance per supplier',
  })
  performance() {
    return this.reports.supplierPerformance();
  }
}
