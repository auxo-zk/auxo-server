import {
    Body,
    Controller,
    Get,
    HttpCode,
    Param,
    Post,
    Put,
    Query,
} from '@nestjs/common';
import { ApiQuery, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ServiceError } from '../errors';
import { Submissions } from '../submissions/submissions';
import { AddressPipe, IndexPipe } from './http';
import { Views } from './views';

/**
 * Verifying a proof takes a second, and a member needs at most 7 responses
 */
const WRITING = { default: { limit: 20, ttl: 60_000 } };

@ApiTags('Committees')
@Controller('committees')
export class CommitteesController {
    constructor(
        private readonly views: Views,
        private readonly submissions: Submissions,
    ) {}

    @Get()
    @ApiQuery({ name: 'member', required: false })
    getAll(@Query('member', AddressPipe) member?: string) {
        return this.views.getCommittees(member);
    }

    @Get('next-witness')
    getNextWitness() {
        return this.views.getNextCommitteeWitness();
    }

    @Get(':address')
    get(@Param('address', AddressPipe) address: string) {
        return this.views.getCommittee(address);
    }

    @Get(':address/batch-task')
    getBatchTask(@Param('address', AddressPipe) address: string) {
        return this.views.getBatchTask(address);
    }

    @Get(':address/keys')
    getKeys(@Param('address', AddressPipe) address: string) {
        return this.views.getKeys(address);
    }

    @Get(':address/next-reservation-witness')
    getNextReservationWitness(@Param('address', AddressPipe) address: string) {
        return this.views.getNextReservationWitness(address);
    }

    @Put(':address/members')
    @HttpCode(204)
    @Throttle(WRITING)
    async setMembers(
        @Param('address', AddressPipe) address: string,
        @Body() body: { committee?: unknown },
    ) {
        await this.views.setMembers(address, body?.committee);
    }

    @Post(':address/dealings')
    @HttpCode(202)
    @Throttle(WRITING)
    async deal(
        @Param('address', AddressPipe) address: string,
        @Body() body: object,
    ) {
        return { id: await this.submissions.add('dealing', address, body) };
    }
}

@ApiTags('Requests')
@Controller('requests')
export class RequestsController {
    constructor(
        private readonly views: Views,
        private readonly submissions: Submissions,
    ) {}

    @Get()
    @ApiQuery({ name: 'committee', required: false })
    @ApiQuery({ name: 'member', required: false })
    getAll(
        @Query('committee', AddressPipe) committee?: string,
        @Query('member', AddressPipe) member?: string,
    ) {
        return this.views.getRequests(committee, member);
    }

    @Get('next-witness')
    getNextWitness(@Query('committee', AddressPipe) committee?: string) {
        if (!committee)
            throw new ServiceError('INVALID', 'Missing the committee');
        return this.views.getNextRequestWitness(committee);
    }

    @Get(':address')
    get(@Param('address', AddressPipe) address: string) {
        return this.views.getRequest(address);
    }

    @Get(':address/task')
    getTask(
        @Param('address', AddressPipe) address: string,
        @Query('position', IndexPipe) position: number,
    ) {
        return this.views.getRequestTask(address, position);
    }

    @Get(':address/results/:key')
    getResult(
        @Param('address', AddressPipe) address: string,
        @Param('key', IndexPipe) key: number,
    ) {
        return this.views.getResult(address, key);
    }

    @Post(':address/responses')
    @HttpCode(202)
    @Throttle(WRITING)
    async respond(
        @Param('address', AddressPipe) address: string,
        @Body() body: object,
    ) {
        return { id: await this.submissions.add('response', address, body) };
    }
}

@ApiTags('Submissions')
@Controller('submissions')
export class SubmissionsController {
    constructor(private readonly submissions: Submissions) {}

    @Get(':id')
    get(@Param('id') id: string) {
        return this.submissions.getInfo(id);
    }
}
