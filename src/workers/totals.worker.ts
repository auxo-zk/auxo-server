import {
    EncryptionBatchProgram,
    EncryptionProgram,
    QueueSum,
    RequesterContract,
    SumProgram,
    SumProof,
    TotalProgram,
    TotalProof,
    proveSum,
    proveTotal,
} from '@auxo-dev/dkg';
import { RequestEntry } from '../indexer/types';
import { Worker } from './worker';

/**
 * Publishes the totals of stopped collections
 */
export class TotalsWorker extends Worker {
    readonly name = 'totals';
    private readonly proofs = new Map<
        string,
        { collection: string; sum: SumProof; total: TotalProof }
    >();

    async compile() {
        for (const program of [
            EncryptionProgram,
            EncryptionBatchProgram,
            SumProgram,
            TotalProgram,
        ])
            await program.compile();
        await RequesterContract.compile();
    }

    async tick() {
        await this.forEach(
            this.services.indexer.requests,
            async (entry, address) => {
                const { requester } = entry;
                if (!this.services.indexer.isSynced) return;
                if (requester?.phase !== 'STOPPED') return;
                await this.runJob(address, 'total', requester.collection, () =>
                    this.publish(entry, address),
                );
            },
        );
    }

    private async publish(
        entry: RequestEntry,
        address: string,
    ): Promise<string | undefined> {
        const result = await this.services.indexer.getTotal(entry);
        if (!result) throw new Error('The collection is not known');
        const { collection, submissions, start, queue } = result;
        // The use case can start another collection instead
        if (submissions.length === 0) return undefined;
        const { contract, minimumEntries, collection: id } = entry.requester!;
        let proofs = this.proofs.get(address);
        if (proofs?.collection !== id) {
            const sums = new QueueSum(queue);
            const sum = await proveSum(sums, submissions);
            const { proof: total } = await proveTotal(sums, {
                minimum: minimumEntries,
                groups: Number(collection.groups),
            });
            proofs = { collection: id, sum, total };
            this.proofs.set(address, proofs);
            await this.refresh();
            const { requester } = entry;
            if (requester?.phase !== 'STOPPED' || requester.collection !== id)
                return undefined;
        }
        const { sum, total } = proofs;
        return this.send(() =>
            contract.publishTotal(collection, start, sum, total),
        );
    }
}
