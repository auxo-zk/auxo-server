import {
    BatchTask,
    CombinationProgram,
    Committee,
    CommitteeContract,
    CommitteeRegistryContract,
    CommitteeSettings,
    CommitteeWitness,
    DealingProgram,
    DecryptionProgram,
    EncryptionBatchProgram,
    EncryptionProgram,
    FoldProgram,
    Member,
    NextKey,
    QueueProgram,
    REQUESTER_STATE_INDEX,
    RequestContractConfig,
    RequestRegistryContract,
    RequestTask,
    RequesterContract,
    ReservationWitness,
    ReserveMode,
    ResponseProgram,
    SettlementProgram,
    SumProgram,
    TotalProgram,
    deployRequester,
    getCommitteeVerificationKey,
    getRequestVerificationKey,
    proveBatch,
    proveEncryption,
} from '@auxo-dev/dkg';
import { INestApplication } from '@nestjs/common';
import {
    AccountUpdate,
    Field,
    Mina,
    PrivateKey,
    PublicKey,
    SmartContract,
    UInt32,
    UInt64,
} from 'o1js';
import request from 'supertest';
import { createApi } from '../../src/api/app';
import { Chain } from '../../src/chain/chain';
import { completeHistory } from '../../src/chain/history';
import { Config } from '../../src/config/config';
import { createServices } from '../../src/services';
import { ProofVerifier } from '../../src/submissions/verifier';
import { BatchesWorker } from '../../src/workers/batches.worker';
import { DecryptionWorker } from '../../src/workers/decryption.worker';
import { KeysWorker } from '../../src/workers/keys.worker';
import { RequestsWorker } from '../../src/workers/requests.worker';
import { TotalsWorker } from '../../src/workers/totals.worker';
import { Services } from '../../src/workers/worker';
import { TestDatabase } from './database';
import { UseCase } from './use-case';

export const WINDOW = 100;

type Network = Awaited<ReturnType<typeof Mina.LocalBlockchain>>;

// Much smaller than on a real network, so tests need many queries
const ARCHIVE_RANGE = 50;
const FINALITY = 30;

const getHeight = (network: Network) =>
    Number(network.getNetworkState().blockchainLength);

/**
 * Local networks return everything. Make them as limited as archive nodes.
 */
function limitArchive(network: Network) {
    const { fetchEvents, fetchActions, sendTransaction } = network;
    const heights = new Map<string, number>();
    const getRange = (from?: number, to?: number) => {
        if (from && to && to - from > ARCHIVE_RANGE)
            throw new Error('The block range is too large');
        const start = from || getHeight(network) - ARCHIVE_RANGE;
        const end = to ?? (from ? from + ARCHIVE_RANGE : Infinity);
        return (height: number) => height >= start && height < end;
    };
    const send = async (
        ...[transaction]: Parameters<typeof sendTransaction>
    ) => {
        const result = await sendTransaction.call(network, transaction);
        for (const { body } of transaction.transaction.accountUpdates)
            for (const { hash } of network.getActions(body.publicKey))
                if (!heights.has(hash)) heights.set(hash, getHeight(network));
        return result;
    };
    network.sendTransaction = send as typeof sendTransaction;
    const readEvents: ReturnType<typeof Mina.Network>['fetchEvents'] = async (
        address,
        tokenId,
        options,
    ) => {
        const events = await fetchEvents(address, tokenId);
        const isInRange = getRange(
            options?.from && Number(options.from),
            options?.to && Number(options.to),
        );
        const result = events.filter((e: { blockHeight: UInt32 }) =>
            isInRange(Number(e.blockHeight)),
        );
        // It reverses its own data every time
        events.reverse();
        return result;
    };
    network.fetchEvents = readEvents;
    network.fetchActions = async (address, _, tokenId, from, to) => {
        const actions = await fetchActions.call(
            network,
            address,
            undefined,
            tokenId,
        );
        if (!Array.isArray(actions)) return actions;
        const isInRange = getRange(from, to);
        return actions.filter((e) => isInRange(heights.get(e.hash)!));
    };
}

/**
 * The server's access to a local network
 */
export class LocalChain extends Chain {
    // Data of the archive node can be late
    isArchiveLate = false;
    sent = 0;
    // Transactions that are lost instead of being included
    lose = 0;

