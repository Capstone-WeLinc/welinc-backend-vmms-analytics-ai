import { Controller, Get, Param, Post, Query, ServiceUnavailableException } from '@nestjs/common';
import {
  AnalyticsService,
  type AnalyticsInsightJobStatusResponse,
} from './analytics.service';
import { SyncService } from './sync.service';
import { AnalyticsAccess } from '../auth/analytics-access';

@Controller()
export class AnalyticsController {
  constructor(
    private readonly analyticsService: AnalyticsService,
    private readonly syncService: SyncService,
  ) {}

  @AnalyticsAccess('admin')
  @Post(['sync', 'analytics/sync'])
  async triggerSync() {
    return this.syncService.syncNow();
  }

  @AnalyticsAccess('public')
  @Get('health')
  async getHealth() {
    if (!(await this.syncService.checkDatabase())) {
      throw new ServiceUnavailableException({ status: 'unavailable', service: 'welinc-backend-vmms-analytics-ai', database: 'failed' });
    }
    return { status: 'ok', service: 'welinc-backend-vmms-analytics-ai', database: 'ok', mode: 'microservice', port: process.env['PORT'] ?? 3001 };
  }

  @Get(['data-health', 'analytics/data-health'])
  getDataHealth() {
    return this.syncService.getDataHealth();
  }

  @Get('overview')
  async getOverview() {
    const [overview, forecast, anomalies, trends] = await Promise.all([
      this.analyticsService.getOverview(),
      this.analyticsService.getPredictiveForecast(),
      this.analyticsService.getAnomalies(),
      this.analyticsService.getExpandedTrends(),
    ]);
    return { ...overview, forecast, anomalies, trends };
  }

  @Get('analytics/overview')
  async getOverviewLegacy() {
    const [overview, forecast, anomalies, trends] = await Promise.all([
      this.analyticsService.getOverview(),
      this.analyticsService.getPredictiveForecast(),
      this.analyticsService.getAnomalies(),
      this.analyticsService.getExpandedTrends(),
    ]);
    return { ...overview, forecast, anomalies, trends };
  }

  @Get('vehicles')
  getVehicleKpis() {
    return this.analyticsService.getVehicleKpis();
  }

  @Get('analytics/vehicles')
  getVehicleKpisLegacy() {
    return this.analyticsService.getVehicleKpis();
  }

  @Get('insights')
  async getAiInsights() {
    const dataHealth = await this.syncService.getDataHealth();
    return this.analyticsService.getAiInsights(dataHealth.state === 'current');
  }

  @Get('analytics/insights')
  async getAiInsightsLegacy() {
    const dataHealth = await this.syncService.getDataHealth();
    return this.analyticsService.getAiInsights(dataHealth.state === 'current');
  }

  @Get(['insights/status', 'analytics/insights/status'])
  async getAiInsightJobStatus(): Promise<AnalyticsInsightJobStatusResponse> {
    const dataHealth = await this.syncService.getDataHealth();
    return this.analyticsService.getAiInsightJobStatus(
      dataHealth.state === 'current',
    );
  }

  @AnalyticsAccess('admin')
  @Post('insights/retry')
  async retryAiInsight() {
    const dataHealth = await this.syncService.getDataHealth();
    return this.analyticsService.retryFailedAiInsight(
      dataHealth.state === 'current',
    );
  }

  @Get('alerts')
  getAlerts() {
    return this.analyticsService.getAlerts();
  }

  @Get('analytics/alerts')
  getAlertsLegacy() {
    return this.analyticsService.getAlerts();
  }

  @Get('report')
  getReport() {
    return this.analyticsService.getReport();
  }

  @Get('analytics/report')
  getReportLegacy() {
    return this.analyticsService.getReport();
  }

  @Get('workorders')
  getWorkOrders() {
    return this.analyticsService.getWorkOrderSummary();
  }

  @Get('analytics/workorders')
  getWorkOrdersLegacy() {
    return this.analyticsService.getWorkOrderSummary();
  }

  @Get('workorders/mechanics')
  getMechanicWorkload() {
    return this.analyticsService.getMechanicWorkload();
  }

  @Get('analytics/workorders/mechanics')
  getMechanicWorkloadLegacy() {
    return this.analyticsService.getMechanicWorkload();
  }

  @Get('workorders/ai-insights')
  async getWorkOrderAiInsights() {
    const aiSummary = await this.analyticsService.getWorkOrderAiInsights();
    return { aiSummary };
  }

  @Get('analytics/workorders/ai-insights')
  async getWorkOrderAiInsightsLegacy() {
    const aiSummary = await this.analyticsService.getWorkOrderAiInsights();
    return { aiSummary };
  }

  @Get('workorders/list')
  getWorkOrderList(
    @Query('mechanic') mechanic?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
  ) {
    return this.analyticsService.getScheduleWorkOrders(mechanic, status, limit);
  }

  @Get('analytics/workorders/list')
  getWorkOrderListLegacy(
    @Query('mechanic') mechanic?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
  ) {
    return this.analyticsService.getScheduleWorkOrders(mechanic, status, limit);
  }

  @AnalyticsAccess('assigned')
  @Get('workorders/item/:id')
  getWorkOrderItem(@Param('id') id: string) {
    return this.analyticsService.getWorkOrderById(id);
  }

  @AnalyticsAccess('assigned')
  @Get('analytics/workorders/item/:id')
  getWorkOrderItemLegacy(@Param('id') id: string) {
    return this.analyticsService.getWorkOrderById(id);
  }

}
