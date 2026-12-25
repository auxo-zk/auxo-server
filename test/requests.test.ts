import { PrivateKey, PublicKey } from 'o1js';
import { collectAndDecrypt } from './helpers/decrypt';
import { Environment, TestCommittee, TestRequest } from './helpers/environment';

/**
 * From reserved keys to decrypted totals, in the order of the handoff
 */
describe('Requests', () => {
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

    it('Should decrypt keys of members who were replaced', async () => {
        await committee.setMembers(1, [PrivateKey.random()]);
        await committee.upload();
        await request.create();
        await test.get(request.path, 404);
        await committee.reserve(PublicKey.fromBase58(request.address), 4);
        const keys = await test.get(`${committee.path}/keys`);
        expect([keys[3].customer, keys[4].customer]).toEqual([
            request.address,
            null,
        ]);
        await collectAndDecrypt(request, {
            key: 2,
            threshold: 2,
            members,
            positions: [1, 2],
        });
        await collectAndDecrypt(request, {
            key: 3,
            threshold: 2,
            members,
            positions: [0, 2],
            groups: 1,
            previousKey: 2,
        });
        // Both results are available
        const path = `${request.path}/results`;
        expect((await test.get(`${path}/2`)).values).toHaveLength(160);
        expect((await test.get(`${path}/3`)).values).toHaveLength(16);
        await test.get(`${path}/1`, 404);
    });
});
