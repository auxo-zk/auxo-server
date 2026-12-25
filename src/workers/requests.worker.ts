import {
    CombinationProgram,
    CommitteeRoots,
    DecryptionProgram,
    QueueProgram,
    REQUEST_LIMITS,
    RequestContract,
    ResponseProgram,
} from '@auxo-dev/dkg';
import { UInt32 } from 'o1js';
import { RequestEntry } from '../indexer/types';
import { DEADLINE_DELAY } from './batches.worker';
import { Worker } from './worker';

/**
 * Compile everything that the methods of a request contract verify
 * @returns Key for proofs of members
 */
export async function compileRequest() {
    const { verificationKey } = await ResponseProgram.compile();
    await QueueProgram.compile();
    await CombinationProgram.compile();
    await DecryptionProgram.compile();
    await RequestContract.compile();
    return verificationKey;
}

/**
 * Opens requests, and relays responses until there are enough
 */
export class RequestsWorker extends Worker {
    readonly name = 'requests';

    async compile() {
        this.services.verifier.setKey(await compileRequest());
    }

    async tick() {
        await this.handleSubmissions('response');
        await this.forEach(this.services.indexer.requests, (entry, address) =>
            this.handleRequest(entry, address),
        );
    }

    private async handleRequest(entry: RequestEntry, address: string) {
        const { indexer } = this.services;
        const { state, contract, requester } = entry;
        if (!indexer.isSynced || !entry.isSynced) return;
        if (!state.isOpen) {
            if (requester?.phase === 'PUBLISHED')
                await this.runJob(
                    address,
                    'request',
                    `${requester.tally}`,
                    () => this.open(entry),
                );
            return;
        }
        // Another worker decrypts it
        if (indexer.hasEnoughResponses(entry)) return;
        const { deadline, expiry, count } = state;
        if (indexer.slot > expiry)
            await this.runJob(address, 'expire', `${count}`, () => {
                const witness = entry.storage.getWitness(state.tally.key);
                return this.send(() => contract.expire(witness));
            });
        // The first possible slot is DEADLINE_DELAY - OPEN_DELAY from now
        else if (indexer.slot > deadline + REQUEST_LIMITS.QUIET_PERIOD + 5)
            await this.runJob(address, 'extend', `${count}:${deadline}`, () =>
                this.send(() => contract.extend(this.getDeadline(entry))),
            );
    }

    private getDeadline({ state }: RequestEntry): UInt32 {
        return UInt32.from(
            this.services.indexer.slot + state.window + DEADLINE_DELAY,
        );
    }

    private async open(entry: RequestEntry): Promise<string | undefined> {
        const { indexer } = this.services;
        const { address, contract, requester, state, storage } = entry;
        // It is already finished
        const collection = indexer.getCollection(requester!);
        if (collection && storage.getLeaf(collection.key).toBigInt() !== 0n)
            return undefined;
        const result = await indexer.getTotal(entry);
        if (!result) throw new Error('The total is not known');
        const { tally } = result;
        if (`${tally.hash(address)}` !== `${requester!.tally}`)
            throw new Error('The published total is different');
        const key = Number(tally.key);
        const committee = indexer.getCommittee(state.committee);
        if (!committee.isSynced) throw new Error('The committee is not synced');
        const { batch } = indexer.getBatchOf(committee, key);
        const members = await indexer.getMembers(batch?.committeeHash);
        if (!batch?.keys || !members)
            throw new Error('Keys or members of the batch are not known');
        const { batchesRoot, reservationsRoot } = committee.storage;
        return this.send(() =>
            contract.open(
                tally,
                new CommitteeRoots({ batchesRoot, reservationsRoot }),
                committee.storage.getReservedKey(key),
                members,
                storage.getWitness(key),
                this.getDeadline(entry),
            ),
        );
    }
}
