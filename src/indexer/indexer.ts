import { Logger } from '@nestjs/common';
import {
    BatchRecord,
    Collection,
    Committee,
    CommitteeContract,
    CommitteeRecord,
    CommitteeRegistryContract,
    CommitteeStorage,
    Dealing,
    EncryptedTotal,
    KeyTree,
    PackedValues,
    QueueSum,
    REQUESTER_STATE_INDEX,
    RegistryStorage,
    RequestContract,
    RequestContractRecord,
    RequestRecord,
    RequestRegistryContract,
    RequestStorage,
    RequesterContract,
    ReservationRecord,
    Response,
    Submission,
    Tally,
    calculateSessionId,
    fetchSubmissions,
} from '@auxo-dev/dkg';
import { Field, Group, PublicKey, Reducer } from 'o1js';
import { ActionLog } from '../chain/action-log';
import { Chain } from '../chain/chain';
import { Config } from '../config/config';
import { BATCH_SIZE, MAX_MEMBERS } from '../constants';
import { ServiceError } from '../errors';
import { Store } from '../store/store';
import {
    CommitteeEntry,
    CommitteeState,
    FinalizedBatch,
    Phase,
    RequestEntry,
    RequestState,
    RequesterEntry,
    RequesterPhase,
} from './types';

const PHASES: Phase[] = ['IDLE', 'OPEN', 'CLOSED'];

const REQUESTER_PHASES: RequesterPhase[] = [
    'IDLE',
    'COLLECTING',
    'STOPPED',
    'PUBLISHED',
];

const isEqual = (a: Field, b: Field) => a.toBigInt() === b.toBigInt();

/**
 * The total of a collection, only from public data
 */
export type CollectedTotal = {
    collection: Collection;
    submissions: Submission[];
    start: Field;
    queue: Field;
    total: EncryptedTotal;
    tally: Tally;
};

/**
 * Copy of all committees and requests. The network is the only source, except
 * for members and keys, which are checked with hashes on the network.
 */
export class Indexer {
    readonly committees = new Map<string, CommitteeEntry>();
    readonly requests = new Map<string, RequestEntry>();
    committeeRegistry = new RegistryStorage();
    requestRegistry = new RegistryStorage(RequestContractRecord.calculateLeaf);
    // Whether both registries match the network
    isSynced = false;
    // Latest known slot
    slot = 0;

    private readonly logger = new Logger(Indexer.name);
    private readonly members = new Map<string, Committee>();
    private readonly totals = new Map<string, CollectedTotal>();

    constructor(
        private readonly config: Config,
        private readonly chain: Chain,
        private readonly store: Store,
    ) {}

    /**
     * Read everything that has changed. An account that can not be read does
     * not affect the others.
     */
    async refresh() {
        try {
            this.slot = await this.chain.getSlot();
            this.isSynced =
                (await this.refreshCommitteeRegistry()) &&
                (await this.refreshRequestRegistry());
        } catch (error) {
            this.isSynced = false;
            this.logger.error(`Can not read the registries: ${error}`);
        }
        for (const entry of this.committeeRegistry.entries())
            await this.refreshAccount(entry.record!, (e) =>
                this.refreshCommittee(e),
            );
        for (const entry of this.requestRegistry.entries())
            await this.refreshAccount(entry.record!, (e) =>
                this.refreshRequest(e),
            );
    }

    private async refreshAccount(
        address: PublicKey,
        refresh: (address: PublicKey) => Promise<void>,
    ) {
        try {
            await refresh(address);
        } catch (error) {
            const id = address.toBase58();
            const entry = this.committees.get(id) ?? this.requests.get(id);
            if (entry) entry.isSynced = false;
            this.logger.error(`Can not read ${id}: ${error}`);
        }
    }

    // ===== Reading =====

    getCommittee(address: string): CommitteeEntry {
        const entry = this.committees.get(address);
        if (!entry)
            throw new ServiceError('NOT_FOUND', 'Unknown committee contract');
        return entry;
    }

