import {
    CommitteeContract,
    CommitteeSettings,
    DealingProgram,
    FoldProgram,
    SettlementProgram,
    SettlementProof,
    fetchBatchActions,
    proveSettlement,
} from '@auxo-dev/dkg';
import { Field, UInt32 } from 'o1js';
import { BATCH_SIZE } from '../constants';
import { CommitteeEntry } from '../indexer/types';
import { Worker } from './worker';

/**
 * Slots until the transaction of a new deadline has to be included. The
 * contracts accept at most OPEN_DELAY, but the known slot can be late.
 */
export const DEADLINE_DELAY = 15;

/**
 * Opens batches, relays dealings and stores the result
 */
export class BatchesWorker extends Worker {
    readonly name = 'batches';
    // They take minutes, so they are kept until the transaction is included
    private readonly settlements = new Map<
        string,
        { session: string; proof: SettlementProof; isSuccessful: boolean }
    >();

    async compile() {
        const { verificationKey } = await DealingProgram.compile();
        this.services.verifier.setKey(verificationKey);
        await FoldProgram.compile();
        await SettlementProgram.compile();
        await CommitteeContract.compile();
    }

    async tick() {
        await this.handleSubmissions('dealing');
        await this.forEach(this.services.indexer.committees, (entry, address) =>
            this.handleBatch(entry, address),
        );
    }

    private async handleBatch(entry: CommitteeEntry, address: string) {
        const { indexer } = this.services;
        const { state } = entry;
        if (!indexer.isSynced || !entry.isSynced) return;
        if (state.phase !== 'IDLE') await this.rememberSettings(entry);
        const id = `${state.session}:${state.phase}`;
        if (state.phase === 'IDLE') {
            if (await this.canOpen(entry))
                await this.runJob(address, 'open', id, () => this.open(entry));
        } else if (state.phase === 'OPEN') {
            if (indexer.slot > state.deadline)
                await this.runJob(address, 'close', id, () =>
                    this.send(() => entry.contract.close()),
                );
        } else
            await this.runJob(address, 'settle', id, () => this.settle(entry));
    }

    private async canOpen(entry: CommitteeEntry): Promise<boolean> {
        const { state } = entry;
        const hasSpace =
            (state.batchCount + 1) * BATCH_SIZE <=
            state.reservedKeys + Number(state.settings.poolLimit);
        if (!state.committeeHash || !hasSpace) return false;
        // Without members, the batch could not be settled
        if (!(await this.services.indexer.getMembers(state.committeeHash)))
            return false;
        return (await this.getOpenSlot(entry)) <= this.services.indexer.slot;
    }

    /**
     * After a failed batch, wait before the next one. Otherwise the server
     * pays for failures forever, and the owner can not change the members.
     */
    private async getOpenSlot(entry: CommitteeEntry): Promise<number> {
        const { config, store } = this.services;
        const last = entry.state.session;
        let failures = 0;
        const sessions = new Set(entry.aborted.map((e) => e.session));
        while (sessions.has(last - failures)) failures++;
        if (failures === 0) return 0;
        // The owner has already changed something
        const known = await store.settings.findOne({
            _id: entry.address.toBase58(),
        });
        if (known?.session === last && known.value !== toText(entry)) return 0;
        const wait = Math.min(
            config.abortedWait * 2 ** (failures - 1),
            config.abortedWaitMax,
        );
        return entry.aborted.find((e) => e.session === last)!.slot + wait;
    }

    /**
     * Members and settings can not change during a batch
     */
    private async rememberSettings(entry: CommitteeEntry) {
        const { session } = entry.state;
        await this.services.store.settings.updateOne(
            { _id: entry.address.toBase58() },
            { $set: { session, value: toText(entry) } },
            { upsert: true },
        );
    }

    private open({ contract, state }: CommitteeEntry) {
        const deadline =
            this.services.indexer.slot +
            Number(state.settings.window) +
            DEADLINE_DELAY;
        return this.send(() => contract.open(UInt32.from(deadline)));
    }

    private async settle(entry: CommitteeEntry): Promise<string | undefined> {
        const { indexer } = this.services;
        const { address, contract, state, sessions } = entry;
        const id = address.toBase58();
        const session = sessions[state.session];
        let settlement = this.settlements.get(id);
        if (settlement?.session !== session) {
            const committee = await indexer.getMembers(state.committeeHash);
            if (!committee) throw new Error('The members are not known');
            const batch = {
                session: Field(session),
                committee,
                start: state.cursor,
            };
            const { proof, keys } = await proveSettlement(
                batch,
                await fetchBatchActions(address, state.cursor, batch.session),
            );
            settlement = { session, proof, isSuccessful: !!keys };
            this.settlements.set(id, settlement);
            // Someone else could have settled it in the meantime
            await this.refresh();
            const { phase, session: current } = entry.state;
            if (phase !== 'CLOSED' || sessions[current] !== session)
                return undefined;
        }
        const { proof, isSuccessful } = settlement;
        return this.send(() =>
            isSuccessful
                ? contract.finalize(proof, entry.storage.getBatchWitness())
                : contract.abort(proof),
        );
    }
}

const toText = ({ state }: CommitteeEntry): string =>
    [state.committeeHash, ...CommitteeSettings.toFields(state.settings)].join();
