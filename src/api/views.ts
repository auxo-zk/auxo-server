import {
    BatchTask,
    CONFIRMATION_DELAY,
    Committee,
    CommitteeWitness,
    Dealing,
    GROUP_SIZE,
    CHUNK_SIZE,
    REQUEST_LIMITS,
    RequestTask,
    ReservationWitness,
} from '@auxo-dev/dkg';
import { Group, PublicKey } from 'o1js';
import { Config } from '../config/config';
import { BATCH_SIZE } from '../constants';
import { ServiceError } from '../errors';
import { Indexer } from '../indexer/indexer';
import { CommitteeEntry, RequestEntry } from '../indexer/types';
import { Store } from '../store/store';

export type MemberInfo = { position: number; publicKey: string };

export type CommitteeInfo = {
    address: string;
    isServed: boolean;
    owner: string | null;
    committeeHash: string | null;
    threshold: number | null;
    members: MemberInfo[] | null;
    settings: {
        window: number;
        poolLimit: number;
        reserveMode: 'OWNER' | 'PAID';
        price: string;
        treasury: string;
    };
    batchCount: number;
    reservedKeys: number;
    batch: {
        phase: 'OPEN' | 'CLOSED';
        session: string;
        deadline: number;
        dealers: number[];
    } | null;
};

export type KeyInfo = {
    index: number;
    publicKey: string;
    customer: string | null;
};

export type RequestInfo = {
    address: string;
    committee: string;
    key: number;
    members: MemberInfo[] | null;
    status: 'OPEN' | 'FINALIZED' | 'EXPIRED';
    threshold: number;
    chunks: number;
    availableFrom: number;
    deadline: number;
    responses: { position: number; chunks: number[] }[];
};

const toBase58 = (key: Group) => PublicKey.fromGroup(key).toBase58();

const toMembers = (committee?: Committee): MemberInfo[] | null =>
    committee
        ? committee.keys
              .slice(0, Number(committee.N))
              .map((e, position) => ({ position, publicKey: toBase58(e) }))
        : null;

const includes = (members: MemberInfo[] | null, member?: string) =>
    !member || !!members?.some((e) => e.publicKey === member);

/**
 * Everything that the API returns, see section 4 of the handoff
 */
export class Views {
    constructor(
        private readonly config: Config,
        private readonly indexer: Indexer,
        private readonly store: Store,
    ) {}

    // ===== Committees =====

    async getCommittees(member?: string): Promise<CommitteeInfo[]> {
        const result: CommitteeInfo[] = [];
        for (const entry of this.indexer.committees.values())
            result.push(await this.toCommitteeInfo(entry));
        return result.filter((e) => includes(e.members, member));
    }

    getCommittee(address: string): Promise<CommitteeInfo> {
        return this.toCommitteeInfo(this.indexer.getCommittee(address));
    }

    private async toCommitteeInfo({
        address,
        state,
        sessions,
        dealers,
    }: CommitteeEntry): Promise<CommitteeInfo> {
        const { settings, phase } = state;
        const committee = await this.indexer.getMembers(state.committeeHash);
        const id = address.toBase58();
        return {
            address: id,
            isServed: this.config.isServed(id),
            owner: state.owner ?? null,
            committeeHash: state.committeeHash ?? null,
            threshold: committee ? Number(committee.T) : null,
            members: toMembers(committee),
            settings: {
                window: Number(settings.window),
                poolLimit: Number(settings.poolLimit),
                reserveMode:
                    settings.reserveMode.toBigInt() === 0n ? 'OWNER' : 'PAID',
                price: `${settings.price}`,
                treasury: settings.treasury.toBase58(),
            },
            batchCount: state.batchCount,
            reservedKeys: state.reservedKeys,
            batch:
                phase === 'IDLE'
                    ? null
                    : {
                          phase,
                          session: sessions[state.session],
                          deadline: state.deadline,
                          dealers: [...dealers].sort((a, b) => a - b),
                      },
        };
    }

    async getBatchTask(address: string) {
        const entry = this.indexer.getCommittee(address);
        this.indexer.requireSynced(entry);
        if (entry.state.phase !== 'OPEN')
            throw new ServiceError('NOT_FOUND', 'No batch is open');
        const members = await this.indexer.getMembers(
            entry.state.committeeHash,
        );
        if (!members)
            throw new ServiceError('NOT_FOUND', 'The members are not known');
        return new BatchTask(
            entry.address,
            members,
            this.indexer.committeeRegistry.getAccountWitness(entry.address),
        ).toJSON();
    }

    getKeys(address: string): KeyInfo[] {
        const { batches, reservations } = this.indexer.getCommittee(address);
        return batches.flatMap(({ keys }, batch) =>
            (keys?.publicKeys ?? []).map((key, position) => {
                const index = batch * BATCH_SIZE + position;
                const reservation = reservations.find(
                    (e) =>
                        index >= Number(e.firstKey) &&
                        index < Number(e.firstKey) + Number(e.count),
                );
                return {
                    index,
                    publicKey: toBase58(key),
                    customer: reservation?.customer.toBase58() ?? null,
                };
            }),
        );
    }

    getNextCommitteeWitness() {
        this.indexer.requireSynced();
        return CommitteeWitness.toJSON(
            this.indexer.committeeRegistry.getNextWitness(),
        );
    }

    getNextReservationWitness(address: string) {
        const entry = this.indexer.getCommittee(address);
        this.indexer.requireSynced(entry);
        return ReservationWitness.toJSON(entry.storage.getReservationWitness());
    }

