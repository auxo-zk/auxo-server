import { Collection, Db, MongoClient } from 'mongodb';
import { DealingSubmissionJSON } from '@auxo-dev/dkg';
import { Config } from '../config/config';
import { ErrorCode } from '../errors';

export type MembersDocument = {
    // Hash of the committee
    _id: string;
    committee: unknown;
};

/**
 * A closed batch, from its actions. Only the network decides whether it is
 * finalized.
 */
export type BatchDocument = {
    // Address and number of the session
    _id: string;
    address: string;
    number: number;
    session: string;
    // Action states before the first action, and after the closing marker
    start: string;
    end: string;
    // Missing if it was aborted, and nothing else is needed
    committeeHash?: string;
    // Counted dealings, missing if the members are not known yet
    dealings?: DealingSubmissionJSON['dealing'][];
    // Public key and public shares of each key, missing without enough dealers
    points?: [string, string][][];
};

export type SubmissionStatus =
    | 'CHECKING'
    | 'VERIFIED'
    | 'SENT'
    | 'INCLUDED'
    | 'REJECTED';

export type SubmissionDocument = {
    _id: string;
    kind: 'dealing' | 'response';
    address: string;
    // Session of the batch, or number of the request
    scope: string;
    position: number;
    chunk: number;
    // Removed when it is not needed anymore
    body?: string;
    status: SubmissionStatus;
    // Reserved by the first one with a valid proof
    place?: string;
    transaction?: string;
    // Slot when it was sent, or when to try again
    slot?: number;
    attempts: number;
    error?: { code: ErrorCode; message: string };
    createdAt: Date;
    // Only finished ones expire
    finishedAt?: Date;
};

/**
 * Latest transaction of a job, so another process does not repeat it
 */
export type JobDocument = {
    // Address and name of the job
    _id: string;
    // State of the contract that the job changes
    state: string;
    slot: number;
    transaction: string;
};

/**
 * Settings of a committee during its latest batch
 */
export type SettingsDocument = { _id: string; session: number; value: string };

const DAY = 24 * 60 * 60;

export class Store {
    members!: Collection<MembersDocument>;
    batches!: Collection<BatchDocument>;
    submissions!: Collection<SubmissionDocument>;
    jobs!: Collection<JobDocument>;
    settings!: Collection<SettingsDocument>;
    private client?: MongoClient;

    constructor(private readonly config: Config) {}

    async connect() {
        this.client = await MongoClient.connect(this.config.db, {
            ignoreUndefined: true,
        });
        const db: Db = this.client.db();
        this.members = db.collection('dkg_members');
        this.batches = db.collection('dkg_batches');
        this.submissions = db.collection('dkg_submissions');
        this.jobs = db.collection('dkg_jobs');
        this.settings = db.collection('dkg_settings');
        await this.batches.createIndex({ address: 1, number: 1 });
        await this.submissions.createIndex(
            { place: 1 },
            {
                unique: true,
                partialFilterExpression: { place: { $exists: true } },
            },
        );
        await this.submissions.createIndex({
            kind: 1,
            status: 1,
            createdAt: 1,
        });
        await this.submissions.createIndex(
            { finishedAt: 1 },
            { expireAfterSeconds: 30 * DAY },
        );
    }

    async close() {
        await this.client?.close();
    }
}
