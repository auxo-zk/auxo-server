import { Field, PrivateKey, Reducer } from 'o1js';
import { completeHistory } from '../src/chain/history';

type Network = Parameters<typeof completeHistory>[0];

describe('History', () => {
    const address = PrivateKey.random().toPublicKey();
    // An action in each of these blocks, whose hash is its height
    let blocks: number[];
    let final: number;
    let isAvailable = true;
    let queries: [number, number | undefined][];
    let network: Network;

    const read = async (from?: Field, end?: Field) => {
        queries = [];
        const result = await network.fetchActions(address, {
            fromActionState: from,
            endActionState: end,
        });
        return (result as { hash: string }[]).map((e) => Number(e.hash));
    };

    beforeEach(() => {
        blocks = [5, 14, 15, 24, 29, 31];
        final = 26;
        network = {
            fetchActions: async (_, __, ___, from, to) => {
                queries.push([from!, to]);
                // It fails after two queries
                if (!isAvailable && from! > 20)
                    throw new Error('Not available');
                return blocks
                    .filter((e) => e >= from! && e < (to ?? from! + 10))
                    .map((e) => ({ actions: [[`${e}`]], hash: `${e}` }));
            },
        } as Network;
        completeHistory(network, {
            startBlock: 5,
            range: 10,
            getFinalBlock: async () => final,
        });
    });

    it('Should read all blocks once', async () => {
        expect(await read()).toEqual(blocks);
        expect(queries).toEqual([
            [5, 15],
            [15, 25],
            [25, 27],
            [27, undefined],
        ]);
    });

    it('Should only keep final blocks', async () => {
        await read();
        // Block 29 is replaced by 30
        blocks = [5, 14, 15, 24, 30, 31, 33];
        final = 29;
        expect(await read()).toEqual(blocks);
        expect(queries).toEqual([
            [27, 30],
            [30, undefined],
        ]);
        expect(await Promise.all([read(), read()])).toEqual([blocks, blocks]);
        expect(await read()).toEqual(blocks);
    });

    it('Should start after an action state', async () => {
        expect(await read(Reducer.initialActionState)).toEqual(blocks);
        expect(await read(Field(15))).toEqual([24, 29, 31]);
        expect(await read(Field(15), Field(29))).toEqual([24, 29]);
        expect(await read(Field(31))).toEqual([]);
        await expect(read(Field(32))).rejects.toThrow('Unknown');
    });

    it('Should continue after an error', async () => {
        isAvailable = false;
        await expect(read()).rejects.toThrow('Not available');
        isAvailable = true;
        expect(await read()).toEqual(blocks);
    });
});
