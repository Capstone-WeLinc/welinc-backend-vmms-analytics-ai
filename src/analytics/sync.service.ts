import { manilaMonthKey, reportingMonths } from './reporting-months';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { MaintenanceStatus, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { ServiceUnavailableException } from '@nestjs/common';
import {
  initializeDataMart,
  MaintenanceAlertRow,
  MaintenanceMonthlyTrendRow,
  MaintenanceScheduleSummaryRow,
  MaintenanceStatusSummaryRow,
  VehicleMaintenanceEvidenceRow,
  PreparedAnalyticsRows,
  replacePreparedAnalytics,
  replaceMaintenanceScheduleSummary,
  replaceVehicleSummary,
  VehicleMaintenanceKpiRow,
  VehicleSummaryRow,
  createAnalyticsSourceRevision,
} from './duckdb';
import { AnalyticsService } from './analytics.service';
import { DuckDbDataMartService } from './duckdb-datamart.service';
import { SemanticIndexService } from './semantic-index.service';
import { embeddingModel } from './gemini-embeddings';

const SEMANTIC_CATCHUP_BATCH_SIZE = 10;
const SEMANTIC_CATCHUP_BATCHES_PER_RUN = 2;

function dbPoolLimit(): number {
  const value = Number(process.env['DB_POOL_MAX']);
  return Number.isSafeInteger(value) && value > 0 ? value : 2;
}

const STATUS_ORDER = [
  MaintenanceStatus.UPCOMING,
  MaintenanceStatus.DUE,
  MaintenanceStatus.IN_PROGRESS,
  MaintenanceStatus.DONE,
  MaintenanceStatus.COMPLETED,
  MaintenanceStatus.OVERDUE,
  MaintenanceStatus.CANCELLED,
] as const;

const ACTIVE_STATUSES = new Set<MaintenanceStatus>([
  MaintenanceStatus.DUE,
  MaintenanceStatus.IN_PROGRESS,
  MaintenanceStatus.DONE,
  MaintenanceStatus.OVERDUE,
]);

export interface AnalyticsDataHealthResponse {
  state: 'current' | 'stale' | 'unavailable';
  reason?: string;
  generatedAt: string | null;
  sourceMaxUpdatedAt: string | null;
  ageSeconds: number | null;
  maxAgeMinutes: number;
  sourceCoverage: {
    state: 'verified' | 'mismatch' | 'unavailable';
    vehicles: { source: number | null; mart: number | null };
    schedules: { source: number | null; mart: number | null };
    statusesMatch: boolean | null;
    maintenanceCostMatches: boolean | null;
  };
  semanticIndex: {
    state: 'verified' | 'empty' | 'incomplete' | 'unavailable';
    searchMode: 'semantic' | 'keyword_fallback';
    eligibleRecords: number | null;
    indexedRecords: number | null;
    coveragePercentage: number | null;
    unmatchedRecords: number | null;
  };
}

function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function numericValue(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'object') {
    if (
      'toNumber' in (value as any) &&
      typeof (value as any).toNumber === 'function'
    ) {
      const num = (value as any).toNumber();
      return Number.isFinite(num) ? num : 0;
    }
  }
  const str = String(value).trim();
  if (!str) return 0;
  const parsed = Number(str.replace(/[^0-9.-]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function sumFieldFromObject(value: unknown, targetKeys: string[]): number {
  if (value === null || value === undefined) return 0;
  if (Array.isArray(value)) {
    return value.reduce(
      (total, item) => total + sumFieldFromObject(item, targetKeys),
      0,
    );
  }
  if (typeof value !== 'object') return 0;

  if (
    ('toNumber' in (value as any) &&
      typeof (value as any).toNumber === 'function') ||
    value instanceof Date
  ) {
    return 0;
  }

  let sum = 0;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (targetKeys.includes(key)) {
      sum += numericValue(child);
    } else if (child && typeof child === 'object') {
      sum += sumFieldFromObject(child, targetKeys);
    }
  }
  return sum;
}

function schedulePartsCost(schedule: {
  partsCost: unknown;
  workOrderProgress?: unknown;
}): number {
  const parts = numericValue(schedule.partsCost);
  if (parts > 0) return parts;

  if (schedule.workOrderProgress) {
    const fromJson = sumFieldFromObject(schedule.workOrderProgress, [
      'partsCost',
      'parts_cost',
    ]);
    if (fromJson > 0) return fromJson;
  }
  return 0;
}

function scheduleLaborCost(schedule: {
  laborCost: unknown;
  workOrderProgress?: unknown;
}): number {
  const labor = numericValue(schedule.laborCost);
  if (labor > 0) return labor;

  if (schedule.workOrderProgress) {
    const fromJson = sumFieldFromObject(schedule.workOrderProgress, [
      'laborCost',
      'labor_cost',
    ]);
    if (fromJson > 0) return fromJson;
  }
  return 0;
}

/** Derive maintenance cost from dedicated scalar columns or workOrderProgress JSON (totalCost preferred). */
export function scheduleTotalCost(schedule: {
  totalCost: unknown;
  partsCost: unknown;
  laborCost: unknown;
  workOrderProgress?: unknown;
}): number {
  const total = numericValue(schedule.totalCost);
  if (total > 0) return total;

  const parts = schedulePartsCost(schedule);
  const labor = scheduleLaborCost(schedule);
  if (parts + labor > 0) return parts + labor;

  if (schedule.workOrderProgress) {
    const fromJson = sumFieldFromObject(schedule.workOrderProgress, [
      'totalCost',
      'total_cost',
      'cost',
    ]);
    if (fromJson > 0) return fromJson;
  }

  return 0;
}


function analyticsStatus(
  status: MaintenanceStatus,
  _dueDate: Date | null,
  _generatedAt: Date,
): MaintenanceStatus {
  return status;
}

type InspectionFinding = {
  vehicleId: string;
  scheduleId: string;
  itemId: string;
  label: string;
  note: string;
  status: string;
  reviewedAt: string;
};

type RepairReferral = {
  id: string;
  vehicleId: string;
  maintenanceScheduleId: string | null;
  status: string;
  requestPayload: unknown;
  repairTicketNumber: string | null;
  repairStatus: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function inspectionHistory(progress: unknown): Array<Record<string, unknown>> {
  const history = asRecord(progress).inspectionHistory;
  return Array.isArray(history) ? history.map(asRecord) : [];
}

function failedItems(payload: unknown): Array<{ itemId: string; label: string; note: string }> {
  const root = asRecord(payload);
  const candidates = [root.inspectionItems, root.failedItems, root.findings, root.items];
  const rows = candidates.find(Array.isArray) as unknown[] | undefined;
  return (rows ?? []).map(asRecord).flatMap((item) => {
    const itemId = String(item.checklistItemId ?? item.id ?? '').trim();
    if (!itemId) return [];
    return [{
      itemId,
      label: String(item.label ?? item.itemLabel ?? 'Checklist item'),
      note: String(item.note ?? item.finding ?? ''),
    }];
  });
}

@Injectable()
export class SyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SyncService.name);
  private pool: pg.Pool | null = null;
  private prisma: PrismaClient | null = null;
  private listenClient: pg.Client | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private embeddingTimer: NodeJS.Timeout | null = null;
  private isSyncing = false;
  private syncFallbackIntervalMs = 30_000;
  private consecutiveSyncFailures = 0;

  constructor(
    private readonly analyticsService: AnalyticsService,
    private readonly dataMartService: DuckDbDataMartService,
    private readonly semanticIndexService: SemanticIndexService,
  ) {}

  async onModuleInit(): Promise<void> {
    const connectionString = process.env['DATABASE_URL'];
    if (!connectionString) {
      this.logger.warn('DATABASE_URL is not set. Auto-sync disabled.');
      return;
    }

    const connectionTimeoutMillis = positiveNumber(
      process.env['DB_CONNECTION_TIMEOUT_MS'],
      10_000,
    );
    const queryTimeoutMillis = positiveNumber(
      process.env['DB_QUERY_TIMEOUT_MS'],
      15_000,
    );
    this.pool = new pg.Pool({
      connectionString,
      max: Math.max(1, dbPoolLimit() - 1),
      connectionTimeoutMillis,
      query_timeout: queryTimeoutMillis,
    });
    this.prisma = new PrismaClient({ adapter: new PrismaPg(this.pool) });
    this.semanticIndexService.setPrismaClient(this.prisma);


    const syncOnStartup = process.env['SYNC_ON_STARTUP'] !== 'false';
    if (syncOnStartup) {
      this.logger.log('Running initial PostgreSQL -> DuckDB sync...');
      try {
        await this.syncNow();
      } catch (err) {
        this.consecutiveSyncFailures = 1;
        this.logger.error('Startup sync failed:', err);
      }
    }

    // Schedule fallback periodic sync (5 seconds for real-time responsiveness)
    const fallbackSeconds = Number(
      process.env['SYNC_FALLBACK_INTERVAL_SECONDS'] ?? 5,
    );
    this.syncFallbackIntervalMs =
      (Number.isFinite(fallbackSeconds) && fallbackSeconds > 0
        ? fallbackSeconds
        : 5) * 1000;
    this.schedulePeriodicSync(
      this.consecutiveSyncFailures > 0
        ? this.periodicSyncRetryDelay()
        : this.syncFallbackIntervalMs,
    );

    // Setup PostgreSQL LISTEN/NOTIFY for real-time updates
    if (dbPoolLimit() > 1) this.setupListenNotify(connectionString);

    const catchupSeconds = Number(
      process.env['EMBEDDING_CATCHUP_INTERVAL_SECONDS'] ?? 3600,
    );
    const embeddingIntervalMs =
      (Number.isFinite(catchupSeconds) && catchupSeconds > 0 ? catchupSeconds : 3600) *
      1000;
    void this.runSemanticIndexCatchup();
    this.embeddingTimer = setInterval(() => void this.runSemanticIndexCatchup(), embeddingIntervalMs);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.intervalTimer) clearTimeout(this.intervalTimer);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.embeddingTimer) clearInterval(this.embeddingTimer);

    if (this.listenClient) {
      try {
        await this.listenClient.end();
      } catch {}
    }

    if (this.prisma) {
      await this.prisma.$disconnect().catch(() => undefined);
    }

    if (this.pool) {
      await this.pool.end().catch(() => undefined);
    }
  }

  private setupListenNotify(connectionString: string): void {
    try {
      this.listenClient = new pg.Client({
        connectionString,
        connectionTimeoutMillis: positiveNumber(
          process.env['DB_CONNECTION_TIMEOUT_MS'],
          10_000,
        ),
      });
      this.listenClient.connect(async (err) => {
        if (err) {
          this.logger.warn(
            `Failed to connect PG LISTEN client: ${err.message}. Relying on fallback timer.`,
          );
          return;
        }
        this.logger.log('Connected PG LISTEN client for real-time sync.');

        const channels = ['vmms_data_changed', 'vehicles_changed', 'schedules_changed'];
        for (const ch of channels) {
          try {
            await this.listenClient?.query(`LISTEN ${ch}`);
          } catch {}
        }

        this.listenClient?.on('notification', (msg) => {
          this.logger.log(`Received PG NOTIFY on channel: ${msg.channel}`);
          this.scheduleDebouncedSync();
        });

        this.listenClient?.on('error', (clientErr) => {
          this.logger.warn(`PG LISTEN client error: ${clientErr.message}`);
        });
      });
    } catch (err) {
      this.logger.warn(`Could not set up LISTEN/NOTIFY: ${err}`);
    }
  }

  private periodicSyncRetryDelay(): number {
    const baseDelay = Math.max(this.syncFallbackIntervalMs, 30_000);
    return Math.min(
      5 * 60_000,
      baseDelay * 2 ** Math.min(this.consecutiveSyncFailures - 1, 4),
    );
  }

  private schedulePeriodicSync(delayMs: number): void {
    if (this.intervalTimer) clearTimeout(this.intervalTimer);
    this.intervalTimer = setTimeout(() => {
      this.intervalTimer = null;
      void this.runPeriodicSync();
    }, delayMs);
  }

  private async runPeriodicSync(): Promise<void> {
    try {
      await this.syncNow();
      this.consecutiveSyncFailures = 0;
      this.schedulePeriodicSync(this.syncFallbackIntervalMs);
    } catch {
      this.consecutiveSyncFailures = Math.min(this.consecutiveSyncFailures + 1, 10);
      const retryDelay = this.periodicSyncRetryDelay();
      this.logger.warn(
        `Periodic sync failed; retrying in ${Math.ceil(retryDelay / 1000)} seconds.`,
      );
      this.schedulePeriodicSync(retryDelay);
    }
  }

  private scheduleDebouncedSync(): void {
    const debounceMs = Number(process.env['SYNC_DEBOUNCE_MS'] ?? 500);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);

    this.debounceTimer = setTimeout(() => {
      this.syncNow().catch((err) =>
        this.logger.error('Debounced sync failed:', err),
      );
    }, debounceMs);
  }

  async checkDatabase(): Promise<boolean> {
    if (!this.pool) return false;
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async getDataHealth(): Promise<AnalyticsDataHealthResponse> {
    const maxAgeMinutes = positiveNumber(
      process.env['ANALYTICS_MAX_AGE_MINUTES'],
      1440,
    );
    const unavailable = (
      reason: string,
      sourceCoverage: AnalyticsDataHealthResponse['sourceCoverage'] = {
        state: 'unavailable',
        vehicles: { source: null, mart: null },
        schedules: { source: null, mart: null },
        statusesMatch: null,
        maintenanceCostMatches: null,
      },
      semanticIndex: AnalyticsDataHealthResponse['semanticIndex'] = {
        state: 'unavailable',
        searchMode: 'keyword_fallback',
        eligibleRecords: null,
        indexedRecords: null,
        coveragePercentage: null,
        unmatchedRecords: null,
      },
    ): AnalyticsDataHealthResponse => ({
      state: 'unavailable',
      reason,
      generatedAt: null,
      sourceMaxUpdatedAt: null,
      ageSeconds: null,
      maxAgeMinutes,
      sourceCoverage,
      semanticIndex,
    });

    if (!this.prisma || !(await this.checkDatabase())) {
      return unavailable('source_database_unavailable');
    }

    try {
      const [
        sourceVehicleCount,
        sourceSchedules,
        martVehicleRows,
        martScheduleRows,
        martStatusRows,
        snapshotRows,
      ] = await Promise.all([
        this.prisma.vehicle.count({ where: { deletedAt: null } }),
        this.prisma.maintenanceSchedule.findMany({
          where: { deletedAt: null },
          select: {
            status: true,
            totalCost: true,
            partsCost: true,
            laborCost: true,
            workOrderProgress: true,
          },
        }),
        this.dataMartService.query(
          'SELECT COUNT(*) AS count FROM vehicle_summary',
        ),
        this.dataMartService.query(
          'SELECT COUNT(*) AS count FROM maintenance_schedule_summary',
        ),
        this.dataMartService.query(
          'SELECT status, scheduleCount FROM maintenance_status_summary',
        ),
        this.dataMartService.query(
          `SELECT CAST(generatedAt AS VARCHAR) AS generatedAt,
                  CAST(sourceMaxUpdatedAt AS VARCHAR) AS sourceMaxUpdatedAt,
                  totalVehicles, totalSchedules, totalMaintenanceCost,
                  completionRate, fleetPerformance
           FROM analytics_snapshot WHERE snapshotKey = 'current'`,
        ),
      ]);

      const sourceScheduleCount = sourceSchedules.length;
      const martVehicleCount = Number(martVehicleRows[0]?.['count'] ?? 0);
      const martScheduleCount = Number(martScheduleRows[0]?.['count'] ?? 0);
      const sourceStatuses = new Map<string, number>();
      for (const schedule of sourceSchedules) {
        sourceStatuses.set(
          schedule.status,
          (sourceStatuses.get(schedule.status) ?? 0) + 1,
        );
      }
      const martStatuses = new Map(
        martStatusRows.map((row) => [
          String(row['status']),
          Number(row['scheduleCount']),
        ]),
      );
      const statusesMatch = [
        ...new Set([...sourceStatuses.keys(), ...martStatuses.keys()]),
      ].every(
        (status) =>
          (sourceStatuses.get(status as MaintenanceStatus) ?? 0) ===
          (martStatuses.get(status) ?? 0),
      );
      const sourceMaintenanceCost = round(
        sourceSchedules.reduce(
          (total, schedule) =>
            total + round(scheduleTotalCost(schedule)),
          0,
        ),
      );
      const snapshot = snapshotRows[0];
      const snapshotCountsMatch =
        snapshot !== undefined &&
        Number(snapshot['totalVehicles']) === sourceVehicleCount &&
        Number(snapshot['totalSchedules']) === sourceScheduleCount;
      const maintenanceCostMatches =
        snapshot !== undefined &&
        Math.abs(
          Number(snapshot['totalMaintenanceCost']) - sourceMaintenanceCost,
        ) < 0.01;
      const sourceCoverage: AnalyticsDataHealthResponse['sourceCoverage'] = {
        state:
          sourceVehicleCount === martVehicleCount &&
          sourceScheduleCount === martScheduleCount &&
          statusesMatch &&
          snapshotCountsMatch &&
          maintenanceCostMatches
            ? 'verified'
            : 'mismatch',
        vehicles: { source: sourceVehicleCount, mart: martVehicleCount },
        schedules: {
          source: sourceScheduleCount,
          mart: martScheduleCount,
        },
        statusesMatch,
        maintenanceCostMatches,
      };

      if (!snapshot) {
        return unavailable('snapshot_missing', sourceCoverage);
      }

      const generatedAt = String(snapshot['generatedAt'] ?? '');
      const generatedTime = Date.parse(generatedAt);
      const sourceMaxUpdatedAt =
        snapshot['sourceMaxUpdatedAt'] == null
          ? null
          : String(snapshot['sourceMaxUpdatedAt']);
      const sourceTime = sourceMaxUpdatedAt
        ? Date.parse(sourceMaxUpdatedAt)
        : null;
      const snapshotMetrics = [
        snapshot['totalVehicles'],
        snapshot['totalSchedules'],
        snapshot['totalMaintenanceCost'],
        snapshot['completionRate'],
        snapshot['fleetPerformance'],
      ].map(Number);
      if (
        !Number.isFinite(generatedTime) ||
        generatedTime > Date.now() + 60_000 ||
        (sourceMaxUpdatedAt !== null &&
          (!Number.isFinite(sourceTime) ||
            Number(sourceTime) > Date.now() + 60_000)) ||
        (sourceScheduleCount + sourceVehicleCount > 0 &&
          sourceMaxUpdatedAt === null) ||
        snapshotMetrics.some(
          (value) => !Number.isFinite(value) || value < 0,
        ) ||
        snapshotMetrics[3] > 100 ||
        snapshotMetrics[4] > 100
      ) {
        return unavailable('snapshot_invalid', sourceCoverage);
      }

      const semanticIndex = await this.getSemanticIndexCoverage();
      if (sourceCoverage.state !== 'verified') {
        return unavailable(
          'source_mart_mismatch',
          sourceCoverage,
          semanticIndex,
        );
      }

      const ageSeconds = Math.max(
        0,
        Math.floor((Date.now() - generatedTime) / 1000),
      );
      return {
        state: ageSeconds > maxAgeMinutes * 60 ? 'stale' : 'current',
        generatedAt,
        sourceMaxUpdatedAt,
        ageSeconds,
        maxAgeMinutes,
        sourceCoverage,
        semanticIndex,
      };
    } catch {
      this.logger.warn('Analytics data-health validation failed.');
      return unavailable('validation_failed');
    }
  }

  private async getSemanticIndexCoverage(): Promise<
    AnalyticsDataHealthResponse['semanticIndex']
  > {
    try {
      const [schedules, templates, embeddings, vectorStatus] = await Promise.all([
        this.prisma!.maintenanceSchedule.findMany({
          where: { deletedAt: null },
          select: { id: true },
        }),
        this.prisma!.checklistTemplate.findMany({
          where: { deletedAt: null },
          select: {
            id: true,
            type: true,
            items: {
              where: { deletedAt: null },
              select: { text: true },
            },
          },
        }),
        this.prisma!.$queryRaw<
          Array<{
            scheduleId: string | null;
            templateId: string | null;
            sourceType: string;
            model: string;
          }>
        >`
          SELECT "scheduleId", "templateId", "sourceType", "model"
          FROM public."maintenance_embeddings"
        `,
        this.prisma!.$queryRaw<Array<{ available: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS available
        `,
      ]);
      const eligibleSources = new Set([
        ...schedules.map((schedule) => `MAINTENANCE_SCHEDULE:${schedule.id}`),
        ...templates
          .filter((template) =>
            [template.type, ...template.items.map((item) => item.text)].some(
              (text) => text.trim(),
            ),
          )
          .map((template) => `CHECKLIST_TEMPLATE:${template.id}`),
      ]);
      const usableEmbeddings = embeddings.filter(
        (embedding) => embedding.model === embeddingModel(),
      );
      const indexedSources = usableEmbeddings.map((embedding) => {
        if (
          embedding.sourceType === 'MAINTENANCE_SCHEDULE' &&
          embedding.scheduleId
        ) {
          return `MAINTENANCE_SCHEDULE:${embedding.scheduleId}`;
        }
        if (
          embedding.sourceType === 'CHECKLIST_TEMPLATE' &&
          embedding.templateId
        ) {
          return `CHECKLIST_TEMPLATE:${embedding.templateId}`;
        }
        return `INVALID:${embedding.sourceType}`;
      });
      const indexedSet = new Set(indexedSources);
      const unmatchedRecords = [...eligibleSources].filter(
        (source) => !indexedSet.has(source),
      ).length;
      const extraRecords = [...indexedSet].filter(
        (source) => !eligibleSources.has(source),
      ).length;
      const duplicates = indexedSources.length - indexedSet.size;
      const searchMode: AnalyticsDataHealthResponse['semanticIndex']['searchMode'] =
        Boolean(process.env['GEMINI_API_KEY']?.trim()) &&
        vectorStatus[0]?.available &&
        usableEmbeddings.length > 0
          ? 'semantic'
          : 'keyword_fallback';
      const exact =
        unmatchedRecords === 0 && extraRecords === 0 && duplicates === 0;
      const eligibleRecords = eligibleSources.size;
      const coveragePercentage =
        eligibleRecords === 0
          ? exact
            ? 100
            : 0
          : round(
              ((eligibleRecords - unmatchedRecords) / eligibleRecords) * 100,
              1,
            );

      return {
        state:
          eligibleRecords === 0 && exact
            ? 'empty'
            : exact
              ? 'verified'
              : 'incomplete',
        searchMode,
        eligibleRecords,
        indexedRecords: usableEmbeddings.length,
        coveragePercentage,
        unmatchedRecords: unmatchedRecords + extraRecords + duplicates,
      };
    } catch {
      this.logger.warn('Semantic embedding coverage is unavailable.');
      return {
        state: 'unavailable',
        searchMode: 'keyword_fallback',
        eligibleRecords: null,
        indexedRecords: null,
        coveragePercentage: null,
        unmatchedRecords: null,
      };
    }
  }

  async syncNow(): Promise<{ success: boolean; message: string }> {
    if (this.isSyncing) {
      return { success: true, message: 'Sync already in progress.' };
    }
    if (!this.prisma) {
      const connectionString = process.env['DATABASE_URL'];
      if (!connectionString) {
        throw new Error('DATABASE_URL is not configured.');
      }
      this.pool = new pg.Pool({
        connectionString,
        max: Math.max(1, dbPoolLimit() - 1),
        connectionTimeoutMillis: positiveNumber(
          process.env['DB_CONNECTION_TIMEOUT_MS'],
          10_000,
        ),
        query_timeout: positiveNumber(
          process.env['DB_QUERY_TIMEOUT_MS'],
          15_000,
        ),
      });
      this.prisma = new PrismaClient({ adapter: new PrismaPg(this.pool) });
      this.semanticIndexService.setPrismaClient(this.prisma);
    }

    this.isSyncing = true;
    const startTime = Date.now();

    try {
      const duckdb = await this.dataMartService.getConnection();
      await initializeDataMart(duckdb);

      const [vehicles, schedules] = await Promise.all([
          this.prisma.vehicle.findMany({
            where: { deletedAt: null },
            select: {
              id: true,
              plateNumber: true,
              model: true,
              status: true,
              odometer: true,
              updatedAt: true,
            },
          }),
          this.prisma.maintenanceSchedule.findMany({
            where: { deletedAt: null },
            select: {
              id: true,
              vehicleId: true,
              title: true,
              triggerType: true,
              intervalType: true,
              assignedMechanic: true,
              status: true,
              odometerReading: true,
              startReferenceDate: true,
              targetDueDate: true,
              createdAt: true,
              updatedAt: true,
              partsCost: true,
              laborCost: true,
              totalCost: true,
              workOrderProgress: true,
            },
          }),
        ]);

      const referralColumns = await this.prisma.$queryRawUnsafe<
        Array<{ columnName: string }>
      >(`
        SELECT column_name AS "columnName"
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'vmms_repair_referrals'
      `);
      const referralColumnNames = new Set(
        referralColumns.map((column) => column.columnName),
      );
      let referrals: RepairReferral[] = [];
      if (referralColumnNames.size === 0) {
        this.logger.warn(
          'VMMS repair referral table is unavailable; syncing analytics without referral signals.',
        );
      } else {
        const sourceFilter = referralColumnNames.has('source')
          ? "WHERE source = 'INSPECTION'"
          : '';
        if (!sourceFilter) {
          this.logger.warn(
            'VMMS repair referral source column is unavailable; treating existing referrals as inspection referrals for this sync.',
          );
        }
        referrals = await this.prisma.$queryRawUnsafe<RepairReferral[]>(`
          SELECT id::text AS "id", vehicle_id::text AS "vehicleId",
                 maintenance_schedule_id::text AS "maintenanceScheduleId",
                 status::text AS "status", request_payload AS "requestPayload",
                 repair_ticket_number AS "repairTicketNumber",
                 repair_status AS "repairStatus", created_at AS "createdAt",
                 updated_at AS "updatedAt"
          FROM vmms_repair_referrals
          ${sourceFilter}
        `);
      }


        type VehicleRecord = (typeof vehicles)[number];
        type ScheduleRecord = (typeof schedules)[number];

        const schedulesByPlate = new Map<string, ScheduleRecord[]>();
        for (const schedule of schedules) {
          const current = schedulesByPlate.get(schedule.vehicleId) ?? [];
          current.push(schedule);
          schedulesByPlate.set(schedule.vehicleId, current);
        }
        const vehicleById = new Map<string, VehicleRecord>(
          vehicles.map((vehicle) => [vehicle.id, vehicle]),
        );
        const vehicleByPlate = new Map<string, VehicleRecord>(
          vehicles.map((vehicle) => [vehicle.plateNumber, vehicle]),
        );
        const stableVehicleForSchedule = (vehicleReference: string) =>
          vehicleById.get(vehicleReference) ?? vehicleByPlate.get(vehicleReference);

        const vehicleRows: VehicleSummaryRow[] = vehicles.map((vehicle) => {
          const matching = schedulesByPlate.get(vehicle.id) ?? [];
          const latest = matching.reduce<Date | null>(
            (current, schedule) =>
              !current || schedule.createdAt > current
                ? schedule.createdAt
                : current,
            null,
          );
          return {
            vehicleId: vehicle.id,
            plateNumber: vehicle.plateNumber,
            vehicleModel: vehicle.model,
            vehicleStatus: vehicle.status,
            currentOdometer: vehicle.odometer,
            totalMaintenanceSchedules: matching.length,
            latestMaintenanceDate: latest,
          };
        });

        const generatedAt = new Date();
        const startOfToday = new Date(
          Date.UTC(
            generatedAt.getUTCFullYear(),
            generatedAt.getUTCMonth(),
            generatedAt.getUTCDate(),
          ),
        );
        const dueSoonCutoff = new Date(
          startOfToday.getTime() + 7 * 24 * 60 * 60 * 1000,
        );

        const scheduleStatusMap = new Map<string, MaintenanceStatus>(
          schedules.map((schedule) => [
            schedule.id,
            analyticsStatus(
              schedule.status,
              schedule.targetDueDate,
              generatedAt,
            ),
          ]),
        );

        const historyRows = schedules.flatMap((schedule) =>
          inspectionHistory(schedule.workOrderProgress).flatMap((event) => {
            const reviewedAt = String(event.reviewedAt ?? event.createdAt ?? schedule.updatedAt.toISOString());
            const items = Array.isArray(event.items) ? event.items.map(asRecord) : [];
            return items.flatMap((item): InspectionFinding[] => {
              const itemId = String(item.id ?? item.checklistItemId ?? '').trim();
              const status = String(item.status ?? '').toLowerCase();
              if (!itemId || !['pass', 'fail'].includes(status)) return [];
              return [{
                vehicleId: stableVehicleForSchedule(schedule.vehicleId)?.id ?? schedule.vehicleId,
                scheduleId: schedule.id,
                itemId,
                label: String(item.label ?? 'Checklist item'),
                note: String(item.note ?? ''),
                status,
                reviewedAt,
              }];
            });
          }),
        );
        const latestFindingByItem = new Map<string, InspectionFinding>();
        for (const finding of historyRows) {
          const key = `${finding.vehicleId}:${finding.itemId}`;
          const previous = latestFindingByItem.get(key);
          if (!previous || Date.parse(finding.reviewedAt) >= Date.parse(previous.reviewedAt)) {
            latestFindingByItem.set(key, finding);
          }
        }
        const activeFindings = [...latestFindingByItem.values()].filter((finding) => finding.status === 'fail');
        const referralItems = new Map<string, ReturnType<typeof failedItems>>(
          referrals.map((referral) => [referral.id, failedItems(referral.requestPayload)]),
        );
        const passDatesByVehicle = new Map<string, number[]>();
        for (const event of schedules.flatMap((schedule) => inspectionHistory(schedule.workOrderProgress).map((entry) => ({ schedule, entry })))) {
          if (String(event.entry.outcome ?? '').toUpperCase() === 'PASS') {
            const date = Date.parse(String(event.entry.reviewedAt ?? ''));
            if (Number.isFinite(date)) {
              const stableVehicleId = stableVehicleForSchedule(event.schedule.vehicleId)?.id ?? event.schedule.vehicleId;
              const current = passDatesByVehicle.get(stableVehicleId) ?? [];
              current.push(date);
              passDatesByVehicle.set(stableVehicleId, current);
            }
          }
        }
        for (const dates of passDatesByVehicle.values()) dates.sort((a, b) => a - b);
        const evidenceByVehicle = new Map<string, VehicleMaintenanceEvidenceRow>();
        const referralWindowStart = generatedAt.getTime() - 365 * 24 * 60 * 60 * 1000;
        for (const vehicle of vehicles) {
          const vehicleFindings = activeFindings.filter((finding) => finding.vehicleId === vehicle.id);
          const vehicleReferrals = referrals.filter((referral) => referral.vehicleId === vehicle.id).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
          let referralEpisodes12m = 0;
          const recurringItems = new Set<string>();
          const previouslyRepairedItemIds = new Set<string>();
          let previousClosedAndVerifiedAt: number | null = null;
          const referralSummaries = vehicleReferrals.map((referral, referralIndex) => {
            const referredItems = referralItems.get(referral.id) ?? [];
            const createdAt = referral.createdAt.getTime();
            const closed = String(referral.repairStatus ?? '').toUpperCase() === 'CLOSED';
            const nextReferralAt = vehicleReferrals[referralIndex + 1]?.createdAt.getTime() ?? Number.POSITIVE_INFINITY;
            const closedAt = Math.max(createdAt, referral.updatedAt.getTime());
            const passAt = (passDatesByVehicle.get(vehicle.id) ?? []).find((date) => date > closedAt && date < nextReferralAt) ?? 0;
            const verified = closed && passAt > closedAt;
            const terminal = ['REJECTED', 'CANCELLED'].includes(String(referral.status).toUpperCase()) || String(referral.repairStatus ?? '').toUpperCase() === 'CANCELLED';
            const open = !terminal && !verified;
            const recurrence = createdAt >= referralWindowStart && previousClosedAndVerifiedAt !== null && previousClosedAndVerifiedAt < createdAt;
            if (recurrence) {
              referralEpisodes12m += 1;
              for (const item of referredItems) {
                if (previouslyRepairedItemIds.has(item.itemId)) recurringItems.add(item.itemId);
              }
            }
            if (verified) {
              previousClosedAndVerifiedAt = Math.max(previousClosedAndVerifiedAt ?? 0, passAt);
              for (const item of referredItems) previouslyRepairedItemIds.add(item.itemId);
            }
            return {
              id: referral.id,
              scheduleId: referral.maintenanceScheduleId,
              ticket: referral.repairTicketNumber,
              status: referral.status,
              repairStatus: referral.repairStatus,
              createdAt: referral.createdAt.toISOString(),
              open,
              recurrence,
              items: referredItems,
            };
          });
          const openReferrals = referralSummaries.filter((referral) => referral.open);
          evidenceByVehicle.set(vehicle.id, {
            vehicleId: vehicle.id,
            unresolvedFindings: vehicleFindings.length,
            openRepairFollowUps: openReferrals.length ? 1 : 0,
            referralEpisodes12m,
            recurringItemIds: [...recurringItems],
            findingsJson: JSON.stringify(vehicleFindings),
            referralsJson: JSON.stringify(referralSummaries),
          });
        }
        const maintenanceEvidence = [...evidenceByVehicle.values()];

        const scheduleRows: MaintenanceScheduleSummaryRow[] = schedules.map(
          (schedule) => ({
            scheduleId: schedule.id,
            vehiclePlate:
              vehicleById.get(schedule.vehicleId)?.plateNumber ??
              schedule.vehicleId,
            maintenanceTitle: schedule.title,
            triggerType: schedule.triggerType,
            intervalType: schedule.intervalType,
            assignedMechanic: schedule.assignedMechanic ?? '',
            scheduleStatus: scheduleStatusMap.get(schedule.id) ?? schedule.status,
            odometerReading: schedule.odometerReading,
            nextDueDate: schedule.targetDueDate,
            partsCost: round(schedulePartsCost(schedule)),
            laborCost: round(scheduleLaborCost(schedule)),
            totalCost: round(scheduleTotalCost(schedule)),

            createdAt: schedule.createdAt,
          }),
        );

        const scheduleCost = new Map<string, number>(
          schedules.map((schedule) => [
            schedule.id,
            round(scheduleTotalCost(schedule)),
          ]),
        );

        const isDueWithin7Days = (schedule: ScheduleRecord) => {
          const status = scheduleStatusMap.get(schedule.id)!;
          const dueDate = schedule.targetDueDate;
          return (
            status !== MaintenanceStatus.DONE &&
            status !== MaintenanceStatus.COMPLETED &&
            status !== MaintenanceStatus.CANCELLED &&
            status !== MaintenanceStatus.OVERDUE &&
            dueDate !== null &&
            dueDate.getTime() >= startOfToday.getTime() &&
            dueDate.getTime() <= dueSoonCutoff.getTime()
          );
        };

        const statusCounts = new Map<MaintenanceStatus, number>(
          STATUS_ORDER.map((status) => [status, 0]),
        );
        for (const status of scheduleStatusMap.values()) {
          statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
        }

        const statusSummary: MaintenanceStatusSummaryRow[] = STATUS_ORDER.map(
          (status) => {
            const scheduleCount = statusCounts.get(status) ?? 0;
            return {
              status,
              scheduleCount,
              percentage: schedules.length
                ? round((scheduleCount / schedules.length) * 100)
                : 0,
            };
          },
        );

        const monthlyTrends: MaintenanceMonthlyTrendRow[] = reportingMonths(
          generatedAt,
        ).map((monthKey) => {
          const matching = schedules.filter(
            (schedule) =>
              manilaMonthKey(schedule.startReferenceDate ?? schedule.createdAt) ===
              monthKey,
          );
          return {
            monthKey,
            scheduledCount: matching.length,
            completedCount: matching.filter(
              (schedule) =>
                scheduleStatusMap.get(schedule.id) ===
                MaintenanceStatus.COMPLETED,
            ).length,
            activeCount: matching.filter((schedule) =>
              ACTIVE_STATUSES.has(scheduleStatusMap.get(schedule.id)!),
            ).length,
            overdueCount: matching.filter(
              (schedule) =>
                scheduleStatusMap.get(schedule.id) ===
                MaintenanceStatus.OVERDUE,
            ).length,
            maintenanceCost: round(
              matching.reduce(
                (total, schedule) =>
                  total + (scheduleCost.get(schedule.id) ?? 0),
                0,
              ),
            ),
          };
        });

        const schedulesForVehicle = (vehicle: VehicleRecord) =>
          [
            ...(schedulesByPlate.get(vehicle.plateNumber) ?? []),
            ...(schedulesByPlate.get(vehicle.id) ?? []),
          ].filter(
            (schedule, index, rows) =>
              rows.findIndex((candidate) => candidate.id === schedule.id) ===
              index,
          );

        const vehicleKpis: VehicleMaintenanceKpiRow[] = vehicles.map(
          (vehicle) => {
            const matching = schedulesForVehicle(vehicle);
            const active = matching.filter((schedule) =>
              ACTIVE_STATUSES.has(scheduleStatusMap.get(schedule.id)!),
            );
            const completed = matching.filter(
              (schedule) =>
                scheduleStatusMap.get(schedule.id) ===
                MaintenanceStatus.COMPLETED,
            );
            const overdue = matching.filter(
              (schedule) =>
                scheduleStatusMap.get(schedule.id) ===
                MaintenanceStatus.OVERDUE,
            );
            const dueWithin7DaysCount = matching.filter(isDueWithin7Days).length;
            const dates = matching.map((schedule) => schedule.createdAt);
            const openDueDates = matching
              .filter((schedule) => {
                const status = scheduleStatusMap.get(schedule.id)!;
                return (
                  status !== MaintenanceStatus.DONE &&
                  status !== MaintenanceStatus.COMPLETED &&
                  status !== MaintenanceStatus.CANCELLED
                );
              })
              .map((schedule) => schedule.targetDueDate)
              .filter((date): date is Date => date !== null)
              .sort((left, right) => left.getTime() - right.getTime());
            const riskLevel: VehicleMaintenanceKpiRow['riskLevel'] =
              overdue.length
                ? 'HIGH'
                : active.length || dueWithin7DaysCount || vehicle.status !== 'AVAILABLE'
                  ? 'MEDIUM'
                  : 'LOW';

            return {
              vehicleId: vehicle.id,
              plateNumber: vehicle.plateNumber,
              vehicleModel: vehicle.model,
              vehicleStatus: vehicle.status,
              currentOdometer: vehicle.odometer,
              totalSchedules: matching.length,
              activeSchedules: active.length,
              completedSchedules: completed.length,
              overdueSchedules: overdue.length,
              dueWithin7Days: dueWithin7DaysCount,
              maintenanceCost: round(
                matching.reduce(
                  (total, schedule) =>
                    total + (scheduleCost.get(schedule.id) ?? 0),
                  0,
                ),
              ),
              completionRate: matching.length
                ? round((completed.length / matching.length) * 100)
                : 0,
              latestMaintenanceDate: dates.length
                ? new Date(Math.max(...dates.map((date) => date.getTime())))
                : null,
              nextDueDate: openDueDates[0] ?? null,
              riskLevel,
            };
          },
        );

        const alerts: MaintenanceAlertRow[] = schedules.flatMap(
          (schedule): MaintenanceAlertRow[] => {
            const status = scheduleStatusMap.get(schedule.id)!;
            const dueDate = schedule.targetDueDate;
            if (status === MaintenanceStatus.OVERDUE) {
              return [
                {
                  alertId: `OVERDUE:${schedule.id}`,
                  vehicleId: schedule.vehicleId,
                  scheduleId: schedule.id,
                  checklistItemId: null,
                  findingNote: null,
                  referralId: null,
                  referralStatus: null,
                  recurrenceCount: 0,
                  vehiclePlate:
                    vehicleById.get(schedule.vehicleId)?.plateNumber ??
                    schedule.vehicleId,
                  severity: 'HIGH' as const,
                  alertType: 'OVERDUE_MAINTENANCE' as const,
                  maintenanceTitle: schedule.title,
                  message: `${schedule.title} is overdue for vehicle ${vehicleById.get(schedule.vehicleId)?.plateNumber ?? schedule.vehicleId}.`,
                  recommendedAction:
                    'Prioritize and assign this maintenance work immediately.',
                  dueDate,
                  generatedAt,
                },
              ];
            }
            if (isDueWithin7Days(schedule) && dueDate) {
              return [
                {
                  alertId: `DUE_SOON:${schedule.id}`,
                  vehicleId: schedule.vehicleId,
                  scheduleId: schedule.id,
                  checklistItemId: null,
                  findingNote: null,
                  referralId: null,
                  referralStatus: null,
                  recurrenceCount: 0,
                  vehiclePlate:
                    vehicleById.get(schedule.vehicleId)?.plateNumber ??
                    schedule.vehicleId,
                  severity: 'MEDIUM' as const,
                  alertType: 'DUE_SOON' as const,
                  maintenanceTitle: schedule.title,
                  message: `${schedule.title} is due within seven days for vehicle ${vehicleById.get(schedule.vehicleId)?.plateNumber ?? schedule.vehicleId}.`,
                  recommendedAction:
                    'Confirm mechanic availability and maintenance resources.',
                  dueDate,
                  generatedAt,
                },
              ];
            }
            return [];
          },
        );

        for (const finding of activeFindings) {
          const evidence = evidenceByVehicle.get(finding.vehicleId)!;
          alerts.push({
            alertId: `FAILED_CHECKLIST:${finding.vehicleId}:${finding.itemId}`,
            vehicleId: finding.vehicleId,
            scheduleId: finding.scheduleId,
            checklistItemId: finding.itemId,
            findingNote: finding.note || null,
            referralId: null,
            referralStatus: null,
            recurrenceCount: evidence.referralEpisodes12m,
            vehiclePlate: vehicleById.get(finding.vehicleId)?.plateNumber ?? finding.vehicleId,
            severity: evidence.referralEpisodes12m >= 3 ? 'HIGH' : 'MEDIUM',
            alertType: 'FAILED_CHECKLIST',
            maintenanceTitle: finding.label,
            message: `${finding.label} has an unresolved failed inspection finding.`,
            recommendedAction: 'Review the inspection note and arrange repair follow-up, then verify the item on a later inspection.',
            dueDate: null,
            generatedAt,
          });
        }
        for (const evidence of maintenanceEvidence) {
          const referralSummaries = JSON.parse(evidence.referralsJson) as Array<Record<string, any>>;
          for (const referral of referralSummaries.filter((item) => item.open)) {
            alerts.push({
              alertId: `REPAIR_REFERRAL:${referral.id}`,
              vehicleId: evidence.vehicleId,
              scheduleId: String(referral.scheduleId ?? ''),
              checklistItemId: referral.items?.[0]?.itemId ?? null,
              findingNote: referral.items?.[0]?.note ?? null,
              referralId: String(referral.id),
              referralStatus: String(referral.repairStatus ?? referral.status),
              recurrenceCount: evidence.referralEpisodes12m,
              vehiclePlate: vehicleById.get(evidence.vehicleId)?.plateNumber ?? evidence.vehicleId,
              severity: evidence.referralEpisodes12m >= 3 ? 'HIGH' : 'MEDIUM',
              alertType: 'REPAIR_REFERRAL',
              maintenanceTitle: String(referral.ticket ?? 'Inspection repair referral'),
              message: `Repair referral ${referral.ticket ?? referral.id} is awaiting repair closure and passing reinspection.`,
              recommendedAction: 'Check the repair handoff status and schedule a verification inspection after repair.',
              dueDate: null,
              generatedAt,
            });
          }
          if (evidence.referralEpisodes12m >= 2 || evidence.recurringItemIds.length > 0) {
            alerts.push({
              alertId: `REPEAT_REPAIR:${evidence.vehicleId}:${generatedAt.toISOString().slice(0, 10)}`,
              vehicleId: evidence.vehicleId,
              scheduleId: '',
              checklistItemId: evidence.recurringItemIds[0] ?? null,
              findingNote: null,
              referralId: null,
              referralStatus: null,
              recurrenceCount: evidence.referralEpisodes12m,
              vehiclePlate: vehicleById.get(evidence.vehicleId)?.plateNumber ?? evidence.vehicleId,
              severity: evidence.referralEpisodes12m >= 3 ? 'HIGH' : 'MEDIUM',
              alertType: 'REPEAT_REPAIR',
              maintenanceTitle: 'Repeat repair referrals',
              message: `${evidence.referralEpisodes12m} resolved-then-referred repair episode(s) were recorded in the last 12 months.${evidence.recurringItemIds.length ? ` Repeated checklist item: ${evidence.recurringItemIds.join(', ')}.` : ''}`,
              recommendedAction: 'Review the repair history for recurring causes and confirm the repair and inspection process addressed them.',
              dueDate: null,
              generatedAt,
            });
          }
        }

        const activeVehicleCount = vehicleKpis.filter(
          (vehicle) => vehicle.activeSchedules > 0,
        ).length;
        const completedSchedulesCount =
          statusCounts.get(MaintenanceStatus.COMPLETED) ?? 0;
        const sourceUpdatedDates = [
          ...vehicles.map((vehicle) => vehicle.updatedAt),
          ...schedules.map((schedule) => schedule.updatedAt),
          ...referrals.map((referral) => referral.updatedAt),
        ];

        const totalCostSum = Array.from(scheduleCost.values()).reduce(
          (total, cost) => total + cost,
          0,
        );
        const sourceRevision = createAnalyticsSourceRevision(
          vehicles,
          schedules,
          referrals,
        );

        const preparedAnalytics: PreparedAnalyticsRows = {
          snapshot: {
            snapshotKey: 'current',
            sourceRevision,
            generatedAt,
            sourceMaxUpdatedAt: sourceUpdatedDates.length
              ? new Date(
                  Math.max(
                    ...sourceUpdatedDates.map((date) => date.getTime()),
                  ),
                )
              : null,
            totalVehicles: vehicles.length,
            availableVehicles: vehicles.filter(
              (vehicle) => vehicle.status === 'AVAILABLE',
            ).length,
            underMaintenanceVehicles: activeVehicleCount,
            underRepairVehicles: vehicles.filter(
              (vehicle) => vehicle.status === 'UNDER_REPAIR',
            ).length,
            totalSchedules: schedules.length,
            pendingSchedules: statusCounts.get(MaintenanceStatus.UPCOMING) ?? 0,
            dueSchedules: statusCounts.get(MaintenanceStatus.DUE) ?? 0,
            inProgressSchedules:
              statusCounts.get(MaintenanceStatus.IN_PROGRESS) ?? 0,
            completedSchedules: completedSchedulesCount,
            overdueSchedules: statusCounts.get(MaintenanceStatus.OVERDUE) ?? 0,
            cancelledSchedules:
              statusCounts.get(MaintenanceStatus.CANCELLED) ?? 0,
            dueWithin7Days: schedules.filter(isDueWithin7Days).length,
            activeMaintenanceVehicles: activeVehicleCount,
            averageOdometer: vehicles.length
              ? round(
                  vehicles.reduce(
                    (total, vehicle) => total + vehicle.odometer,
                    0,
                  ) / vehicles.length,
                )
              : 0,
            totalMaintenanceCost: round(totalCostSum),
            completionRate: schedules.length
              ? round((completedSchedulesCount / schedules.length) * 100)
              : 0,
            fleetPerformance: vehicles.length
              ? round(
                  ((vehicles.length - activeVehicleCount) / vehicles.length) *
                    100,
                )
              : 0,
          },
          statusSummary,
          monthlyTrends,
          vehicleKpis,
          maintenanceEvidence,
          alerts,
        };

        await duckdb.run('BEGIN TRANSACTION');
        let transactionStarted = true;
        try {
          await replaceVehicleSummary(duckdb, vehicleRows);
          await replaceMaintenanceScheduleSummary(duckdb, scheduleRows);
          await replacePreparedAnalytics(duckdb, preparedAnalytics);
          await duckdb.run('COMMIT');
          transactionStarted = false;
        } catch (error) {
          if (transactionStarted) {
            try {
              await duckdb.run('ROLLBACK');
            } catch (rollbackError) {
              this.logger.error(
                'DuckDB sync rollback failed.',
                rollbackError,
              );
            }
          }
          throw error;
        }

        // Reset cached DuckDB connection in AnalyticsService
        this.analyticsService.resetConnection();

        const durationMs = Date.now() - startTime;
        const msg = `Synced ${vehicles.length} vehicles and ${schedules.length} schedules to DuckDB in ${durationMs}ms.`;
        this.logger.log(msg);
        try {
          const health = await this.getDataHealth();
          if (health.state === 'current') {
            await this.analyticsService.enqueueAiInsight(
              preparedAnalytics.snapshot.sourceRevision,
            );
          } else {
            this.logger.warn(
              'AI insight generation is waiting for current analytics data.',
            );
          }
          void this.analyticsService
            .processAiInsightQueue(health.state === 'current')
            .catch((error: unknown) => {
              const message =
                error instanceof Error ? error.message : String(error);
              this.logger.error(
                `AI insight queue processing failed without affecting analytics sync: ${message}`,
                error,
              );
            });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          this.logger.error(
            `AI insight queue scheduling failed without affecting analytics sync: ${message}`,
            error,
          );
        }
        return { success: true, message: msg };
    } catch (error) {
      const errMessage = error instanceof Error ? error.message : String(error);
      this.logger.error(`PostgreSQL -> DuckDB sync failed: ${errMessage}`, error);
      throw error;
    } finally {
      this.isSyncing = false;
    }
  }

  private async runSemanticIndexCatchup(): Promise<void> {
    if (!this.semanticIndexService.configured) return;
    try {
      let total = 0;
      for (let batch = 0; batch < SEMANTIC_CATCHUP_BATCHES_PER_RUN; batch += 1) {
        const count = await this.semanticIndexService.catchUp();
        total += count;
        if (count < SEMANTIC_CATCHUP_BATCH_SIZE) break;
      }
      if (total > 0) this.logger.log(`Semantic index catch-up embedded ${total} source(s).`);
    } catch (error) {
      this.logger.warn(`Semantic index catch-up will retry later: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async searchMaintenanceSchedules(query: string | undefined, limit = '6') {
    const requested = Math.min(Math.max(Number(limit) || 6, 1), 50);
    const normalized = String(query ?? '').trim();
    if (!normalized) return this.analyticsService.searchMaintenanceSchedules(query, String(requested));
    try {
      const scheduleIds = await this.semanticIndexService.findSimilarScheduleIds(normalized, requested);
      if (scheduleIds.length) {
        const semanticResult = await this.analyticsService.searchMaintenanceSchedules(
          normalized,
          String(requested),
          scheduleIds,
          'semantic',
        );
        if (semanticResult.schedules.length) return semanticResult;
      }
    } catch (error) {
      this.logger.warn(`Semantic schedule search fell back to keyword search: ${error instanceof Error ? error.message : String(error)}`);
    }
    return this.analyticsService.searchMaintenanceSchedules(
      normalized,
      String(requested),
      undefined,
      this.semanticIndexService.configured ? 'keyword_fallback' : 'keyword_unconfigured',
    );
  }
}
