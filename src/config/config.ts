import { PrivateKey, PublicKey } from 'o1js';

export const WORKERS = [
    'batches',
    'keys',
    'totals',
    'requests',
    'decryption',
] as const;

export type WorkerName = (typeof WORKERS)[number];

type Env = { [name: string]: string | undefined };

/**
 * Settings of all processes, only from the environment
 */
export class Config {
    readonly minaUrl: string;
    readonly archiveUrl: string;
    readonly networkId: string;
    // Block before the registries were deployed. Everything is read from here.
    readonly startBlock: number;
    // Most blocks that the archive node searches at once
    readonly archiveRange: number;
    readonly db: string;
    // Trusted addresses, which must be the same as in the app
    readonly committeeRegistry: PublicKey;
    readonly requestRegistry: PublicKey;
    readonly mode: 'all' | 'approved';
    readonly approved: Set<string>;
    // In nanomina
    readonly fee: number;
    // Milliseconds between two updates
    readonly pollInterval: number;
    // Slots to wait after a failed batch, doubled after each failure in a row
    readonly abortedWait: number;
    readonly abortedWaitMax: number;
    // Largest possible value of a total, by request contract
    readonly maxTotal: bigint;
    readonly maxTotals: { [address: string]: string };
    // Additional processes for decryption, about 2 GB each
    readonly decryptionProcesses: number;
    readonly host: string;
    readonly port: number;
    readonly corsOrigins: string[];
    // Number of proxies in front of the server, for limits by IP address
    readonly proxies: number;

    constructor(private readonly env: Env = process.env) {
        this.minaUrl = this.require('MINA_URL');
        this.archiveUrl = this.require('ARCHIVE_URL');
        this.networkId = env.NETWORK_ID || 'devnet';
        this.startBlock = this.number('START_BLOCK', 1, 1);
        this.archiveRange = this.number('ARCHIVE_RANGE', 10_000, 1);
        this.db = this.require('DB');
        this.committeeRegistry = this.address('COMMITTEE_REGISTRY');
        this.requestRegistry = this.address('REQUEST_REGISTRY');
        const mode = env.SERVE_MODE || 'all';
        if (mode !== 'all' && mode !== 'approved')
            throw new Error('SERVE_MODE must be "all" or "approved"');
        this.mode = mode;
        this.approved = new Set(this.list('APPROVED_CONTRACTS'));
        for (const address of this.approved)
            this.parse('APPROVED_CONTRACTS', () =>
                PublicKey.fromBase58(address),
            );
        this.fee = this.number('FEE', 100_000_000);
        this.pollInterval = this.number('POLL_INTERVAL', 30_000, 1);
        this.abortedWait = this.number('ABORTED_WAIT_SLOTS', 40);
        this.abortedWaitMax = this.number('ABORTED_WAIT_MAX_SLOTS', 960);
        this.maxTotal = BigInt(this.number('MAX_TOTAL', 1_000_000, 1));
        this.maxTotals = this.parse('MAX_TOTALS', () => {
            const totals = JSON.parse(env.MAX_TOTALS || '{}');
            Object.entries(totals).forEach(([address, max]) => {
                PublicKey.fromBase58(address);
                if (BigInt(max as string) < 1n) throw new Error();
            });
            return totals;
        });
        this.decryptionProcesses = this.number('DECRYPTION_PROCESSES', 0);
        this.host = env.HOST || '127.0.0.1';
        this.port = this.number('PORT', 3000);
        this.corsOrigins = this.list('CORS_ORIGINS');
        this.proxies = this.number('PROXIES', 0);
    }

    isServed(address: string): boolean {
        return this.mode === 'all' || this.approved.has(address);
    }

    getMaxTotal(request: string): bigint {
        return BigInt(this.maxTotals[request] ?? this.maxTotal);
    }

    /**
     * Each process has its own fee payer, so their nonces do not conflict
     */
    getFeePayer(worker: WorkerName): PrivateKey {
        const name = `FEE_PAYER_${worker.toUpperCase()}`;
        const value = this.require(name);
        // The error of o1js could include the key
        return this.parse(name, () => PrivateKey.fromBase58(value));
    }

    private require(name: string): string {
        const value = this.env[name];
        if (!value) throw new Error(`Missing setting: ${name}`);
        return value;
    }

    private address(name: string): PublicKey {
        const value = this.require(name);
        return this.parse(name, () => PublicKey.fromBase58(value));
    }

    private list(name: string): string[] {
        return (this.env[name] || '')
            .split(',')
            .map((e) => e.trim())
            .filter(Boolean);
    }

    private number(name: string, initial: number, minimum = 0): number {
        const value = Number(this.env[name] || initial);
        if (!Number.isSafeInteger(value) || value < minimum)
            throw new Error(`Incorrect setting: ${name}`);
        return value;
    }

    private parse<T>(name: string, parse: () => T): T {
        try {
            return parse();
        } catch {
            throw new Error(`Incorrect setting: ${name}`);
        }
    }
}