    getRequest(address: string): RequestEntry {
        const entry = this.requests.get(address);
        if (!entry)
            throw new ServiceError('NOT_FOUND', 'Unknown request contract');
        return entry;
    }

    /**
     * Before giving data that has to match the network
     */
    requireSynced(...entries: { isSynced: boolean }[]) {
        if (!this.isSynced || entries.some((e) => !e.isSynced))
            throw new ServiceError(
                'NOT_SYNCED',
                'The server does not have the latest state of the network yet',
            );
    }

    /**
     * Members of a committee, undefined if nobody has provided them
     */
    async getMembers(hash?: string): Promise<Committee | undefined> {
        if (!hash) return undefined;
        const known = this.members.get(hash);
        if (known) return known;
        const document = await this.store.members.findOne({ _id: hash });
        if (!document) return undefined;
        const committee = new Committee(
            Committee.fromJSON(document.committee as never),
        );
        this.members.set(hash, committee);
        return committee;
    }

    /**
     * The batch that generated a key, and the key's position in it
     */
    getBatchOf(
        committee: CommitteeEntry,
        key: number,
    ): { batch?: FinalizedBatch; position: number } {
        return {
            batch: committee.batches[Math.floor(key / BATCH_SIZE)],
            position: key % BATCH_SIZE,
        };
    }

    /**
     * Whether enough members have responded to every chunk
     */
    hasEnoughResponses({ state, responses }: RequestEntry): boolean {
        return [...Array(Number(state.tally.chunks)).keys()].every(
            (chunk) => (responses.get(chunk)?.size ?? 0) >= state.threshold,
        );
    }

    getCollection(requester: RequesterEntry): Collection | undefined {
        return [...requester.collections.values()].find(
            (e) => `${e.hash()}` === requester.collection,
        );
    }

    /**
     * Total of the current collection, after it is stopped
     */
    async getTotal({
        address,
        requester,
    }: RequestEntry): Promise<CollectedTotal | undefined> {
        if (!requester) return undefined;
        const id = requester.collection;
        const known = this.totals.get(id);
        if (known) return known;
        const collection = this.getCollection(requester);
        if (!collection) return undefined;
        const { start, queue, submissions, isStopped } = await fetchSubmissions(
            requester.contract.address,
            Field(id),
        );
        if (!isStopped) return undefined;
        const sums = new QueueSum(queue);
        submissions.forEach((e) => sums.add(e));
        const total = sums.toTotal(Number(collection.groups));
        const tally = Tally.from(collection.key, total);
        // Only the latest one of each request contract is needed
        for (const [hash, e] of this.totals)
            if (e.collection.account.equals(address).toBoolean())
                this.totals.delete(hash);
        const result = { collection, submissions, start, queue, total, tally };
        this.totals.set(id, result);
        return result;
    }

    /**
     * Total of the open request, which is the same as on the network
     */
    async getOpenTotal(entry: RequestEntry): Promise<CollectedTotal> {
        const result = await this.getTotal(entry);
        const hash = entry.state.tally.hash(entry.address);
        if (!result || !isEqual(result.tally.hash(entry.address), hash))
            throw new ServiceError(
                'NOT_SYNCED',
                'The total of the request is not known',
            );
        return result;
    }

    // ===== Registries =====

    private async refreshCommitteeRegistry(): Promise<boolean> {
        const contract = new CommitteeRegistryContract(
            this.config.committeeRegistry,
        );
        await this.requireAccount(contract.address);
        const root = contract.root.get();
        if (isEqual(this.committeeRegistry.root, root)) return true;
        const storage = new RegistryStorage();
        this.fillRegistry(storage, await this.chain.fetchEvents(contract));
        if (!isEqual(storage.root, root)) return false;
        this.committeeRegistry = storage;
        this.forget(this.committees, storage);
        return true;
    }

