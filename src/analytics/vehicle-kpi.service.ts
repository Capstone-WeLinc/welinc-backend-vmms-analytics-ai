import { Injectable } from '@nestjs/common';
import { DuckDBConnection } from '@duckdb/node-api';
import { DuckDbDataMartService } from './duckdb-datamart.service';

type DataMartRow = Record<string, unknown>;

type VehicleRiskFactors = {
  scheduleHealth: { value: string; points: number; maximumPoints: 50 };
  unresolvedChecklistFindings: { value: number; points: number; maximumPoints: 25 };
  openRepairFollowUp: { value: number; points: number; maximumPoints: 10 };
  referralRecurrence: { value: number; recurringItemIds: string[]; points: number; maximumPoints: 15 };
};

type RoadworthinessOutlook = 'LOW_RISK' | 'REVIEW' | 'HOLD' | 'NOT_ASSESSED';

@Injectable()
export class VehicleKpiService {
  constructor(private readonly dataMartService: DuckDbDataMartService) {}

  calculateRiskFactors(vehicle: any): VehicleRiskFactors {
    const overdue = Math.max(0, this.toNumber(vehicle.overdueSchedules));
    const active = Math.max(0, this.toNumber(vehicle.activeSchedules));
    const otherActive = Math.max(0, active - overdue);
    const totalSchedules = Math.max(0, this.toNumber(vehicle.totalSchedules));
    const completion = Math.min(100, Math.max(0, this.toNumber(vehicle.completionRate)));
    const completionGap = totalSchedules > 0 ? 100 - completion : 0;

    const unresolved = Math.max(0, this.toNumber(vehicle.unresolvedFindings));
    const openRepair = Math.max(0, this.toNumber(vehicle.openRepairFollowUps));
    const episodes = Math.max(0, this.toNumber(vehicle.referralEpisodes12m));
    const recurringItemIds = this.parseStringArray(vehicle.recurringItemIds);
    const recurrencePoints = episodes <= 1 ? 0 : episodes === 2 ? 5 : episodes === 3 ? 10 : 15;
    return {
      scheduleHealth: {
        value: `${overdue} overdue, ${otherActive} other active, ${round(completionGap, 1)}% completion gap`,
        points: Math.min(overdue * 15, 30) + Math.min(otherActive * 5, 10) + Math.min(Math.round(completionGap * 0.1), 10),
        maximumPoints: 50,
      },
      unresolvedChecklistFindings: { value: unresolved, points: Math.min(unresolved * 5, 25), maximumPoints: 25 },
      openRepairFollowUp: { value: openRepair > 0 ? 1 : 0, points: openRepair > 0 ? 10 : 0, maximumPoints: 10 },
      referralRecurrence: {
        value: episodes,
        recurringItemIds,
        points: Math.min(15, recurrencePoints + (recurringItemIds.length > 0 ? 5 : 0)),
        maximumPoints: 15,
      },
    };
  }

  calculateRiskScore(vehicle: any): number | null {
    if (this.toNumber(vehicle.totalSchedules) <= 0) return null;
    const factors = this.calculateRiskFactors(vehicle);
    return Math.min(
      100,
      factors.scheduleHealth.points +
        factors.unresolvedChecklistFindings.points +
        factors.openRepairFollowUp.points +
        factors.referralRecurrence.points,
    );
  }

  getRiskLevel(score: number | null): string {
    if (score === null) return 'NOT_ASSESSED';
    if (score > 70) return 'HIGH';
    if (score >= 40) return 'MEDIUM';
    return 'LOW';
  }

  getRoadworthinessOutlook(totalSchedules: number, score: number | null, vehicle: any = {}): RoadworthinessOutlook {
    if (totalSchedules <= 0 || score === null) return 'NOT_ASSESSED';
    if (score > 70) return 'HOLD';
    if (this.toNumber(vehicle.unresolvedFindings) > 0 || this.toNumber(vehicle.openRepairFollowUps) > 0) return 'REVIEW';
    if (score >= 40) return 'REVIEW';
    return 'LOW_RISK';
  }