    /**
     * Only the hash of a committee is on the network, so anyone can provide
     * its members
     */
    async setMembers(address: string, json: unknown) {
        const entry = this.indexer.getCommittee(address);
        let committee: Committee;
        let hash: string;
        try {
            committee = new Committee(Committee.fromJSON(json as never));
            if (committee.keys.length !== Committee.fromKeys(1, []).keys.length)
                throw new Error();
            hash = `${committee.hash()}`;
        } catch {
            throw new ServiceError('INVALID', 'The committee can not be read');
        }
        const isKnown =
            entry.state.committeeHash === hash ||
            entry.batches.some((e) => e.committeeHash === hash);
        if (!isKnown)
            throw new ServiceError(
                'INVALID',
                'The committee is not the one on the network',
            );
        await this.store.members.updateOne(
            { _id: hash },
            { $setOnInsert: { committee: Committee.toJSON(committee) } },
            { upsert: true },
        );
    }

    // ===== Requests =====

    async getRequests(
        committee?: string,
        member?: string,
    ): Promise<RequestInfo[]> {
        const result: RequestInfo[] = [];
        for (const entry of this.indexer.requests.values()) {
            if (committee && entry.state.committee !== committee) continue;
            const info = await this.toRequestInfo(entry);
            if (info && includes(info.members, member)) result.push(info);
        }
        return result;
    }

    async getRequest(address: string): Promise<RequestInfo> {
        const info = await this.toRequestInfo(this.indexer.getRequest(address));
        if (!info) throw new ServiceError('NOT_FOUND', 'No request was opened');
        return info;
    }

    /**
     * The batch that generated the key of the latest request
     */
    private getBatch({ state }: RequestEntry) {
        const committee = this.indexer.committees.get(state.committee);
        return committee
            ? {
                  committee,
                  ...this.indexer.getBatchOf(
                      committee,
                      Number(state.tally.key),
                  ),
              }
            : undefined;
    }

    private async toRequestInfo(
        entry: RequestEntry,
    ): Promise<RequestInfo | undefined> {
        const { address, state, responses, finished } = entry;
        if (state.count.toBigInt() === 0n) return undefined;
        const key = Number(state.tally.key);
        const hash = this.getBatch(entry)?.batch?.committeeHash;
        const chunksOf = new Map<number, number[]>();
        for (const [chunk, members] of [...responses].sort(([a], [b]) => a - b))
            for (const position of members)
                chunksOf.set(position, [
                    ...(chunksOf.get(position) ?? []),
                    chunk,
                ]);
        return {
            address: address.toBase58(),
            committee: state.committee,
            key,
            members: toMembers(await this.indexer.getMembers(hash)),
            status: state.isOpen
                ? 'OPEN'
                : finished.get(key)?.values
                  ? 'FINALIZED'
                  : 'EXPIRED',
            threshold: state.threshold,
            chunks: Number(state.tally.chunks),
            availableFrom:
                state.expiry - REQUEST_LIMITS.EXPIRY + CONFIRMATION_DELAY,
            deadline: state.deadline,
            responses: [...chunksOf]
                .sort(([a], [b]) => a - b)
                .map(([position, chunks]) => ({ position, chunks })),
        };
    }

    async getRequestTask(address: string, position: number) {
        const { indexer } = this;
        const entry = indexer.getRequest(address);
        const { batch, committee, position: key } = this.getBatch(entry) ?? {};
        indexer.requireSynced(entry);
        if (!entry.state.isOpen)
            throw new ServiceError('NOT_FOUND', 'No request is open');
        const members = await indexer.getMembers(batch?.committeeHash);
        const document =
            batch &&
            (await this.store.batches.findOne({
                address: entry.state.committee,
                number: batch.session,
            }));
        if (!committee || !members || !batch?.keys || !document?.dealings)
            throw new ServiceError(
                'NOT_SYNCED',
                'The members or dealings of the key are not known yet',
            );
        if (position >= Number(members.N))
            throw new ServiceError('INVALID', 'Incorrect position');
        const { total } = await indexer.getOpenTotal(entry);
        return new RequestTask({
            address: entry.address,
            witness: indexer.requestRegistry.getAccountWitness(entry.address),
            committee: members,
            dealings: document.dealings.map(
                (e) => new Dealing(Dealing.fromJSON(e)),
            ),
            keyWitness: batch.keys.getKeyWitness(key!, position + 1),
            points: total.R,
        }).toJSON();
    }

    getResult(address: string, key: number) {
        const { finished, tallies, requester } =
            this.indexer.getRequest(address);
        const { values, record } = finished.get(key) ?? {};
        if (!values || !record)
            throw new ServiceError('NOT_FOUND', 'There is no result');
        const collection = requester?.collections.get(key);
        const length = collection
            ? Number(collection.groups) * GROUP_SIZE
            : Number(tallies.get(`${record.request}`)!.chunks) * CHUNK_SIZE;
        return { key, values: values.slice(0, length).map((e) => `${e}`) };
    }

    getNextRequestWitness(committee: string) {
        const { address } = this.indexer.getCommittee(committee);
        this.indexer.requireSynced();
        const { committeeRegistry, requestRegistry } = this.indexer;
        return {
            registryRoot: `${committeeRegistry.root}`,
            committeeWitness: CommitteeWitness.toJSON(
                committeeRegistry.getAccountWitness(address),
            ),
            witness: CommitteeWitness.toJSON(requestRegistry.getNextWitness()),
        };
    }
}
