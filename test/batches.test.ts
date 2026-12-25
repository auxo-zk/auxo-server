import { Committee } from '@auxo-dev/dkg';
import { PrivateKey } from 'o1js';
import { Environment, TestCommittee } from './helpers/environment';

/**
 * From a new committee to its keys, in the order of the handoff
 */
describe('Batches', () => {
    let test: Environment;
    let committee: TestCommittee;
    const members = [1, 2, 3].map(() => PrivateKey.random());
    const publicKeys = members.map((e) => e.toPublicKey().toBase58());

    beforeAll(async () => {
        test = await Environment.start();
        committee = new TestCommittee(test);
    });

    afterAll(() => test?.stop());

    it('Should only accept the members on the network', async () => {
        await committee.create();
        let info = await test.get(committee.path);
        expect(info).toMatchObject({
            isServed: true,
            committeeHash: null,
            members: null,
            threshold: null,
            batch: null,
            settings: { window: 100, poolLimit: 14, reserveMode: 'OWNER' },
        });
        await committee.setMembers(2, members);
        // The server can not know them yet, so it does not open a batch
        await test.run('batches');
        info = await test.get(committee.path);
        expect(info).toMatchObject({ members: null, batch: null });
        expect(info.committeeHash).toBe(`${committee.committee.hash()}`);

        const keys = committee.committee.keys.slice(0, 2);
        await committee.upload(Committee.fromKeys(2, keys), 400);
        await test.write('put', `${committee.path}/members`, {}, 400);
        await committee.upload();
        info = await test.get(committee.path);
        expect(info.threshold).toBe(2);
        expect(info.members).toEqual(
            publicKeys.map((publicKey, position) => ({ position, publicKey })),
        );
        let path = `/committees?member=${publicKeys[1]}`;
        expect(await test.get(path)).toHaveLength(1);
        path = `/committees?member=${test.user.toBase58()}`;
        expect(await test.get(path)).toHaveLength(0);
    });

    it('Should relay dealings', async () => {
        await test.get(`${committee.path}/batch-task`, 404);
        await test.run('batches');
        const { batch } = await test.get(committee.path);
        expect(batch).toMatchObject({ phase: 'OPEN', dealers: [] });

        // An incorrect proof does not block the real member
        const body = await committee.createDealing(0);
        let path = `${committee.path}/dealings`;
        test.verifier.isCorrect = false;
        const forged = await test.write('post', path, body);
        const first = await test.write('post', path, body);
        await test.run('batches');
        expect(await test.get(`/submissions/${forged.id}`)).toMatchObject({
            status: 'REJECTED',
            error: { code: 'INVALID' },
        });
        expect(await test.getStatus(first.id)).toBe('REJECTED');
        test.verifier.isCorrect = true;

        const ids = [await committee.deal(0), await committee.deal(0)];
        expect(await test.getStatus(ids[0])).toBe('CHECKING');
        const sent = test.chain.sent;
        await test.run('batches');
        expect(test.chain.sent).toBe(sent + 1);
        expect(await test.getStatus(ids[0])).toBe('SENT');
        expect(await test.getStatus(ids[1])).toBe('REJECTED');
        // It is included now
        await test.write('post', path, body, 409);
        await test.run('batches');
        expect(await test.getStatus(ids[0])).toBe('INCLUDED');

        await test.write('post', path, { address: 1 }, 400);
        const other = { ...body, address: test.user.toBase58() };
        await test.write('post', path, other, 400);
        body.dealing.dealer = '1';
        await test.write('post', path, body, 400);
        path = `/committees/${test.user.toBase58()}/dealings`;
        await test.write('post', path, body, 404);
    });

    it('Should send lost transactions again', async () => {
        const id = await committee.deal(2);
        test.chain.lose = 1;
        await test.run('batches');
        expect(await test.getStatus(id)).toBe('SENT');
        await test.run('batches');
        expect(await test.getStatus(id)).toBe('SENT');
        const sent = test.chain.sent;
        test.wait(20);
        await test.run('batches');
        await test.run('batches');
        expect(test.chain.sent).toBe(sent + 1);
        await test.run('batches');
        expect(await test.getStatus(id)).toBe('INCLUDED');
        const { batch } = await test.get(committee.path);
        expect(batch.dealers).toEqual([0, 2]);
    });

    it('Should settle a batch and derive its keys', async () => {
        test.wait(100);
        await test.run('batches');
        expect((await test.get(committee.path)).batch.phase).toBe('CLOSED');
        await test.run('batches');
        const info = await test.get(committee.path);
        expect(info).toMatchObject({ batch: null, batchCount: 1 });
        expect(await test.get(`${committee.path}/keys`)).toEqual([]);
        await test.run('keys');
        const keys = await test.get(`${committee.path}/keys`);
        expect(keys.map((e: { index: number }) => e.index)).toEqual([
            0, 1, 2, 3, 4, 5, 6,
        ]);
    });
});