  buildVehicleRiskReason(vehicle: any): string {
    const overdueSchedules = this.toNumber(vehicle.overdueSchedules);
    const activeSchedules = this.toNumber(vehicle.activeSchedules);
    const dueWithin7Days = this.toNumber(vehicle.dueWithin7Days);
    const completionRate = this.toNumber(vehicle.completionRate);
    const totalSchedules = this.toNumber(vehicle.totalSchedules);
    let nextDueDate = String(vehicle.nextDueDate ?? '').trim();
    if (nextDueDate.toLowerCase() === 'null' || nextDueDate.toLowerCase() === 'undefined' || nextDueDate === 'Invalid Date') {
      nextDueDate = '';
    }
    const status = String(vehicle.vehicleStatus ?? '').trim();
    const riskLevel = String(vehicle.riskLevel ?? '').toUpperCase();

    const parts: string[] = [];
    if (overdueSchedules > 0) {
      parts.push(`${overdueSchedules} overdue schedule${overdueSchedules === 1 ? '' : 's'}`);
    }
    if (activeSchedules > 0) {
      parts.push(`${activeSchedules} active schedule${activeSchedules === 1 ? '' : 's'}`);
    }
    if (dueWithin7Days > 0) {
      parts.push(`${dueWithin7Days} due within 7 days`);
    }
    if (status && status !== 'AVAILABLE' && parts.length === 0) {
      parts.push(`status is ${status.toLowerCase()}`);
    }

    let reason = totalSchedules <= 0
      ? 'No maintenance history is available; risk is not assessed.'
      : parts.length > 0
        ? `${parts.join(', ')}.`
        : 'No active or upcoming maintenance requirements.';

    if (nextDueDate) {
      reason += ` Next due ${nextDueDate}.`;
    }
    if (totalSchedules > 0 && !Number.isNaN(completionRate)) {
      reason += ` Completion ${completionRate}%.`;
    }

    if (totalSchedules > 0 && reason === 'No active or upcoming maintenance requirements.' && riskLevel === 'MEDIUM') {
      reason = `Medium risk; review upcoming work and validate schedule completion. Completion ${completionRate}%${nextDueDate ? `, next due ${nextDueDate}` : ''}.`;
    }
    if (totalSchedules > 0 && reason === 'No active or upcoming maintenance requirements.' && riskLevel === 'HIGH') {
      reason = `High risk; overdue or urgent maintenance is expected. Completion ${completionRate}%${nextDueDate ? `, next due ${nextDueDate}` : ''}.`;
    }

    return reason;
  }

  async getVehicleKpis(snapshotMetadata: any) {
    const conn = await this.dataMartService.getConnection();
    const vehicles = await this.dataMartService.query(
      `SELECT k.vehicleId, k.plateNumber, k.vehicleModel, k.vehicleStatus,
              k.currentOdometer, k.totalSchedules, k.activeSchedules,
              k.completedSchedules, k.overdueSchedules, k.dueWithin7Days,
              k.maintenanceCost, k.completionRate,
              CAST(k.latestMaintenanceDate AS VARCHAR) AS latestMaintenanceDate,
              CAST(k.nextDueDate AS VARCHAR) AS nextDueDate, k.riskLevel,
              COALESCE(e.unresolvedFindings, 0) AS unresolvedFindings,
              COALESCE(e.openRepairFollowUps, 0) AS openRepairFollowUps,
              COALESCE(e.referralEpisodes12m, 0) AS referralEpisodes12m,
              COALESCE(e.recurringItemIds, '[]') AS recurringItemIds,
              COALESCE(e.findingsJson, '[]') AS findingsJson,
              COALESCE(e.referralsJson, '[]') AS referralsJson
       FROM vehicle_maintenance_kpi k
       LEFT JOIN vehicle_maintenance_evidence e ON e.vehicleId = k.vehicleId
       ORDER BY CASE k.riskLevel WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END,
                k.plateNumber`,
    );

    const vehiclesWithRiskReason = (vehicles || []).map((vehicle: any) => {
      const riskFactors = this.calculateRiskFactors(vehicle);
      const riskScore = this.calculateRiskScore(vehicle);
      const computedRiskLevel = this.getRiskLevel(riskScore);
      const updatedVehicle = {
        ...vehicle,
        riskScore,
        riskLevel: computedRiskLevel,
        riskFactors,
        roadworthinessOutlook: this.getRoadworthinessOutlook(
          this.toNumber(vehicle.totalSchedules),
          riskScore,
          vehicle,
        ),
      };
      return {
        ...updatedVehicle,
        riskReason: this.buildVehicleRiskReason(updatedVehicle),
      };
    });
    
    vehiclesWithRiskReason.sort((a, b) => {
      const levelWeight = (lvl: string) =>
        lvl === 'HIGH' ? 1 : lvl === 'MEDIUM' ? 2 : lvl === 'LOW' ? 3 : 4;
      const diff = levelWeight(a.riskLevel) - levelWeight(b.riskLevel);
      if (diff !== 0) return diff;
      return a.plateNumber.localeCompare(b.plateNumber);
    });

    return { dataSource: snapshotMetadata, vehicles: vehiclesWithRiskReason };
  }

