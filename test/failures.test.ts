import {
    closingMarker,
    fetchBatchActions,
    proveSettlement,
} from '@auxo-dev/dkg';
import { Field, PrivateKey } from 'o1js';
import { Indexer } from '../src/indexer/indexer';
import { Environment, TestCommittee, WINDOW } from './helpers/environment';

/**
 * Members, other users and the network do not always do what is expected
 */
describe('Failures of batches', () => {
    let test: Environment;
    let committee: TestCommittee;
    const members = [1, 2, 3].map(() => PrivateKey.random());

    beforeAll(async () => {
        test = await Environment.start();
        committee = new TestCommittee(test);
        await committee.create();
        await committee.setMembers(2, members);
        await committee.upload();
    });

    afterAll(() => test?.stop());

    const getPhase = async () =>
        (await test.get(committee.path)).batch?.phase ?? 'IDLE';

    /**
     * A batch with only one dealing
     */
    const failBatch = async () => {
        expect(await getPhase()).toBe('OPEN');
        await committee.deal(1);
        await test.run('batches');
        test.wait(WINDOW + 20);
        await test.run('batches');
        await test.run('batches');
        expect(await getPhase()).toBe('IDLE');
    };

    it('Should wait longer after every failed batch', async () => {
        await test.run('batches');
        await failBatch();
        let end = test.slot;
        await test.run('batches');
        test.wait(end + 38 - test.slot);
        await test.run('batches');
        expect(await getPhase()).toBe('IDLE');
        await test.run('batches');
        await failBatch();
        end = test.slot;
        test.wait(78);
        await test.run('batches');
        expect([test.slot - end, await getPhase()]).toEqual([79, 'IDLE']);
        await test.run('batches');
        await failBatch();
    });

    it('Should not wait after the owner has changed something', async () => {
        await test.run('batches');
        expect(await getPhase()).toBe('IDLE');
        await committee.setMembers(2, [...members].reverse());
        await committee.upload();
        await test.run('batches');
        expect(await getPhase()).toBe('OPEN');
    });

    it('Should not use late data', async () => {
        await committee.deal(0);
        await test.run('batches');
        const sent = test.chain.sent;
        // Another process has not seen anything yet
        const { config, chain, store } = test.services;
        const indexer = new Indexer(config, chain, store);
        const { indexer: original } = test.services;
        test.chain.isArchiveLate = true;
        await indexer.refresh();
        expect(() =>
            indexer.requireSynced(indexer.getCommittee(committee.address)),
        ).toThrow('latest state');
        // The server itself sees a new action, but not its content
        const body = await committee.createDealing(1);
        original.getCommittee(committee.address).log = indexer.getCommittee(
            committee.address,
        ).log;
        await original.refresh();
        await test.get(`${committee.path}/batch-task`, 503);
        await test.write('post', `${committee.path}/dealings`, body, 503);
        await test.run('batches');
        expect(test.chain.sent).toBe(sent);
        test.chain.isArchiveLate = false;
        await test.refresh();
        await test.write('post', `${committee.path}/dealings`, body);
        await test.run('batches');
        expect(test.chain.sent).toBe(sent + 1);
    });

    it('Should derive keys that someone else has settled', async () => {
        const { contract } = committee;
        test.wait(WINDOW + 20);
        await test.send(test.user, () => contract.close());
        await test.refresh();
        const { indexer } = test.services;
        const entry = indexer.getCommittee(committee.address);
        const start = contract.cursor.get();
        const session = Field(entry.sessions[entry.state.session]);
        const { proof } = await proveSettlement(
            { session, committee: committee.committee, start },
            await fetchBatchActions(contract.address, start, session),
        );
        const witness = entry.storage.getBatchWitness();
        await test.send(test.user, () => contract.finalize(proof, witness));
        const sent = test.chain.sent;
        await test.run('keys');
        expect(test.chain.sent).toBe(sent);
        expect(await test.get(`${committee.path}/keys`)).toHaveLength(7);
        const documents = await test.services.store.batches
            .find()
            .sort({ number: 1 })
            .toArray();
        // Three failed batches are before it
        expect(documents.map((e) => !!e.points)).toEqual([
            false,
            false,
            false,
            true,
        ]);
        expect(documents[3].start).toBe(`${start}`);
        expect(documents[3].end).toBe(`${contract.cursor.get()}`);
        expect(closingMarker(session)).toHaveLength(2);
    });

    it('Should correct keys that do not match the network', async () => {
        const { config, chain, store, indexer } = test.services;
        const document = await store.batches.findOne({ number: 4 });
        await store.batches.updateOne(
            { number: 4 },
            { $set: { points: [...document!.points!].reverse() } },
        );
        const other = new Indexer(config, chain, store);
        await other.refresh();
        let [batch] = other.getCommittee(committee.address).batches;
        expect(batch.keys).toBeUndefined();
        indexer.getCommittee(committee.address).batches[0].keys = undefined;
        await test.workers.keys.tick();
        await other.refresh();
        [batch] = other.getCommittee(committee.address).batches;
        expect(`${batch.keys!.root}`).toBe(`${batch.record.keyRoot}`);
        await test.refresh();
    });

    it('Should only serve approved committees in that mode', async () => {
        const { config } = test.services;
        const settings = config as { mode: string };
        await test.run('batches');
        expect(await getPhase()).toBe('OPEN');
        const body = await committee.createDealing(0);
        settings.mode = 'approved';
        const path = `${committee.path}/dealings`;
        await test.write('post', path, body, 403);
        expect((await test.get(committee.path)).isServed).toBe(false);
        test.wait(WINDOW + 20);
        await test.run('batches');
        expect(await getPhase()).toBe('OPEN');
        config.approved.add(committee.address);
        await test.run('batches');
        expect(await getPhase()).toBe('CLOSED');
        settings.mode = 'all';
    });
});
