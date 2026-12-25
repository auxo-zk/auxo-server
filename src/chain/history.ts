import { Field, Mina, PublicKey, Reducer, UInt32 } from 'o1js';

type Network = Pick<
    ReturnType<typeof Mina.Network>,
    'fetchEvents' | 'fetchActions'
>;

type Events = Awaited<ReturnType<Network['fetchEvents']>>;
type Actions = Exclude<
    Awaited<ReturnType<Network['fetchActions']>>,
    { error: unknown }
>;

export type HistoryOptions = {
    // Before the first event or action of all contracts, at least 1
    startBlock: number;
    // Most blocks in one query
    range: number;
    // Latest block that can not be replaced anymore
    getFinalBlock: () => Promise<number>;
};

/**
 * An archive node only searches a limited number of blocks, by default the
 * latest 10,000, which is about 3 weeks. After this change, a network returns
 * everything since the start block. This includes calls from other packages.
 */
export function completeHistory(network: Network, options: HistoryOptions) {
    const { fetchEvents, fetchActions } = network;
    const events = new History<Events[number]>(options);
    const actions = new History<Actions[number]>(options);

    // The order of a network is from new to old, but nothing depends on it
    network.fetchEvents = (address, tokenId, _, headers) =>
        events.read(getId(address, tokenId), (from, to) =>
            fetchEvents(
                address,
                tokenId,
                {
                    from: UInt32.from(from),
                    to: to === undefined ? undefined : UInt32.from(to),
                },
                headers,
            ),
        );

    network.fetchActions = async (address, states, tokenId, _, __, headers) => {
        const all = await actions.read(
            getId(address, tokenId),
            async (from, to) => {
                const result = await fetchActions(
                    address,
                    undefined,
                    tokenId,
                    from,
                    to,
                    headers,
                );
                if (Array.isArray(result)) return result;
                throw new Error(result.error.statusText);
            },
        );
        const find = (state: Field) => {
            if (`${state}` === `${Reducer.initialActionState}`) return 0;
            const index = all.findIndex((e) => e.hash === `${state}`);
            if (index < 0) throw new Error('Unknown action state');
            return index + 1;
        };
        const { fromActionState: from, endActionState: end } = states ?? {};
        return all.slice(from && find(from), end && find(end));
    };
}

const getId = (address: PublicKey, tokenId?: Field) =>
    `${address.toBase58()}:${tokenId ?? ''}`;

/**
 * Items of each account, where those in final blocks are only fetched once
 */
class History<T> {
    private readonly accounts = new Map<string, { next: number; items: T[] }>();

    constructor(private readonly options: HistoryOptions) {}

    /**
     * @param fetch Items from a block, until before another one
     */
    async read(
        id: string,
        fetch: (from: number, to?: number) => Promise<T[]>,
    ): Promise<T[]> {
        const { startBlock, range, getFinalBlock } = this.options;
        const account = this.accounts.get(id);
        const items = [...(account?.items ?? [])];
        let next = account?.next ?? startBlock;
        const end = (await getFinalBlock()) + 1;
        while (next < end) {
            const to = Math.min(next + range, end);
            items.push(...(await fetch(next, to)));
            next = to;
        }
        // Replaced as a whole, because it can be read at the same time
        this.accounts.set(id, { next, items });
        return [...items, ...(await fetch(next))];
    }
}

/**
 * Latest final block that an archive node knows
 */
export async function fetchFinalBlock(archiveUrl: string): Promise<number> {
    const query =
        '{ networkState { maxBlockHeight { canonicalMaxBlockHeight } } }';
    const response = await fetch(archiveUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(30_000),
    });
    const body = response.ok ? await response.json() : undefined;
    const height =
        body?.data?.networkState?.maxBlockHeight?.canonicalMaxBlockHeight;
    if (!Number.isSafeInteger(height))
        throw new Error(
            `Can not read the height of the archive node: ${response.status}`,
        );
    return height;
}