  async getAlerts(snapshotMetadata: any) {
    const alerts = await this.dataMartService.query(
      `SELECT a.alertId, a.vehicleId, a.scheduleId, a.checklistItemId, a.findingNote,
              a.referralId, a.referralStatus, a.recurrenceCount,
              a.vehiclePlate, a.severity, a.alertType,
              a.maintenanceTitle, a.message, a.recommendedAction,
              CAST(a.dueDate AS VARCHAR) AS dueDate,
              CAST(a.generatedAt AS VARCHAR) AS generatedAt,
              k.totalSchedules, k.activeSchedules, k.completedSchedules, k.overdueSchedules,
              k.dueWithin7Days, k.completionRate, CAST(k.nextDueDate AS VARCHAR) AS nextDueDate,
              k.vehicleStatus, k.riskLevel as rawRiskLevel,
              COALESCE(e.unresolvedFindings, 0) AS unresolvedFindings,
              COALESCE(e.openRepairFollowUps, 0) AS openRepairFollowUps,
              COALESCE(e.referralEpisodes12m, 0) AS referralEpisodes12m,
              COALESCE(e.recurringItemIds, '[]') AS recurringItemIds
       FROM maintenance_alerts a
       LEFT JOIN vehicle_maintenance_kpi k ON a.vehicleId = k.vehicleId
       LEFT JOIN vehicle_maintenance_evidence e ON e.vehicleId = k.vehicleId
       ORDER BY a.dueDate NULLS LAST, a.vehiclePlate`,
    );
    
    const normalizedAlerts = alerts.map((alert: any) => {
      const vehicleForRisk = {
        totalSchedules: alert.totalSchedules ?? 0,
        overdueSchedules: alert.overdueSchedules ?? 0,
        activeSchedules: alert.activeSchedules ?? 0,
        completionRate: alert.completionRate ?? 100,
        unresolvedFindings: alert.unresolvedFindings ?? 0,
        openRepairFollowUps: alert.openRepairFollowUps ?? 0,
        referralEpisodes12m: alert.referralEpisodes12m ?? 0,
        recurringItemIds: alert.recurringItemIds ?? '[]',
        nextDueDate: alert.nextDueDate,
        vehicleStatus: alert.vehicleStatus
      };
      const riskScore = this.calculateRiskScore(vehicleForRisk);
      const computedSeverity = this.getRiskLevel(riskScore);
      
      let severityToUse = computedSeverity;
      if (computedSeverity === 'NOT_ASSESSED') {
        severityToUse = alert.severity ?? 'LOW';
      }
      if (computedSeverity === 'LOW' && (alert.severity === 'HIGH' || alert.severity === 'MEDIUM')) {
        severityToUse = alert.severity;
      }

      return {
        ...alert,
        severity: severityToUse,
      };
    }).sort((a, b) => {
      const s = (sev: string) => sev === 'HIGH' ? 1 : sev === 'MEDIUM' ? 2 : sev === 'LOW' ? 3 : 4;
      return s(a.severity) - s(b.severity);
    });

    return { dataSource: snapshotMetadata, alerts: normalizedAlerts };
  }

  private toNumber(value: unknown): number {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string') {
      const parsed = Number(value.replace(/[^0-9.-]/g, ''));
      return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
  }

  private parseStringArray(value: unknown): string[] {
    try {
      const parsed = typeof value === 'string' ? JSON.parse(value) : value;
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
    } catch {
      return [];
    }
  }
}

function round(value: number, decimals = 1): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}
