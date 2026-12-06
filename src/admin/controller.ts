import { Body, Controller, Get, Inject, Param, Patch, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { AdminAccess, StudioAccess, type StudioAccount } from '../media/access.js';
import { uuid } from '../media/input.js';
import { AccountAdministration } from './users.js';

@Controller('api/studio/admin/users')
@UseGuards(StudioAccess, AdminAccess)
export class AdminUsersController {
  constructor(@Inject(AccountAdministration) private readonly accounts: AccountAdministration) {}

  @Get()
  list(@Query() query: Record<string, unknown>) { return this.accounts.list(query); }

  @Get(':id')
  detail(@Param('id') id: string) { return this.accounts.detail(uuid(id)); }

  @Patch(':id')
  update(@Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    const actor = res.locals.studioAccount as StudioAccount;
    return this.accounts.update(actor.id, uuid(id), body);
  }
}
