import { REQUEST_LIMITS } from '@auxo-dev/dkg';
import { PrivateKey, PublicKey } from 'o1js';
import { Environment, TestCommittee, TestRequest } from './helpers/environment';

// Of the public input of a response
const MEMBER_INDEX = 4;

/**
 * Members do not respond in time
 */
describe('Failures of requests', () => {
    let test: Environment;
    let committee: TestCommittee;
    let request: TestRequest;
    const members = [1, 2].map(() => PrivateKey.random());

    beforeAll(async () => {
        test = await Environment.start();
        committee = new TestCommittee(test);
        request = new TestRequest(test, committee);
        await committee.create();
        await committee.setMembers(2, members);
        await committee.upload();
        await committee.generateKeys([0, 1]);
        await request.create();
        await committee.reserve(PublicKey.fromBase58(request.address), 7);
    });

    afterAll(() => test?.stop());

    it('Should skip collections without submissions', async () => {
        await request.collect(0, 1, []);
        const sent = test.chain.sent;
        await test.run('totals');
        await test.run('requests');
        expect(test.chain.sent).toBe(sent);
        await test.get(request.path, 404);
    });

    it('Should extend a request after the quiet period', async () => {
        await request.collect(1, 1, [{ group: 0, values: [7n] }]);
        await test.run('totals');
        await test.run('requests');
        const { deadline, availableFrom } = await test.get(request.path);
        test.wait(availableFrom - test.slot);
        await test.refresh();
        const id = await request.respond(members[0], 0, 0);
        await test.run('requests');
        const path = `${request.path}/responses`;
        const add = (body: object, status?: number) =>
            test.write('post', path, body, status);
        const copy = await request.createResponse(members[0], 0, 0);
        expect((await add(copy, 409)).code).toBe('DUPLICATE');
        // Someone else uses the position of the other member
        copy.proof.publicInput[MEMBER_INDEX] = '1';
        test.verifier.isCorrect = false;
        const forged = await add(copy);
        await test.run('requests');
        expect((await test.get(`/submissions/${forged.id}`)).error.code).toBe(
            'INVALID',
        );
        test.verifier.isCorrect = true;
        copy.proof.publicInput[MEMBER_INDEX] = '2';
        expect((await add(copy, 400)).code).toBe('INVALID');
        // Too late for the other member
        const body = await request.createResponse(members[1], 1, 0);
        test.wait(deadline - 1 - test.slot);
        await test.refresh();
        expect((await add(body, 409)).code).toBe('NOT_OPEN');

        const sent = test.chain.sent;
        test.wait(deadline + REQUEST_LIMITS.QUIET_PERIOD + 4 - test.slot);
        await test.run('requests');
        expect(await test.getStatus(id)).toBe('INCLUDED');
        expect(test.chain.sent).toBe(sent);
        await test.run('requests');
        expect(test.slot - deadline).toBe(86);
        expect(test.chain.sent).toBe(sent + 1);
        const info = await test.get(request.path);
        expect(info.deadline).toBe(test.slot + 100 + 15);
        expect(info.responses).toEqual([{ position: 0, chunks: [0] }]);
        await test.run('decryption');
        expect((await test.get(request.path)).status).toBe('OPEN');
    });

    it('Should give up a request and continue with the next', async () => {
        test.wait(REQUEST_LIMITS.EXPIRY);
        await test.run('requests');
        expect((await test.get(request.path)).status).toBe('EXPIRED');
        await test.get(`${request.path}/results/1`, 404);
        await request.collect(3, 1, [{ group: 0, values: [7n] }], 1);
        await test.run('totals');
        await test.run('requests');
        const info = await test.get(request.path);
        expect(info).toMatchObject({ key: 3, status: 'OPEN', responses: [] });
    });
});
