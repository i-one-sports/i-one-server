import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

// The driver can't reach a usable server (no primary, network down): the
// request may be fine, so it's a 503 the app can retry, not a 500. The
// driver's own message names internal hosts, so it isn't sent back.
const DATABASE_DOWN = new Set([
  'MongoServerSelectionError',
  'MongooseServerSelectionError',
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoNotConnectedError',
  'MongoTopologyClosedError',
]);

export const isDatabaseUnavailable = (error: unknown): boolean => {
  for (let e = error, depth = 0; e instanceof Error && depth < 5; e = (e as Error & { cause?: unknown }).cause, depth++) {
    if (DATABASE_DOWN.has(e.name)) return true;
  }
  return false;
};

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('HTTP');

  constructor(private readonly httpAdapterHost: HttpAdapterHost) {}

  catch(exception: unknown, host: ArgumentsHost) {
    const { httpAdapter } = this.httpAdapterHost;
    const ctx = host.switchToHttp();
    const request = ctx.getRequest();

    const method = request?.method || 'UNKNOWN';
    const url = httpAdapter.getRequestUrl(request) || 'UNKNOWN';

    let statusCode = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = 'Internal server error';
    let details: unknown;
    // Actionable guard errors (e.g. EMAIL_VERIFICATION_REQUIRED → VERIFY_EMAIL)
    // the app branches on.
    let code: unknown;
    let nextStep: unknown;

    if (exception instanceof HttpException) {
      const response = exception.getResponse() as any;
      statusCode = exception.getStatus();
      message = response.message || response;
      // Optional machine-readable context, e.g. the current score on a 409.
      details = response.details;
      code = response.code;
      nextStep = response.nextStep;
    } else if (isDatabaseUnavailable(exception)) {
      statusCode = HttpStatus.SERVICE_UNAVAILABLE;
      message = "We can't reach our database right now. Please try again in a minute.";
      code = 'DATABASE_UNAVAILABLE';
      this.logger.error(`[${method}] ${url} - database unavailable: ${(exception as Error).message}`);
    } else if (exception instanceof Error) {
      message = exception.message;
    }

    const displayMessage = Array.isArray(message) ? message[0] : message;

    if (statusCode >= 500) {
      this.logger.error(`[${method}] ${url} - ${statusCode} - ${displayMessage}`);
    } else {
      this.logger.warn(`[${method}] ${url} - ${statusCode} - ${displayMessage}`);
    }

    const responseBody = {
      statusCode,
      timestamp: new Date().toISOString(),
      path: url,
      message: displayMessage,
      ...(code !== undefined && { code }),
      ...(nextStep !== undefined && { nextStep }),
      ...(details !== undefined && { details }),
    };

    httpAdapter.reply(ctx.getResponse(), responseBody, statusCode);
  }
}
