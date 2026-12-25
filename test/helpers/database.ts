import { ChildProcess, spawn } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { AddressInfo, createServer } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { MongoClient } from 'mongodb';

/**
 * A MongoDB server in a temporary folder. It needs `mongod` in the PATH.
 */
export class TestDatabase {
    private constructor(
        readonly url: string,
        private readonly process: ChildProcess,
        private readonly folder: string,
    ) {}

    static async start(): Promise<TestDatabase> {
        const port = await getFreePort();
        const folder = mkdtempSync(join(tmpdir(), 'dkg-test-db-'));
        const server = spawn(
            'mongod',
            ['--dbpath', folder, '--port', `${port}`, '--bind_ip', '127.0.0.1'],
            { stdio: 'ignore' },
        );
        const url = `mongodb://127.0.0.1:${port}/test`;
        const client = await MongoClient.connect(url, {
            serverSelectionTimeoutMS: 30_000,
        });
        await client.close();
        return new TestDatabase(url, server, folder);
    }

    async stop() {
        const exit = new Promise((resolve) =>
            this.process.once('exit', resolve),
        );
        this.process.kill();
        await exit;
        rmSync(this.folder, { recursive: true });
    }
}

function getFreePort(): Promise<number> {
    return new Promise((resolve) => {
        const server = createServer();
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address() as AddressInfo;
            server.close(() => resolve(port));
        });
    });
}
