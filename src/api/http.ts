import {
    ArgumentsHost,
    Catch,
    ExceptionFilter,
    HttpException,
    Injectable,
    Logger,
    PipeTransform,
} from '@nestjs/common';
import { Response } from 'express';
import { PublicKey } from 'o1js';
import { ErrorCode, STATUS, ServiceError } from '../errors';

const CODES: { [status: number]: ErrorCode } = {
    404: 'NOT_FOUND',
    429: 'TOO_MANY',
};

/**
 * All errors have the body { code, message }
 */
@Catch()
export class ErrorFilter implements ExceptionFilter {
    private readonly logger = new Logger('Api');

    catch(error: unknown, host: ArgumentsHost) {
        const response = host.switchToHttp().getResponse<Response>();
        const { status, code, message } = this.convert(error);
        response.status(status).json({ code, message });
    }

    private convert(error: unknown): {
        status: number;
        code: ErrorCode;
        message: string;
    } {
        if (error instanceof ServiceError) {
            const { code, message } = error;
            return { status: STATUS[code], code, message };
        }
        // Errors of the body parser also have a status
        const status =
            error instanceof HttpException
                ? error.getStatus()
                : (error as { status?: unknown } | undefined)?.status;
        if (typeof status === 'number' && status >= 400 && status < 500)
            return {
                status,
                code: CODES[status] ?? 'INVALID',
                message: (error as Error).message,
            };
        this.logger.error(error);
        return { status: 500, code: 'INTERNAL', message: 'Internal error' };
    }
}

/**
 * A public key in base58, optional in queries
 */
@Injectable()
export class AddressPipe implements PipeTransform {
    transform(value: unknown): string | undefined {
        if (value === undefined) return undefined;
        try {
            return PublicKey.fromBase58(value as string).toBase58();
        } catch {
            throw new ServiceError('INVALID', 'Incorrect address');
        }
    }
}

@Injectable()
export class IndexPipe implements PipeTransform {
    transform(value: unknown): number {
        if (typeof value !== 'string' || !/^\d{1,9}$/.test(value))
            throw new ServiceError('INVALID', 'Incorrect number');
        return Number(value);
    }
}
