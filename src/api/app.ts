import {
    DynamicModule,
    INestApplication,
    Logger,
    Module,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import compression from 'compression';
import helmet from 'helmet';
import { Submissions } from '../submissions/submissions';
import { Services } from '../workers/worker';
import {
    CommitteesController,
    RequestsController,
    SubmissionsController,
} from './controllers';
import { ErrorFilter } from './http';
import { Views } from './views';

/**
 * The largest body is a dealing with its proof, 76 KB
 */
const BODY_LIMIT = '200kb';

@Module({})
class ApiModule {
    static create({
        config,
        indexer,
        store,
        submissions,
    }: Services): DynamicModule {
        return {
            module: ApiModule,
            imports: [ThrottlerModule.forRoot([{ limit: 300, ttl: 60_000 }])],
            controllers: [
                CommitteesController,
                RequestsController,
                SubmissionsController,
            ],
            providers: [
                {
                    provide: Views,
                    useValue: new Views(config, indexer, store),
                },
                { provide: Submissions, useValue: submissions },
                { provide: APP_GUARD, useClass: ThrottlerGuard },
                { provide: APP_FILTER, useClass: ErrorFilter },
            ],
        };
    }
}

export async function createApi(services: Services): Promise<INestApplication> {
    const { corsOrigins, proxies } = services.config;
    const app = await NestFactory.create<NestExpressApplication>(
        ApiModule.create(services),
        { bodyParser: false, logger: ['error', 'warn'] },
    );
    app.set('trust proxy', proxies);
    app.use(helmet());
    // Tasks can have 1 MB
    app.use(compression());
    app.useBodyParser('json', { limit: BODY_LIMIT });
    app.enableCors({ origin: corsOrigins });
    const document = new DocumentBuilder()
        .setTitle('Auxo DKG server')
        .setVersion('1.0.0')
        .build();
    SwaggerModule.setup(
        'api',
        app,
        SwaggerModule.createDocument(app, document),
    );
    return app;
}

/**
 * Keep the data up to date until the process stops
 */
export async function runIndexer({ indexer, config }: Services) {
    const logger = new Logger('Api');
    for (;;) {
        try {
            await indexer.refresh();
        } catch (error) {
            logger.error(`Can not refresh: ${error}`);
        }
        await new Promise((resolve) =>
            setTimeout(resolve, config.pollInterval),
        );
    }
}
