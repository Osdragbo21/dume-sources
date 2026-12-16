export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class BadRequestError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, 'BAD_REQUEST', message, details);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found', details?: unknown) {
    super(404, 'NOT_FOUND', message, details);
  }
}

export type UpstreamErrorCode =
  | 'UPSTREAM_ERROR'
  | 'UPSTREAM_CHALLENGE'
  | 'UPSTREAM_ORIGIN_ERROR'
  | 'UPSTREAM_PARSE_ERROR';

export class UpstreamError extends AppError {
  constructor(
    message: string,
    code: UpstreamErrorCode = 'UPSTREAM_ERROR',
    details?: unknown,
  ) {
    super(502, code, message, details);
  }
}

export class UpstreamTimeoutError extends AppError {
  constructor(message = 'Upstream request timed out', details?: unknown) {
    super(504, 'UPSTREAM_TIMEOUT', message, details);
  }
}
