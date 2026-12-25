import 'dotenv/config';
import 'reflect-metadata';
import { setBackend } from 'o1js';
import { createApi, runIndexer } from './api/app';
import { createServices } from './services';

/**
 * The HTTP API. It never proves or sends anything, and needs no keys.
 */
async function main() {
    setBackend('native');
    const services = await createServices();
    const app = await createApi(services);
    const { host, port } = services.config;
    await app.listen(port, host);
    await runIndexer(services);
}

main().catch((error) => {
    console.error(String(error));
    process.exit(1);
});