    constructor(
        config: Config,
        readonly network: Network,
    ) {
        super(config);
        limitArchive(network);
        completeHistory(network, {
            startBlock: config.startBlock,
            range: config.archiveRange,
            getFinalBlock: async () => getHeight(network) - FINALITY,
        });
    }

    connect() {
        Mina.setActiveInstance(this.network);
    }

    async load(address: PublicKey) {
        return Mina.hasAccount(address);
    }

    async getSlot() {
        const { globalSlotSinceGenesis } = this.network.getNetworkState();
        return Number(globalSlotSinceGenesis);
    }

    async fetchActions(...args: Parameters<Chain['fetchActions']>) {
        return this.isArchiveLate ? [] : super.fetchActions(...args);
    }

    async send(...args: Parameters<Chain['send']>) {
        if (this.lose > 0) {
            this.lose--;
            return 'lost';
        }
        const hash = await super.send(...args);
        this.sent++;
        return hash;
    }
}

/**
 * Proofs are disabled, so tests decide which ones are correct
 */
export class TestVerifier extends ProofVerifier {
    isCorrect = true;

    async verify() {
        return this.isCorrect;
    }
}

/**
 * A server with its workers on a local network. Everything that users do goes
 * through the HTTP API or transactions.
 */
export class Environment {
    slot = 1000;
    readonly owner: Mina.TestPublicKey;
    readonly user: Mina.TestPublicKey;
    readonly workers: {
        batches: BatchesWorker;
        keys: KeysWorker;
        totals: TotalsWorker;
        requests: RequestsWorker;
        decryption: DecryptionWorker;
    };

    private constructor(
        readonly database: TestDatabase,
        readonly network: Network,
        readonly chain: LocalChain,
        readonly verifier: TestVerifier,
        readonly services: Services,
        readonly app: INestApplication,
        readonly registries: { committees: PrivateKey; requests: PrivateKey },
    ) {
        [this.owner, this.user] = network.testAccounts;
        this.workers = {
            batches: new BatchesWorker(services),
            keys: new KeysWorker(services),
            totals: new TotalsWorker(services),
            requests: new RequestsWorker(services),
            decryption: new DecryptionWorker(services),
        };
    }

    static async start(
        settings: { [name: string]: string } = {},
    ): Promise<Environment> {
        for (const program of [
            DealingProgram,
            FoldProgram,
            SettlementProgram,
            ResponseProgram,
            QueueProgram,
            CombinationProgram,
            DecryptionProgram,
            EncryptionProgram,
            EncryptionBatchProgram,
            SumProgram,
            TotalProgram,
        ])
            await program.compile({ proofsEnabled: false });
        const database = await TestDatabase.start();
        try {
            return await this.create(database, settings);
        } catch (error) {
            await database.stop();
            throw error;
        }
    }

    private static async create(
        database: TestDatabase,
        settings: { [name: string]: string },
    ): Promise<Environment> {
        const network = await Mina.LocalBlockchain({ proofsEnabled: false });
        const registries = {
            committees: PrivateKey.random(),
            requests: PrivateKey.random(),
        };
        const payer = (i: number) => network.testAccounts[i].key.toBase58();
        const config = new Config({
            MINA_URL: 'local',
            ARCHIVE_URL: 'local',
            DB: database.url,
            COMMITTEE_REGISTRY: registries.committees.toPublicKey().toBase58(),
            REQUEST_REGISTRY: registries.requests.toPublicKey().toBase58(),
            FEE_PAYER_BATCHES: payer(2),
            FEE_PAYER_TOTALS: payer(2),
            FEE_PAYER_REQUESTS: payer(2),
            FEE_PAYER_DECRYPTION: payer(2),
            // Tests update it themselves
            POLL_INTERVAL: `${10 ** 9}`,
            ARCHIVE_RANGE: `${ARCHIVE_RANGE}`,
            ...settings,
        });
        const chain = new LocalChain(config, network);
        const verifier = new TestVerifier();
        const services = await createServices(config, chain, verifier);
        const app = await createApi(services);
        await app.init();
        const test = new Environment(
            database,
            network,
            chain,
            verifier,
            services,
            app,
            registries,
        );
        test.wait(0);
        await test.deploy();
        return test;
    }

    async stop() {
        await this.app.close();
        await this.services.store.close();
        await this.database.stop();
    }

    // ===== Network =====

    wait(slots: number) {
        this.slot += slots;
        this.network.setGlobalSlot(this.slot);
        this.network.setBlockchainLength(UInt32.from(this.slot - 900));
    }

