import { join } from 'path';
import { ECElGamal } from '@auxo-dev/auxo-libs';
import { ProcessPool } from '@auxo-dev/auxo-libs/node';
import { DecryptionProof, PackedValues, proveDecryption } from '@auxo-dev/dkg';
import { RequestEntry } from '../indexer/types';
import { compileRequest } from './requests.worker';
import { Worker } from './worker';

const { createBabySteps } = ECElGamal.Lib;

/**
 * A larger table does not make smaller totals faster
 */
const TABLE_LIMITS = { MIN: 1_000, MAX: 1_000_000 };

/**
 * The network accepts the 5 latest action states, so at most 4 responses can
 * be added after the ones that a proof uses
 */
const MAX_NEW_RESPONSES = 4;

/**
 * Decrypts requests with enough responses. It takes up to half an hour, so it
 * has its own process.
 */
export class DecryptionWorker extends Worker {
    readonly name = 'decryption';
    private pool?: ProcessPool;
    private table?: ReturnType<typeof createBabySteps>;
    private readonly results = new Map<
        string,
        {
            request: string;
            actions: number;
            proof: DecryptionProof;
            values: PackedValues;
        }
    >();

    async compile() {
        await compileRequest();
        const { decryptionProcesses: size } = this.services.config;
        if (size > 0)
            this.pool = new ProcessPool(
                join(__dirname, 'combination.js'),
                size,
            );
    }

    stop() {
        super.stop();
        this.pool?.stop();
    }

    async tick() {
        const { indexer } = this.services;
        await this.forEach(indexer.requests, async (entry, address) => {
            if (!indexer.isSynced || !entry.isSynced) return;
            if (!entry.state.isOpen || !indexer.hasEnoughResponses(entry))
                return;
            await this.runJob(address, 'decrypt', `${entry.state.count}`, () =>
                this.decrypt(entry, address),
            );
        });
    }

    private async decrypt(
        entry: RequestEntry,
        address: string,
    ): Promise<string | undefined> {
        const { indexer, config } = this.services;
        const { count, threshold, tally } = entry.state;
        const request = `${count}`;
        let result = this.results.get(address);
        const isUsable =
            result?.request === request &&
            entry.log.actions.length - result.actions <= MAX_NEW_RESPONSES;
        if (!result || !isUsable) {
            const { total } = await indexer.getOpenTotal(entry);
            const actions = [...entry.log.actions];
            const max = config.getMaxTotal(address);
            const { proof, values } = await proveDecryption(
                { request: count, threshold },
                total,
                { start: entry.log.start, actions },
                { max, table: this.getTable(max) },
                this.pool?.run,
            );
            result = { request, actions: actions.length, proof, values };
            this.results.set(address, result);
            await this.refresh();
            if (!entry.state.isOpen || `${entry.state.count}` !== request)
                return undefined;
        }
        const { proof, values } = result;
        const witness = entry.storage.getWitness(tally.key);
        return this.send(() => entry.contract.finalize(proof, values, witness));
    }

    private getTable(max: bigint) {
        let size = Math.ceil(Math.sqrt(Number(max)));
        size = Math.min(Math.max(size, TABLE_LIMITS.MIN), TABLE_LIMITS.MAX);
        if (!this.table || this.table.size < size)
            this.table = createBabySteps(size);
        return this.table;
    }
}
