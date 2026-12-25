import { Logger } from '@nestjs/common';
import { PrivateKey, PublicKey } from 'o1js';
import { Chain, LOST_AFTER, updateConnections } from '../chain/chain';
import { Config, WorkerName } from '../config/config';
import { ServiceError } from '../errors';
import { Indexer } from '../indexer/indexer';
import { Store } from '../store/store';
import { Checks, Kind } from '../submissions/checks';
import { Submissions } from '../submissions/submissions';
import { ProofVerifier } from '../submissions/verifier';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export type Services = {
    config: Config;
    chain: Chain;
    store: Store;
    indexer: Indexer;
    checks: Checks;
    submissions: Submissions;
    verifier: ProofVerifier;
};

/**
 * A process that repeats its jobs. Every job starts from the state of the
 * network, because anyone else can do it too.
 */
export abstract class Worker {
    abstract readonly name: WorkerName;
    protected readonly logger = new Logger(this.constructor.name);
    // Jobs that failed, which wait longer after every failure
    private readonly failures = new Map<
        string,
        { count: number; until: number }
    >();
    protected isStopped = false;
    private refreshedAt = 0;
    private feePayer?: PrivateKey;

    constructor(protected readonly services: Services) {}

    /**
     * Compile the programs of all jobs
     */
    abstract compile(): Promise<void>;

    /**
     * Do everything that is possible now
     */
    abstract tick(): Promise<void>;

    /**
     * Repeat until stop() is called
     */
    async run() {
        const { config } = this.services;
        while (!this.isStopped) {
            const start = Date.now();
            try {
                await this.refresh();
                await this.tick();
            } catch (error) {
                this.logger.error(`Failed: ${error}`);
            }
            const end = start + config.pollInterval;
            while (!this.isStopped && Date.now() < end)
                await new Promise((resolve) => setTimeout(resolve, 200));
        }
    }

    stop() {
        this.isStopped = true;
    }

    async refresh() {
        await updateConnections();
        await this.services.indexer.refresh();
        this.refreshedAt = Date.now();
    }

    /**
     * Run a function for all served contracts. Jobs can take long, so the
     * state is updated between them.
     */
    protected async forEach<T extends { address: PublicKey }>(
        entries: Map<string, T>,
        run: (entry: T, address: string) => Promise<void>,
    ) {
        for (const address of [...entries.keys()]) {
            if (this.isStopped) return;
            if (!this.services.config.isServed(address)) continue;
            await this.refreshIfOld();
            const entry = entries.get(address);
            if (entry) await run(entry, address);
        }
    }

    private async refreshIfOld() {
        const age = Date.now() - this.refreshedAt;
        if (age >= this.services.config.pollInterval) await this.refresh();
    }

    protected send(call: () => Promise<void>): Promise<string> {
        this.feePayer ??= this.services.config.getFeePayer(this.name);
        return this.services.chain.send(this.feePayer, call);
    }

    /**
     * Run a job that changes a contract, unless its transaction is waiting
     * @param state Identifies the state that the job changes
     * @param run Returns the hash of the transaction, or nothing if there is
     * nothing to do
     */
    protected async runJob(
        address: string,
        job: string,
        state: string,
        run: () => Promise<string | undefined>,
    ) {
        const { store, indexer } = this.services;
        const id = `${address}:${job}`;
        const failure = this.failures.get(`${id}:${state}`);
        if (failure && Date.now() < failure.until) return;
        const latest = await store.jobs.findOne({ _id: id });
        if (latest?.state === state && indexer.slot - latest.slot < LOST_AFTER)
            return;
        try {
            const transaction = await run();
            this.failures.delete(`${id}:${state}`);
            if (!transaction) return;
            await store.jobs.updateOne(
                { _id: id },
                { $set: { state, slot: indexer.slot, transaction } },
                { upsert: true },
            );
            this.logger.log(`${job} of ${address}: ${transaction}`);
        } catch (error) {
            const count = (failure?.count ?? 0) + 1;
            const wait = Math.min(MINUTE * 2 ** (count - 1), HOUR);
            this.failures.set(`${id}:${state}`, {
                count,
                until: Date.now() + wait,
            });
            this.logger.error(`${job} of ${address} failed: ${error}`);
        }
    }

    /**
     * Verify, send and follow all submissions of a kind
     */
    protected async handleSubmissions(kind: Kind) {
        const { submissions } = this.services;
        for (const document of await submissions.getWaiting(kind)) {
            if (this.isStopped) return;
            await this.refreshIfOld();
            try {
                await this.handleSubmission(document);
            } catch (error) {
                this.logger.error(`Submission ${document._id}: ${error}`);
            }
        }
    }

    private async handleSubmission(
        document: Awaited<ReturnType<Submissions['getWaiting']>>[number],
    ) {
        const { submissions, checks, indexer, verifier } = this.services;
        const { _id: id, kind, address, status } = document;
        const entry =
            kind === 'dealing'
                ? indexer.committees.get(address)
                : indexer.requests.get(address);
        // Nothing can be decided without the latest state
        if (!indexer.isSynced || !entry?.isSynced) return;
        if (checks.isIncluded(document)) {
            // Others can be from anyone, until their proof is verified
            if (status === 'CHECKING')
                return submissions.finish(id, {
                    code: 'DUPLICATE',
                    message: 'It is already included',
                });
            return submissions.finish(id);
        }
        if (!checks.isCurrent(document))
            return submissions.finish(id, {
                code: 'NOT_OPEN',
                message: 'It was closed before the submission was included',
            });
        if (status === 'SENT') {
            if (indexer.slot - document.slot! >= LOST_AFTER)
                await submissions.retry(id, indexer.slot);
            return;
        }
        if (status === 'VERIFIED' && indexer.slot < (document.slot ?? 0))
            return;

        let checked;
        try {
            checked = await checks.check(
                kind,
                address,
                JSON.parse(document.body!),
            );
        } catch (error) {
            if (!(error instanceof ServiceError)) throw error;
            const { code, message } = error;
            // The deadline can be extended
            if (code === 'NOT_OPEN' && status === 'VERIFIED') return;
            return submissions.finish(id, { code, message });
        }
        const { submission } = checked;
        if (status === 'CHECKING') {
            if (!(await verifier.verify(submission.proof)))
                return submissions.finish(id, {
                    code: 'INVALID',
                    message: 'Incorrect proof',
                });
            if (!(await submissions.reserve(document)))
                return submissions.finish(id, {
                    code: 'DUPLICATE',
                    message: 'It is already in progress',
                });
        }
        try {
            const transaction = await this.send(async () => {
                if (checked.kind === 'dealing') {
                    const { dealing, proof } = checked.submission;
                    await indexer
                        .getCommittee(address)
                        .contract.deal(dealing, proof);
                } else {
                    const { points, proof } = checked.submission;
                    await indexer
                        .getRequest(address)
                        .contract.respond(points, proof);
                }
            });
            await submissions.setSent(id, transaction, indexer.slot);
            this.logger.log(`Sent ${kind} ${id}: ${transaction}`);
        } catch (error) {
            // The proof is correct, so it can be sent later
            const wait = Math.min(2 ** document.attempts, LOST_AFTER);
            await submissions.retry(id, indexer.slot + wait);
            throw error;
        }
    }
}