    private async refreshRequestRegistry(): Promise<boolean> {
        const contract = new RequestRegistryContract(
            this.config.requestRegistry,
        );
        await this.requireAccount(contract.address);
        if (
            !contract.committeeRegistry
                .get()
                .equals(this.config.committeeRegistry)
                .toBoolean()
        )
            throw new Error('The registries do not belong together!');
        const root = contract.root.get();
        if (isEqual(this.requestRegistry.root, root)) return true;
        const storage = new RegistryStorage(
            RequestContractRecord.calculateLeaf,
        );
        this.fillRegistry(storage, await this.chain.fetchEvents(contract));
        if (!isEqual(storage.root, root)) return false;
        this.requestRegistry = storage;
        this.forget(this.requests, storage);
        return true;
    }

    private async requireAccount(address: PublicKey) {
        if (!(await this.chain.load(address)))
            throw new Error(`${address.toBase58()} does not exist`);
    }

    private fillRegistry(
        storage: RegistryStorage,
        events: { data: unknown }[],
    ) {
        storage.setMany(
            events.map(({ data }) => {
                const { index, address } = data as CommitteeRecord;
                return [index, address];
            }),
        );
    }

    /**
     * Remove accounts whose creation was reverted
     */
    private forget(entries: Map<string, unknown>, storage: RegistryStorage) {
        const addresses = new Set(
            storage.entries().map((e) => e.record!.toBase58()),
        );
        for (const address of entries.keys())
            if (!addresses.has(address)) entries.delete(address);
    }

    // ===== Committees =====

    private async refreshCommittee(address: PublicKey) {
        const contract = new CommitteeContract(address);
        await this.requireAccount(address);
        const state = this.readCommittee(contract);
        const latest = contract.account.actionState.get();
        const id = address.toBase58();
        let entry = this.committees.get(id);
        if (!entry) {
            entry = {
                address,
                contract,
                state,
                isSynced: false,
                storage: new CommitteeStorage(),
                batches: [],
                reservations: [],
                aborted: [],
                sessions: [],
                log: new ActionLog(state.cursor),
                dealers: new Set(),
            };
            this.committees.set(id, entry);
        }
        entry.state = state;
        entry.isSynced =
            (await this.refreshRecords(entry)) &&
            (await this.refreshDealers(entry, latest));
    }

    private readCommittee(contract: CommitteeContract): CommitteeState {
        const owner = contract.owner.get();
        const hash = contract.committeeHash.get();
        return {
            owner: owner.equals(PublicKey.empty()).toBoolean()
                ? undefined
                : owner.toBase58(),
            settings: contract.settings.get(),
            committeeHash: hash.toBigInt() === 0n ? undefined : `${hash}`,
            phase: PHASES[Number(contract.phase.get())],
            session: Number(contract.session.get()),
            deadline: Number(contract.deadline.get()),
            cursor: contract.cursor.get(),
            batchCount: Number(contract.batchCount.get()),
            batchesRoot: contract.batchesRoot.get(),
            reservedKeys: Number(contract.reservedKeys.get()),
            reservationsRoot: contract.reservationsRoot.get(),
        };
    }

