import { Controller, Get, Query } from '@nestjs/common';
import { SyncService } from './sync.service';

@Controller('maintenance-schedules')
export class MaintenanceSchedulesController {
  constructor(
    private readonly syncService: SyncService,
  ) {}

  @Get('search')
  searchSchedules(
    @Query('q') query: string,
    @Query('limit') limit = '6',
  ) {
    return this.syncService.searchMaintenanceSchedules(query, limit);
  }

}
