import {
  Body, Controller, Get, HttpCode, Inject, Module, Param, Patch, Post, Put, Query, Res, UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { AdminUsersController } from './admin/controller.js';
import { AccountAdministration } from './admin/users.js';
import { AuthModule } from './auth/module.js';
import { AdminAccess, StudioAccess, WorkerAccess, type StudioAccount } from './media/access.js';
import { MediaAzure } from './media/azure.js';
import { StudioCatalog } from './media/catalog.js';
import { MediaCoordinator } from './media/coordinator.js';
import { playableId, slug, uuid } from './media/input.js';
import { MediaJobs } from './media/jobs.js';
import { StreamCatalog } from './media/stream.js';

@Controller('api/stream')
class StreamingController {
  constructor(@Inject(StreamCatalog) private readonly stream: StreamCatalog) {}

  @Get('home')
  home() { return this.stream.home(); }

  @Get('titles')
  titles(@Query() query: Record<string, unknown>) { return this.stream.titles(query); }

  @Get('titles/:slug')
  title(@Param('slug') value: string) { return this.stream.title(slug(value)); }

  @Get('collections/:slug')
  collection(@Param('slug') value: string) { return this.stream.collection(slug(value)); }

  @Get('series/:slug')
  series(@Param('slug') value: string) { return this.stream.series(slug(value)); }

  @Get('videos')
  videos() { return this.stream.videos(); }

  @Get('videos/:id')
  video(@Param('id') id: string) { return this.stream.video(playableId(id)); }
}

@Controller('api/studio')
@UseGuards(StudioAccess)
class StudioController {
  constructor(
    @Inject(StudioCatalog) private readonly catalog: StudioCatalog,
    @Inject(MediaJobs) private readonly jobs: MediaJobs,
  ) {}

  @Get('access')
  access(@Res({ passthrough: true }) res: Response) { return { role: (res.locals.studioAccount as StudioAccount).role }; }

  @Get('titles')
  titles() { return this.catalog.titles(); }

  @Get('titles/:id')
  title(@Param('id') id: string) { return this.catalog.title(uuid(id)); }

  @Post('titles')
  createTitle(@Body() body: unknown) { return this.catalog.createTitle(body); }

  @Patch('titles/:id')
  editTitle(@Param('id') id: string, @Body() body: unknown) { return this.catalog.editTitle(uuid(id), body); }

  @Post('titles/:id/publish')
  @HttpCode(200)
  publishTitle(@Param('id') id: string) { return this.catalog.publishTitle(uuid(id)); }

  @Post('titles/:id/unpublish')
  @HttpCode(200)
  unpublishTitle(@Param('id') id: string) { return this.catalog.unpublishTitle(uuid(id)); }

  @Post('titles/:id/seasons')
  createSeason(@Param('id') id: string, @Body() body: unknown) { return this.catalog.createSeason(uuid(id), body); }

  @Post('seasons/:id/episodes')
  createEpisode(@Param('id') id: string, @Body() body: unknown) { return this.catalog.createEpisode(uuid(id), body); }

  @Patch('episodes/:id')
  editEpisode(@Param('id') id: string, @Body() body: unknown) { return this.catalog.editEpisode(uuid(id), body); }

  @Post('episodes/:id/publish')
  @HttpCode(200)
  publishEpisode(@Param('id') id: string) { return this.catalog.publishEpisode(uuid(id)); }

  @Post('episodes/:id/unpublish')
  @HttpCode(200)
  unpublishEpisode(@Param('id') id: string) { return this.catalog.unpublishEpisode(uuid(id)); }

  @Get('series')
  series() { return this.catalog.listSeries(); }

  @Get('series/:id')
  getSeries(@Param('id') id: string) { return this.catalog.getSeries(uuid(id)); }

  @Post('series')
  createSeries(@Body() body: unknown) { return this.catalog.createSeries(body); }

  @Patch('series/:id')
  editSeries(@Param('id') id: string, @Body() body: unknown) { return this.catalog.editSeries(uuid(id), body); }

  @Put('series/:id/titles')
  replaceSeriesTitles(@Param('id') id: string, @Body() body: unknown) {
    return this.catalog.replaceSeriesTitles(uuid(id), body);
  }

  @Post('playables/:id/uploads')
  createUpload(@Param('id') id: string, @Body() body: unknown) { return this.jobs.createUpload(playableId(id), body); }

  @Post('uploads/:id/renew')
  @HttpCode(200)
  renewUpload(@Param('id') id: string) { return this.jobs.renewUpload(uuid(id)); }

  @Post('uploads/:id/complete')
  @HttpCode(202)
  completeUpload(@Param('id') id: string) { return this.jobs.completeUpload(uuid(id)); }

  @Get('jobs/:id')
  status(@Param('id') id: string) { return this.jobs.status(uuid(id)); }

  @Post('jobs/:id/retry')
  @HttpCode(202)
  retry(@Param('id') id: string) { return this.jobs.retry(uuid(id)); }
}

@Controller('api/internal/transcode/jobs')
@UseGuards(WorkerAccess)
class TranscodeController {
  constructor(@Inject(MediaJobs) private readonly jobs: MediaJobs) {}

  @Post(':id/claim')
  @HttpCode(200)
  claim(@Param('id') id: string) { return this.jobs.claim(uuid(id)); }

  @Post(':id/heartbeat')
  @HttpCode(200)
  heartbeat(@Param('id') id: string, @Body() body: unknown) { return this.jobs.heartbeat(uuid(id), body); }

  @Post(':id/complete')
  @HttpCode(200)
  complete(@Param('id') id: string, @Body() body: unknown) { return this.jobs.complete(uuid(id), body); }

  @Post(':id/fail')
  @HttpCode(200)
  fail(@Param('id') id: string, @Body() body: unknown) { return this.jobs.fail(uuid(id), body); }
}

@Module({
  imports: [AuthModule],
  controllers: [StreamingController, StudioController, TranscodeController, AdminUsersController],
  providers: [StudioCatalog, StreamCatalog, MediaJobs, MediaAzure, MediaCoordinator, StudioAccess, WorkerAccess, AdminAccess, AccountAdministration],
})
export class StreamingModule {}