    /**
     * Batches and reservations
     */
    private async refreshRecords(entry: CommitteeEntry): Promise<boolean> {
        const { state, address, sessions } = entry;
        for (let i = sessions.length; i <= state.session; i++)
            sessions.push(calculateSessionId(address, Field(i)).toString());

        const version = [
            state.phase,
            state.session,
            state.batchesRoot,
            state.reservationsRoot,
        ].join();
        const isChanged = entry.version !== version;
        if (isChanged) {
            const events = await this.chain.fetchEvents(entry.contract);
            const find = (type: string) =>
                events.filter((e) => e.type === type);
            const bySession = <T extends { session: number }>(a: T, b: T) =>
                a.session - b.session;
            const keysOf = new Map(
                entry.batches.map((e) => [`${e.record.keyRoot}`, e.keys]),
            );
            entry.batches = find('finalized')
                .map(({ data }) => {
                    const record = data as BatchRecord;
                    return {
                        record,
                        committeeHash: `${record.committeeHash}`,
                        session: sessions.indexOf(`${record.session}`),
                        keys: keysOf.get(`${record.keyRoot}`),
                    };
                })
                .sort(bySession);
            entry.aborted = find('aborted')
                .map(({ data, slot }) => ({
                    session: sessions.indexOf(`${data}`),
                    slot,
                }))
                .sort(bySession);
            entry.reservations = find('reserved')
                .map(({ data }) => data as ReservationRecord)
                .sort((a, b) => Number(a.firstKey) - Number(b.firstKey));
        }
        const hasNewKeys = await this.loadKeys(entry);
        if (!isChanged && !hasNewKeys) return true;

        const storage = new CommitteeStorage();
        for (const { record, keys } of entry.batches)
            if (keys) storage.addBatch(record, keys);
            else storage.batches.append(record);
        entry.reservations.forEach((e) => storage.addReservation(e));
        entry.storage = storage;
        const isCorrect =
            isEqual(storage.batchesRoot, state.batchesRoot) &&
            isEqual(storage.reservationsRoot, state.reservationsRoot);
        entry.version = isCorrect ? version : undefined;
        return isCorrect;
    }

    private async loadKeys(entry: CommitteeEntry): Promise<boolean> {
        const missing = entry.batches.filter((e) => !e.keys);
        if (missing.length === 0) return false;
        const documents = await this.store.batches
            .find(
                {
                    address: entry.address.toBase58(),
                    number: { $in: missing.map((e) => e.session) },
                    points: { $exists: true },
                },
                { projection: { dealings: 0 } },
            )
            .toArray();
        let isFound = false;
        for (const batch of missing) {
            const points = documents.find(
                (e) => e.number === batch.session,
            )?.points;
            if (!points) continue;
            const keys = new KeyTree(
                points.map((e) => e.map(([x, y]) => Group.from(x, y))),
            );
            // The worker for keys corrects it
            if (!isEqual(keys.root, batch.record.keyRoot)) continue;
            batch.keys = keys;
            isFound = true;
        }
        return isFound;
    }

    private async refreshDealers(
        entry: CommitteeEntry,
        latest: Field,
    ): Promise<boolean> {
        const { state, address, sessions } = entry;
        if (!isEqual(entry.log.start, state.cursor))
            entry.log = new ActionLog(state.cursor);
        entry.dealers = new Set();
        if (!(await entry.log.update(this.chain, address, latest)))
            return false;
        if (state.phase === 'IDLE') return true;
        const session = sessions[state.session];
        for (const action of entry.log.actions) {
            if (action.length !== Dealing.sizeInFields()) continue;
            const [actual, hash, dealer] = action.map((e) => `${e}`);
            if (
                actual === session &&
                hash === state.committeeHash &&
                Number(dealer) < MAX_MEMBERS
            )
                entry.dealers.add(Number(dealer));
        }
        return true;
    }

    // ===== Requests =====

    private async refreshRequest(address: PublicKey) {
        const contract = new RequestContract(address);
        await this.requireAccount(address);
        const state = this.readRequest(contract);
        const latest = contract.account.actionState.get();
        const id = address.toBase58();
        let entry = this.requests.get(id);
        if (!entry) {
            entry = {
                address,
                contract,
                state,
                isSynced: false,
                storage: new RequestStorage(),
                tallies: new Map(),
                finished: new Map(),
                log: new ActionLog(Reducer.initialActionState),
                responses: new Map(),
            };
            this.requests.set(id, entry);
        }
        entry.state = state;
        await this.refreshRequester(entry);
        entry.isSynced =
            (await this.refreshResults(entry)) &&
            (await this.refreshResponses(entry, latest));
    }

