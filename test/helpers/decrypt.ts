import { PrivateKey } from 'o1js';
import { TestRequest } from './environment';

/**
 * Collect vectors for a key, and decrypt their total with some members
 */
export async function collectAndDecrypt(
    request: TestRequest,
    {
        key,
        threshold,
        members,
        positions,
        groups = 10,
        previousKey,
    }: {
        key: number;
        threshold: number;
        members: PrivateKey[];
        positions: number[];
        // 10 groups need 2 chunks
        groups?: number;
        previousKey?: number;
    },
) {
    const { test } = request;
    const last = groups - 1;
    const chunks = Array.from({ length: Math.ceil(groups / 9) }, (_, i) => i);
    await request.collect(
        key,
        groups,
        [
            { group: 0, values: [1n, 2n] },
            { group: last, values: [0n, 0n, 0n, 5n] },
            { group: 0, values: [3n, 0n, BigInt(key)] },
        ],
        previousKey,
    );
    await test.run('totals');
    await test.run('requests');
    const info = await test.get(request.path);
    expect(info).toMatchObject({
        key,
        threshold,
        chunks: chunks.length,
        status: 'OPEN',
        responses: [],
    });
    expect(info.members.map((e: { publicKey: string }) => e.publicKey)).toEqual(
        members.map((e) => e.toPublicKey().toBase58()),
    );
    let path = `/requests?member=${members[0].toPublicKey().toBase58()}`;
    expect(await test.get(path)).toHaveLength(1);
    path = `/requests?committee=${test.user.toBase58()}`;
    expect(await test.get(path)).toHaveLength(0);

    // Members wait until the opening is confirmed
    await expect(
        request.createResponse(members[0], 0, 0),
    ).rejects.toMatchObject({ code: 'TOO_EARLY' });
    test.wait(info.availableFrom - test.slot);
    await test.refresh();
    const ids = [];
    for (const position of positions)
        for (const chunk of chunks)
            ids.push(await request.respond(members[position], position, chunk));
    await test.run('requests');
    expect((await test.get(request.path)).responses).toEqual(
        positions.map((position) => ({ position, chunks })),
    );
    await test.run('requests');
    for (const id of ids) expect(await test.getStatus(id)).toBe('INCLUDED');

    await test.run('decryption');
    expect((await test.get(request.path)).status).toBe('FINALIZED');
    await test.get(`${request.path}/task?position=0`, 404);
    const { values } = await test.get(`${request.path}/results/${key}`);
    expect(values).toHaveLength(groups * 16);
    const used = [0, 1, 2, last * 16 + 3];
    expect(used.map((i) => values[i])).toEqual(['4', '2', `${key}`, '5']);
    expect(
        values.filter((e: string, i: number) => !used.includes(i) && +e),
    ).toEqual([]);
    // Nothing is left to do
    const sent = test.chain.sent;
    for (const name of ['totals', 'requests', 'decryption'] as const)
        await test.run(name);
    expect(test.chain.sent).toBe(sent);
}
