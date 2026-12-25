import { randomUUID } from 'crypto';
import { MongoServerError } from 'mongodb';
import { ErrorCode, ServiceError } from '../errors';
import { Store, SubmissionDocument } from '../store/store';
import { Checks, Kind, Place } from './checks';

export type SubmissionInfo = {
    id: string;
    status: 'CHECKING' | 'SENT' | 'INCLUDED' | 'REJECTED';
    transaction?: string;
    error?: { code: ErrorCode; message: string };
};

/**
 * More can not be verified in a reasonable time
 */
const MAX_WAITING = 1000;

export const toPlace = ({
    kind,
    address,
    scope,
    position,
    chunk,
}: Place): string => [kind, address, scope, position, chunk].join(':');

export class Submissions {
    constructor(
        private readonly store: Store,
        private readonly checks: Checks,
    ) {}

    /**
     * Accept a submission, whose proof is verified later by a worker
     * @returns Its ID
     */
    async add(kind: Kind, address: string, body: unknown): Promise<string> {
        const { place } = await this.checks.check(kind, address, body);
        // Only proven submissions have a place. Others can be from anyone, so
        // they never block a member.
        if (
            await this.store.submissions.findOne(
                { place: toPlace(place) },
                { projection: { _id: 1 } },
            )
        )
            throw new ServiceError('DUPLICATE', 'It is already in progress');
        const waiting = await this.store.submissions.countDocuments(
            { kind, status: 'CHECKING' },
            { limit: MAX_WAITING },
        );
        if (waiting >= MAX_WAITING)
            throw new ServiceError('TOO_MANY', 'Too many submissions, wait');
        const id = randomUUID();
        await this.store.submissions.insertOne({
            _id: id,
            ...place,
            body: JSON.stringify(body),
            status: 'CHECKING',
            attempts: 0,
            createdAt: new Date(),
        });
        return id;
    }

    async getInfo(id: string): Promise<SubmissionInfo> {
        const document = await this.store.submissions.findOne(
            { _id: id },
            { projection: { body: 0 } },
        );
        if (!document)
            throw new ServiceError('NOT_FOUND', 'Unknown submission');
        const { status, transaction, error } = document;
        return {
            id,
            status: status === 'VERIFIED' ? 'CHECKING' : status,
            ...(transaction && { transaction }),
            ...(error && { error }),
        };
    }

    /**
     * Unfinished submissions, the oldest first
     */
    async getWaiting(kind: Kind): Promise<SubmissionDocument[]> {
        return this.store.submissions
            .find({ kind, status: { $in: ['CHECKING', 'VERIFIED', 'SENT'] } })
            .sort({ createdAt: 1 })
            .toArray();
    }

    /**
     * Reserve its place after the proof is verified
     * @returns False if another one was faster
     */
    async reserve(document: SubmissionDocument): Promise<boolean> {
        try {
            await this.store.submissions.updateOne(
                { _id: document._id },
                { $set: { status: 'VERIFIED', place: toPlace(document) } },
            );
            return true;
        } catch (error) {
            if (error instanceof MongoServerError && error.code === 11000)
                return false;
            throw error;
        }
    }

    async setSent(id: string, transaction: string, slot: number) {
        await this.store.submissions.updateOne(
            { _id: id },
            { $set: { status: 'SENT', transaction, slot, attempts: 0 } },
        );
    }

    /**
     * Send it again, because its transaction was lost or failed
     * @param slot When to try again
     */
    async retry(id: string, slot: number) {
        await this.store.submissions.updateOne(
            { _id: id },
            { $set: { status: 'VERIFIED', slot }, $inc: { attempts: 1 } },
        );
    }

    async finish(id: string, error?: SubmissionInfo['error']) {
        await this.store.submissions.updateOne(
            { _id: id },
            {
                $set: {
                    status: error ? 'REJECTED' : 'INCLUDED',
                    finishedAt: new Date(),
                    ...(error && { error }),
                },
                $unset: { body: '', slot: '', place: '' },
            },
        );
    }
}