    async send(
        sender: Mina.TestPublicKey,
        call: () => Promise<void>,
        keys: PrivateKey[] = [],
    ) {
        const transaction = await Mina.transaction(sender, call);
        await transaction.prove();
        await transaction.sign([sender.key, ...keys]).send();
    }

    private async deploy() {
        const { committees, requests } = this.registries;
        const committeeRegistry = committees.toPublicKey();
        await this.send(
            this.owner,
            async () => {
                AccountUpdate.fundNewAccount(this.owner, 2);
                await new CommitteeRegistryContract(committeeRegistry).deploy();
                await new RequestRegistryContract(
                    requests.toPublicKey(),
                ).deploy({ committeeRegistry });
            },
            [committees, requests],
        );
        await this.refresh();
    }

    // ===== Server =====

    refresh() {
        return this.services.indexer.refresh();
    }

    /**
     * One update of a worker, a slot later
     */
    async run(name: keyof Environment['workers']) {
        this.wait(1);
        await this.refresh();
        await this.workers[name].tick();
        await this.refresh();
    }

    async get(path: string, status = 200) {
        const response = await request(this.app.getHttpServer()).get(path);
        expect([path, response.status, response.body?.code]).toEqual([
            path,
            status,
            status === 200 ? undefined : expect.any(String),
        ]);
        return response.body;
    }

    async write(
        method: 'post' | 'put',
        path: string,
        body: object,
        status = 202,
    ) {
        const response = await request(this.app.getHttpServer())
            [method](path)
            .send(body);
        expect([path, response.status]).toEqual([path, status]);
        return response.body;
    }

    async getStatus(id: string): Promise<string> {
        return (await this.get(`/submissions/${id}`)).status;
    }

    createMember(key: PrivateKey) {
        const { committees, requests } = this.registries;
        return new Member(key, {
            committees: committees.toPublicKey(),
            requests: requests.toPublicKey(),
        });
    }
}

/**
 * A committee contract, controlled by its owner
 */
export class TestCommittee {
    readonly key = PrivateKey.random();
    readonly address = this.key.toPublicKey().toBase58();
    readonly contract = new CommitteeContract(this.key.toPublicKey());
    keys: PrivateKey[] = [];
    committee!: Committee;

    constructor(readonly test: Environment) {}

    get path() {
        return `/committees/${this.address}`;
    }

    async create(poolLimit = 14) {
        const { test, key } = this;
        const witness = CommitteeWitness.fromJSON(
            await test.get('/committees/next-witness'),
        );
        await test.send(
            test.owner,
            async () => {
                AccountUpdate.fundNewAccount(test.owner);
                await new CommitteeRegistryContract(
                    test.registries.committees.toPublicKey(),
                ).create(
                    key.toPublicKey(),
                    test.owner,
                    new CommitteeSettings({
                        window: UInt32.from(WINDOW),
                        poolLimit: UInt32.from(poolLimit),
                        reserveMode: ReserveMode.OWNER,
                        price: UInt64.zero,
                        treasury: PublicKey.empty(),
                    }),
                    getCommitteeVerificationKey(),
                    witness as CommitteeWitness,
                );
            },
            [key],
        );
        await test.refresh();
    }

    async setMembers(T: number, keys: PrivateKey[]) {
        const committee = Committee.fromKeys(
            T,
            keys.map((e) => e.toPublicKey().toGroup()),
        );
        await this.test.send(this.test.owner, () =>
            this.contract.setCommittee(committee),
        );
        this.keys = keys;
        this.committee = committee;
        await this.test.refresh();
    }

    upload(committee = this.committee, status = 204) {
        return this.test.write(
            'put',
            `${this.path}/members`,
            { committee: Committee.toJSON(committee) },
            status,
        );
    }

    async createDealing(position: number) {
        const task = BatchTask.fromJSON(
            await this.test.get(`${this.path}/batch-task`),
        );
        const member = this.test.createMember(this.keys[position]);
        return (await member.deal(task)).toJSON();
    }

    async deal(position: number): Promise<string> {
        const body = await this.createDealing(position);
        const { id } = await this.test.write(
            'post',
            `${this.path}/dealings`,
            body,
        );
        return id;
    }

