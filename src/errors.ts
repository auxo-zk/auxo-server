export type ErrorCode =
    | 'INVALID'
    | 'NOT_SERVED'
    | 'NOT_FOUND'
    | 'NOT_OPEN'
    | 'DUPLICATE'
    | 'TOO_MANY'
    | 'NOT_SYNCED'
    | 'INTERNAL';

export const STATUS: { [code in ErrorCode]: number } = {
    INVALID: 400,
    NOT_SERVED: 403,
    NOT_FOUND: 404,
    NOT_OPEN: 409,
    DUPLICATE: 409,
    TOO_MANY: 429,
    NOT_SYNCED: 503,
    INTERNAL: 500,
};

/**
 * An error whose message can be shown to users
 */
export class ServiceError extends Error {
    constructor(
        readonly code: ErrorCode,
        message: string,
    ) {
        super(message);
    }
}
