import { ChildProcess, fork } from 'child_process';
import { join } from 'path';

type Job = {
    data: string;
    resolve: (result: string) => void;
    reject: (error: Error) => void;
};

export type Message = { result?: string; error?: string };

/**
 * Processes that prove the chunks of a decryption. It is from
 * @auxo-dev/dkg, whose package does not include it.
 */
export class CombinationPool {
    private readonly workers = new Map<ChildProcess, Job | undefined>();
    private readonly queue: Job[] = [];
    private isStopped = false;

    constructor(size: number, file = join(__dirname, 'combination.js')) {
        for (let i = 0; i < size; i++) {
            const worker = fork(file);
            this.workers.set(worker, undefined);
            worker.on('message', (message: Message) =>
                this.finish(worker, message),
            );
            worker.on('error', (error) => this.remove(worker, error));
            worker.on('exit', () =>
                this.remove(worker, new Error('The worker has stopped!')),
            );
        }
    }

    readonly run = (data: string): Promise<string> =>
        new Promise((resolve, reject) => {
            this.queue.push({ data, resolve, reject });
            this.assign();
        });

    stop() {
        this.isStopped = true;
        for (const worker of this.workers.keys()) worker.kill();
    }

    private assign() {
        if (this.workers.size === 0)
            for (const job of this.queue.splice(0))
                job.reject(new Error('No workers are running!'));
        for (const [worker, current] of this.workers) {
            if (current) continue;
            const job = this.queue.shift();
            if (!job) return;
            this.workers.set(worker, job);
            worker.send(job.data);
        }
    }

    private finish(worker: ChildProcess, { result, error }: Message) {
        const job = this.workers.get(worker);
        this.workers.set(worker, undefined);
        if (result !== undefined) job?.resolve(result);
        else job?.reject(new Error(error));
        this.assign();
    }

    private remove(worker: ChildProcess, error: Error) {
        const job = this.workers.get(worker);
        if (!this.workers.delete(worker) || this.isStopped) return;
        // Another worker can still finish it
        if (job && this.workers.size > 0) this.queue.unshift(job);
        else job?.reject(error);
        this.assign();
    }
}
