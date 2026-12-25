import {
    Dealing,
    DealingProgram,
    FoldProgram,
    SettlementProgram,
    closingMarker,
    getCountedDealings,
    proveSettlement,
} from '@auxo-dev/dkg';
import { Field, Reducer } from 'o1js';
import { nextActionState } from '../chain/chain';
import { CommitteeEntry } from '../indexer/types';
import { BatchDocument } from '../store/store';
import { Worker } from './worker';

/**
 * Derives the keys of closed batches from their actions, also if someone else
 * has settled them. It needs its own process: proofs are disabled in it, so
 * its results are only correct because they are compared with the network.
 */
export class KeysWorker extends Worker {
    readonly name = 'keys';

    async compile() {
        for (const program of [DealingProgram, FoldProgram, SettlementProgram])
            await program.compile({ proofsEnabled: false });
    }

    async tick() {
        await this.forEach(
            this.services.indexer.committees,
            async (entry, address) => {
                try {
                    await this.update(entry, address);
                } catch (error) {
                    this.logger.error(`Keys of ${address}: ${error}`);
                }
            },
        );
    }

    private async update(entry: CommitteeEntry, address: string) {
        if (!this.services.indexer.isSynced || !entry.isSynced) return;
        const { batches } = this.services.store;
        const { state } = entry;
        const closed =
            state.phase === 'OPEN' ? state.session - 1 : state.session;
        const documents = await batches
            .find({ address }, { projection: { dealings: 0 } })
            .sort({ number: 1 })
            .toArray();
        const isMissing = (number: number) => {
            const document = documents[number - 1];
            const hash = this.getHash(entry, number);
            return (
                document?.number !== number ||
                document.session !== entry.sessions[number] ||
                document.committeeHash !== hash ||
                // Blocks were replaced
                entry.batches.some((e) => e.session === number && !e.keys)
            );
        };
        for (let number = 1; number <= closed; number++) {
            if (this.isStopped) return;
            if (!isMissing(number)) continue;
            const previous = documents[number - 2];
            const start = previous
                ? Field(previous.end)
                : Reducer.initialActionState;
            const document = await this.derive(entry, address, number, start);
            await batches.replaceOne({ _id: document._id }, document, {
                upsert: true,
            });
            documents[number - 1] = document;
        }
        if (documents.length > closed)
            await batches.deleteMany({ address, number: { $gt: closed } });
    }

    /**
     * Committee of a batch, undefined if it was aborted
     */
    private getHash(
        { state, batches }: CommitteeEntry,
        session: number,
    ): string | undefined {
        return state.phase === 'CLOSED' && state.session === session
            ? state.committeeHash
            : batches.find((e) => e.session === session)?.committeeHash;
    }

    private async derive(
        entry: CommitteeEntry,
        address: string,
        number: number,
        start: Field,
    ): Promise<BatchDocument> {
        const session = Field(entry.sessions[number]);
        const marker = closingMarker(session);
        const all = await this.services.chain.fetchActions(
            entry.address,
            start,
        );
        const length = all.findIndex((e) => e.join() === marker.join());
        if (length < 0) throw new Error(`Batch ${number} is not complete`);
        const actions = all.slice(0, length);
        const end = [...actions, marker].reduce(nextActionState, start);
        const committeeHash = this.getHash(entry, number);
        const document: BatchDocument = {
            _id: `${address}:${number}`,
            address,
            number,
            session: `${session}`,
            start: `${start}`,
            end: `${end}`,
            committeeHash,
        };
        const committee = await this.services.indexer.getMembers(committeeHash);
        if (!committee) return document;
        const batch = { session, committee, start };
        document.dealings = getCountedDealings(batch, actions).map((e) =>
            Dealing.toJSON(e),
        );
        const { keys } = await proveSettlement(batch, actions);
        document.points = keys?.points.map((e) =>
            e.map(({ x, y }): [string, string] => [`${x}`, `${y}`]),
        );
        const record = entry.batches.find((e) => e.session === number)?.record;
        if (record && `${keys?.root}` !== `${record.keyRoot}`)
            throw new Error(`Batch ${number} has other keys on the network`);
        this.logger.log(`Derived the keys of batch ${number} of ${address}`);
        return document;
    }
}