    private readRequest(contract: RequestContract): RequestState {
        return {
            requester: contract.requester.get(),
            slot: Number(contract.slot.get()),
            committee: contract.committee.get().toBase58(),
            window: Number(contract.window.get()),
            recordsRoot: contract.recordsRoot.get(),
            count: contract.count.get(),
            isOpen: contract.phase.get().toBigInt() === 1n,
            tally: contract.tally.get(),
            keyRoot: contract.keyRoot.get(),
            keyEntry: contract.keyEntry.get(),
            threshold: Number(contract.threshold.get()),
            deadline: Number(contract.deadline.get()),
            expiry: Number(contract.expiry.get()),
        };
    }

    private async refreshResults(entry: RequestEntry): Promise<boolean> {
        const { state } = entry;
        const version = [state.count, state.isOpen, state.recordsRoot].join();
        if (entry.version === version) return true;
        const events = await this.chain.fetchEvents(entry.contract);
        entry.tallies = new Map();
        for (const { type, data } of events) {
            if (type !== 'opened') continue;
            const { request, tally } = data as { request: Field; tally: Tally };
            entry.tallies.set(`${request}`, new Tally(tally));
        }
        entry.finished = new Map();
        for (const { type, data } of events) {
            if (type === 'opened') continue;
            const { record, values } =
                type === 'finalized'
                    ? (data as { record: RequestRecord; values: PackedValues })
                    : { record: data as RequestRecord, values: undefined };
            const tally = entry.tallies.get(`${record.request}`);
            if (!tally) return false;
            entry.finished.set(Number(tally.key), {
                record: new RequestRecord(record),
                values: values && new PackedValues(values).toValues(),
            });
        }
        const storage = new RequestStorage();
        for (const [key, { record }] of entry.finished)
            storage.set(key, record);
        entry.storage = storage;
        const isCorrect =
            isEqual(storage.root, state.recordsRoot) &&
            entry.tallies.size === Number(state.count);
        entry.version = isCorrect ? version : undefined;
        return isCorrect;
    }

    private async refreshResponses(
        entry: RequestEntry,
        latest: Field,
    ): Promise<boolean> {
        const { state, address } = entry;
        entry.responses = new Map();
        if (!(await entry.log.update(this.chain, address, latest)))
            return false;
        for (const action of entry.log.actions) {
            if (action.length !== Response.sizeInFields()) continue;
            const [request, member, chunk] = action;
            if (!isEqual(request, state.count)) continue;
            const members = entry.responses.get(Number(chunk)) ?? new Set();
            members.add(Number(member));
            entry.responses.set(Number(chunk), members);
        }
        return true;
    }

    /**
     * Any contract can be a requester, but totals are only known for the
     * standard one
     */
    private async refreshRequester(entry: RequestEntry) {
        const { requester: address, slot } = entry.state;
        const previous = entry.requester;
        entry.requester = undefined;
        if (slot !== REQUESTER_STATE_INDEX.TALLY) return;
        if (!(await this.chain.load(address))) return;
        const contract = new RequesterContract(address);
        try {
            if (
                !contract.requestContract
                    .get()
                    .equals(entry.address)
                    .toBoolean()
            )
                return;
        } catch {
            // Not a contract, or its state is not a point
            return;
        }
        const collection = `${contract.collection.get()}`;
        const requester: RequesterEntry = {
            contract,
            minimumEntries: Number(contract.minimumEntries.get()),
            phase: REQUESTER_PHASES[Number(contract.phase.get())],
            collection,
            tally: contract.tally.get(),
            collections: previous?.collections ?? new Map(),
        };
        if (collection !== '0' && previous?.collection !== collection) {
            const events = await this.chain.fetchEvents(contract);
            requester.collections = new Map();
            for (const { type, data } of events) {
                if (type !== 'started') continue;
                const started = new Collection(data as Collection);
                requester.collections.set(Number(started.key), started);
            }
            const isKnown = [...requester.collections.values()].some(
                (e) => `${e.hash()}` === collection,
            );
            // Read the events again next time
            if (!isKnown) requester.collection = '';
        }
        entry.requester = requester;
    }
}
