import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { Response } from 'express';
import { DomainError, DomainErrorCode } from '../../domain/errors';

const STATUS_BY_CODE: Record<DomainErrorCode, number> = {
  VALIDATION: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RULE_VIOLATION: 422,
};

interface Translated {
  status: number;
  body: { code: string; message: unknown; details: unknown };
}

interface PgError {
  code?: string;
  constraint?: string;
  message?: string;
}

const FRIENDLY_CONSTRAINTS: Record<string, string> = {
  invoices_supplier_id_invoice_number_key:
    'this supplier invoice number was already registered (duplicate invoice)',
  approval_one_step_per_person:
    'segregation of duties: you already decided another step of this order',
  one_live_po_per_rfq: 'another purchase order for this RFQ is already in flight',
  quotes_rfq_id_supplier_id_key: 'this supplier already quoted on this RFQ',
  rfqs_requisition_id_key: 'this requisition already has a sourcing event',
};

/** Central error handling: one JSON error shape; domain errors and database rule violations are mapped to statuses. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Errors');

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const { status, body } = this.translate(exception);
    if (status >= 500) this.logger.error(exception instanceof Error ? exception.stack : exception);
    response.status(status).json({ error: body });
  }

  private translate(exception: unknown): Translated {
    if (exception instanceof DomainError) {
      return {
        status: STATUS_BY_CODE[exception.code],
        body: { code: exception.code, message: exception.message, details: exception.details },
      };
    }
    if (exception instanceof HttpException) {
      const payload = exception.getResponse();
      const object =
        typeof payload === 'string' ? { message: payload } : (payload as Record<string, unknown>);
      return {
        status: exception.getStatus(),
        body: {
          code: (object.code as string) ?? exception.name,
          message: object.message,
          details: object.details,
        },
      };
    }
    const pg = exception as PgError;
    switch (pg?.code) {
      case '23505':
        return this.pg(
          409,
          'CONFLICT',
          FRIENDLY_CONSTRAINTS[pg.constraint ?? ''] ??
            `Unique constraint violated: ${pg.constraint}`,
        );
      case '23503':
        return this.pg(422, 'REFERENCE_VIOLATION', `Foreign key violated: ${pg.constraint}`);
      case '23514':
        return this.pg(422, 'RULE_VIOLATION', pg.message ?? 'A database rule was violated');
      case '23001':
        return this.pg(409, 'IMMUTABLE_RECORD', pg.message ?? 'This record is immutable');
      case '22P02':
        return this.pg(400, 'VALIDATION', 'Malformed identifier');
      default:
        return this.pg(500, 'INTERNAL', 'Internal server error');
    }
  }

  private pg(status: number, code: string, message: string): Translated {
    return { status, body: { code, message, details: undefined } };
  }
}