    /**
     * A complete batch, until the server knows its keys
     */
    async generateKeys(dealers: number[]) {
        const { test } = this;
        await test.run('batches');
        for (const position of dealers) await this.deal(position);
        await test.run('batches');
        test.wait(WINDOW + 20);
        await test.run('batches');
        await test.run('batches');
        await test.run('keys');
    }

    async reserve(customer: PublicKey, count: number) {
        const { test } = this;
        const witness = ReservationWitness.fromJSON(
            await test.get(`${this.path}/next-reservation-witness`),
        );
        await test.send(test.owner, () =>
            this.contract.reserveKey(
                customer,
                UInt32.from(count),
                witness as ReservationWitness,
            ),
        );
        await test.refresh();
    }
}

/**
 * A use case with its request contract
 */
export class TestRequest {
    readonly keys = {
        request: PrivateKey.random(),
        requester: PrivateKey.random(),
        useCase: PrivateKey.random(),
    };
    readonly address = this.keys.request.toPublicKey().toBase58();
    readonly requester = new RequesterContract(
        this.keys.requester.toPublicKey(),
    );
    readonly useCase = new UseCase(this.keys.useCase.toPublicKey());

    constructor(
        readonly test: Environment,
        readonly committee: TestCommittee,
    ) {}

    get path() {
        return `/requests/${this.address}`;
    }

    async create() {
        const { test, keys, requester, useCase, committee } = this;
        const { owner } = test;
        await test.send(
            owner,
            async () => {
                AccountUpdate.fundNewAccount(owner, 3);
                await useCase.deploy({ requester: requester.address });
                await deployRequester(requester, useCase as SmartContract, {
                    requestContract: keys.request.toPublicKey(),
                    minimumEntries: 1,
                });
            },
            [keys.requester, keys.useCase],
        );
        const { registryRoot, committeeWitness, witness } = await test.get(
            `/requests/next-witness?committee=${committee.address}`,
        );
        await test.send(
            owner,
            async () => {
                AccountUpdate.fundNewAccount(owner);
                await new RequestRegistryContract(
                    test.registries.requests.toPublicKey(),
                ).create(
                    keys.request.toPublicKey(),
                    new RequestContractConfig({
                        requester: requester.address,
                        slot: Field(REQUESTER_STATE_INDEX.TALLY),
                        committee: committee.key.toPublicKey(),
                        window: UInt32.from(WINDOW),
                    }),
                    getRequestVerificationKey(),
                    Field(registryRoot),
                    CommitteeWitness.fromJSON(
                        committeeWitness,
                    ) as CommitteeWitness,
                    CommitteeWitness.fromJSON(witness) as CommitteeWitness,
                );
            },
            [keys.request],
        );
        await test.refresh();
    }

    /**
     * Collect encrypted vectors for a key
     * @param vectors Values of a group, for each user
     */
    async collect(
        key: number,
        groups: number,
        vectors: { group: number; values: bigint[] }[],
        previousKey?: number,
    ) {
        const { test, useCase, requester } = this;
        const { indexer } = test.services;
        const { storage } = indexer.getCommittee(this.committee.address);
        const next = NextKey.create(
            this.committee.key.toPublicKey(),
            storage,
            indexer.getRequest(this.address).storage,
            key,
            previousKey,
        );
        await test.send(test.user, () => useCase.start(Field(groups), next));
        await test.refresh();
        const collection = indexer.getCollection(
            indexer.getRequest(this.address).requester!,
        )!;
        expect(`${collection.hash()}`).toBe(`${requester.collection.get()}`);
        for (const { group, values } of vectors) {
            const encryption = await proveEncryption(collection, {
                group,
                values,
                context: Field(0),
                limits: { minimum: 0n, maximum: 1000n },
            });
            const { batch, proof } = await proveBatch([encryption]);
            await test.send(test.user, () => useCase.submit(batch, proof));
        }
        await test.send(test.user, () => useCase.stop());
        await test.refresh();
    }

    async createResponse(key: PrivateKey, position: number, chunk: number) {
        const task = RequestTask.fromJSON(
            await this.test.get(`${this.path}/task?position=${position}`),
        );
        const member = this.test.createMember(key);
        return (await member.respond(task, chunk)).toJSON();
    }

    async respond(
        key: PrivateKey,
        position: number,
        chunk: number,
    ): Promise<string> {
        const body = await this.createResponse(key, position, chunk);
        const { id } = await this.test.write(
            'post',
            `${this.path}/responses`,
            body,
        );
        return id;
    }
}
