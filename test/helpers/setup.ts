import 'reflect-metadata';
import { Logger } from '@nestjs/common';

// LOGS=1 shows what the workers do
if (!process.env.LOGS) Logger.overrideLogger(false);
