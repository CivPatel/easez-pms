/**
 * Structured, safe error envelope conforming to IF-002 & SRS Sec 13.1.
 * Never leaks stack traces, credentials, or cross-tenant record details.
 */

export type ErrorCategory =
  | 'validation'
  | 'authentication'
  | 'authorization'
  | 'not_found'
  | 'conflict'
  | 'transient'
  | 'internal';

export interface ApiErrorBody {
  error: {
    code: string;
    category: ErrorCategory;
    message: string;
    field?: string;
    retryable: boolean;
    correlationId?: string;
  };
}

export class PmsError extends Error {
  readonly code: string;
  readonly category: ErrorCategory;
  readonly httpStatus: number;
  readonly field: string | undefined;
  readonly retryable: boolean;

  constructor(options: {
    code: string;
    category: ErrorCategory;
    httpStatus: number;
    message: string;
    field?: string;
    retryable?: boolean;
  }) {
    super(options.message);
    this.name = 'PmsError';
    this.code = options.code;
    this.category = options.category;
    this.httpStatus = options.httpStatus;
    this.field = options.field;
    this.retryable = options.retryable ?? options.category === 'transient';
  }

  toResponse(correlationId?: string): ApiErrorBody {
    const error: ApiErrorBody['error'] = {
      code: this.code,
      category: this.category,
      message: this.message,
      retryable: this.retryable,
    };
    if (this.field !== undefined) error.field = this.field;
    if (correlationId !== undefined) error.correlationId = correlationId;
    return { error };
  }
}

export function validationError(code: string, message: string, field?: string): PmsError {
  return new PmsError({
    code,
    category: 'validation',
    httpStatus: 400,
    message,
    ...(field !== undefined ? { field } : {}),
  });
}

export function forbiddenError(message = 'You do not have permission to perform this action.'): PmsError {
  return new PmsError({
    code: 'FORBIDDEN',
    category: 'authorization',
    httpStatus: 403,
    message,
  });
}

export function conflictError(code: string, message: string, field?: string): PmsError {
  return new PmsError({
    code,
    category: 'conflict',
    httpStatus: 409,
    message,
    ...(field !== undefined ? { field } : {}),
  });
}

/**
 * Converts unknown runtime exceptions into a safe public API response,
 * preventing accidental exposure of internal errors or stack traces (Sec 13.1).
 */
export function toSafeErrorBody(err: unknown, correlationId?: string): { status: number; body: ApiErrorBody } {
  if (err instanceof PmsError) {
    return { status: err.httpStatus, body: err.toResponse(correlationId) };
  }
  const error: ApiErrorBody['error'] = {
    code: 'INTERNAL_ERROR',
    category: 'internal',
    message: 'An unexpected error occurred. Please try again or contact support.',
    retryable: true,
  };
  if (correlationId !== undefined) error.correlationId = correlationId;
  return { status: 500, body: { error } };
}
