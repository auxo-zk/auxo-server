import { Dealing, Response } from '@auxo-dev/dkg';
import { Field, PrivateKey, PublicKey } from 'o1js';
import { ActionLog } from '../src/chain/action-log';
import { Chain, nextActionState } from '../src/chain/chain';
import { Config, WorkerName } from '../src/config/config';
import { BATCH_SIZE, MAX_MEMBERS, MAX_THRESHOLD } from '../src/constants';
import { Services, Worker } from '../src/workers/worker';

const key = () => PrivateKey.random().toPublicKey().toBase58();

const ENV = {
    MINA_URL: 'http://localhost/graphql',
    ARCHIVE_URL: 'http://localhost/archive',
    DB: 'mongodb://localhost/test',
    COMMITTEE_REGISTRY: key(),
    REQUEST_REGISTRY: key(),
};

describe('Config', () => {
    it('Should serve everyone by default', () => {
        const config = new Config(ENV);
        expect(config.mode).toBe('all');
        expect(config.isServed(key())).toBe(true);
    });

    it('Should only serve approved contracts in that mode', () => {
        const [a, b] = [key(), key()];
        const config = new Config({
            ...ENV,
            SERVE_MODE: 'approved',
            APPROVED_CONTRACTS: `${a}, ${b}`,
        });
        expect([a, b, key()].map((e) => config.isServed(e))).toEqual([
            true,
            true,
            false,
        ]);
    });

    it('Should use other limits for some requests', () => {
        const address = key();
        const config = new Config({
            ...ENV,
            MAX_TOTAL: '5',
            MAX_TOTALS: JSON.stringify({ [address]: '12345678901234567890' }),
        });
        expect(config.getMaxTotal(address)).toBe(12345678901234567890n);
        expect(config.getMaxTotal(key())).toBe(5n);
    });

    it('Should reject incorrect settings', () => {
        for (const [name, value] of [
            ['DB', ''],
            ['COMMITTEE_REGISTRY', 'B62'],
            ['SERVE_MODE', 'some'],
            ['APPROVED_CONTRACTS', 'B62'],
            ['PORT', '-1'],
            ['FEE', '0.1'],
            ['MAX_TOTALS', '{"B62": 1}'],
        ])
            expect(() => new Config({ ...ENV, [name]: value })).toThrow(name);
    });

    it('Should not show an incorrect key', () => {
        const secret = 'EKsecret';
        const config = new Config({ ...ENV, FEE_PAYER_BATCHES: secret });
        let message = '';
        try {
            config.getFeePayer('batches');
        } catch (error) {
            message = String(error);
        }
        expect(message).toContain('FEE_PAYER_BATCHES');
        expect(message).not.toContain(secret);
    });
});

it('Should use the limits of the package', () => {
    // Session, committee and dealer, then U, C and c
    expect(Dealing.sizeInFields()).toBe(
        3 +
            2 * MAX_MEMBERS +
            2 * BATCH_SIZE * MAX_THRESHOLD +
            2 * BATCH_SIZE * MAX_MEMBERS,
    );
    expect(Response.sizeInFields()).toBe(3 + 2 * 144);
});

describe('ActionLog', () => {
    const address = PublicKey.empty();
    const start = Field(5);
    const actions = [1, 2, 3, 4].map((e) => [Field(e), Field(0)]);
    const stateAfter = (list: Field[][]) => list.reduce(nextActionState, start);
    let calls: string[];
    let network: Field[][];
    const chain = {
        fetchActions: async (_: PublicKey, from: Field) => {
            calls.push(`${from}`);
            const index = [...Array(network.length + 1).keys()].find(
                (i) => `${stateAfter(network.slice(0, i))}` === `${from}`,
            );
            if (index === undefined) throw new Error('Unknown state');
            return network.slice(index);
        },
    } as unknown as Chain;

    beforeEach(() => {
        calls = [];
        network = actions.slice(0, 2);
    });

    it('Should only fetch new actions', async () => {
        const log = new ActionLog(start);
        const first = stateAfter(network);
        expect(await log.update(chain, address, first)).toBe(true);
        expect(await log.update(chain, address, first)).toBe(true);
        network = actions;
        const second = stateAfter(network);
        expect(await log.update(chain, address, second)).toBe(true);
        expect(calls).toEqual([`${start}`, `${first}`]);
        expect(log.actions).toEqual(actions);
    });

    it('Should wait for a late archive node', async () => {
        const log = new ActionLog(start);
        const latest = stateAfter(actions);
        expect(await log.update(chain, address, latest)).toBe(false);
        network = actions;
        expect(await log.update(chain, address, latest)).toBe(true);
        expect(log.actions).toEqual(actions);
    });

    it('Should start again if blocks were replaced', async () => {
        const log = new ActionLog(start);
        await log.update(chain, address, stateAfter(network));
        network = [actions[0], actions[3]];
        const latest = stateAfter(network);
        await expect(log.update(chain, address, latest)).rejects.toThrow();
        expect(await log.update(chain, address, latest)).toBe(true);
        expect(log.actions).toEqual(network);
    });
});

describe('Jobs', () => {
    class TestWorker extends Worker {
        readonly name: WorkerName = 'batches';
        runs = 0;
        result: () => string | undefined = () => 'hash';
        async compile() {}
        async tick() {
            await this.runJob('address', 'job', 'state', async () => {
                this.runs++;
                return this.result();
            });
        }
    }

    let worker: TestWorker;
    let indexer: { slot: number };

    beforeEach(() => {
        jest.useFakeTimers();
        indexer = { slot: 100 };
        let job: object | null = null;
        const jobs = {
            findOne: async () => job,
            updateOne: async (_: object, { $set }: { $set: object }) => {
                job = $set;
            },
        };
        const services = { indexer, store: { jobs } };
        worker = new TestWorker(services as unknown as Services);
    });

    afterEach(() => jest.useRealTimers());

    it('Should not repeat a transaction until it is lost', async () => {
        await worker.tick();
        indexer.slot += 19;
        await worker.tick();
        expect(worker.runs).toBe(1);
        indexer.slot += 1;
        await worker.tick();
        expect(worker.runs).toBe(2);
    });

    it('Should wait longer after every failure', async () => {
        worker.result = () => {
            throw new Error('Failed');
        };
        for (const [minutes, runs] of [
            [0, 1],
            [0.9, 1],
            [0.2, 2],
            [1.8, 2],
            [0.3, 3],
        ]) {
            jest.advanceTimersByTime(minutes * 60_000);
            await worker.tick();
            expect(worker.runs).toBe(runs);
        }
    });
});
