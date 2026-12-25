import { PrivateKey, PublicKey } from 'o1js';
import { collectAndDecrypt } from './helpers/decrypt';
import { Environment, TestCommittee, TestRequest } from './helpers/environment';

/**
 * A committee with several batches, whose members have changed
 */
describe('Requests of later batches', () => {
    let test: Environment;
    let committee: TestCommittee;
    let request: TestRequest;
    const members = [1, 2, 3].map(() => PrivateKey.random());

    beforeAll(async () => {
        test = await Environment.start();
        committee = new TestCommittee(test);
        request = new TestRequest(test, committee);
        await committee.create();
        await committee.setMembers(2, members);
        await committee.upload();
        await committee.generateKeys([0, 2]);
    });

    afterAll(() => test?.stop());

    it('Should decrypt a key of the second batch', async () => {
        // Positions change, and one member is new
        const next = [PrivateKey.random(), members[2], members[1], members[0]];
        await committee.setMembers(3, next);
        await committee.upload();
        await committee.generateKeys([0, 1, 3]);
        expect(await test.get(`${committee.path}/keys`)).toHaveLength(14);
        // The pool is full
        await test.run('batches');
        expect((await test.get(committee.path)).batch).toBeNull();

        await request.create();
        await committee.reserve(PublicKey.fromBase58(request.address), 10);
        const keys = await test.get(`${committee.path}/keys`);
        expect([keys[9].customer, keys[10].customer]).toEqual([
            request.address,
            null,
        ]);
        await collectAndDecrypt(request, {
            key: 8,
            threshold: 3,
            members: next,
            positions: [0, 2, 3],
        });
    });
});
