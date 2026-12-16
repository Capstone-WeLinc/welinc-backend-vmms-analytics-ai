import { Injectable } from '@nestjs/common';
import { DuckDBConnection } from '@duckdb/node-api';
import { DuckDbDataMartService } from './duckdb-datamart.service';

type DataMartRow = Record<string, unknown>;

type VehicleRiskFactors = {
  overdueSchedules: { value: number; points: number; maximumPoints: 70 };
  otherActiveSchedules: { value: number; points: number; maximumPoints: 15 };
  completionGap: { value: number; points: number; maximumPoints: 15 };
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

    return {
      overdueSchedules: {
        value: overdue,
        points: Math.min(overdue * 35, 70),
        maximumPoints: 70,
      },
      otherActiveSchedules: {
        value: otherActive,
        points: Math.min(otherActive * 5, 15),
        maximumPoints: 15,
      },
      completionGap: {
        value: completionGap,
        points: Math.min(Math.round(completionGap * 0.15), 15),
        maximumPoints: 15,
      },
    };
  }

  calculateRiskScore(vehicle: any): number | null {
    if (this.toNumber(vehicle.totalSchedules) <= 0) return null;
    const factors = this.calculateRiskFactors(vehicle);
    return Math.min(
      100,
      factors.overdueSchedules.points +
        factors.otherActiveSchedules.points +
        factors.completionGap.points,
    );
  }

  getRiskLevel(score: number | null): string {
    if (score === null) return 'NOT_ASSESSED';
    if (score > 70) return 'HIGH';
    if (score >= 40) return 'MEDIUM';
    return 'LOW';
  }

  getRoadworthinessOutlook(totalSchedules: number, score: number | null): RoadworthinessOutlook {
    if (totalSchedules <= 0 || score === null) return 'NOT_ASSESSED';
    if (score > 70) return 'HOLD';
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
      `SELECT vehicleId, plateNumber, vehicleModel, vehicleStatus,
              currentOdometer, totalSchedules, activeSchedules,
              completedSchedules, overdueSchedules, dueWithin7Days,
              maintenanceCost, completionRate,
              CAST(latestMaintenanceDate AS VARCHAR) AS latestMaintenanceDate,
              CAST(nextDueDate AS VARCHAR) AS nextDueDate, riskLevel
       FROM vehicle_maintenance_kpi
       ORDER BY CASE riskLevel WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END,
                plateNumber`,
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
      `SELECT a.alertId, a.scheduleId, a.vehiclePlate, a.severity, a.alertType,
              a.maintenanceTitle, a.message, a.recommendedAction,
              CAST(a.dueDate AS VARCHAR) AS dueDate,
              CAST(a.generatedAt AS VARCHAR) AS generatedAt,
              k.totalSchedules, k.activeSchedules, k.completedSchedules, k.overdueSchedules,
              k.dueWithin7Days, k.completionRate, CAST(k.nextDueDate AS VARCHAR) AS nextDueDate,
              k.vehicleStatus, k.riskLevel as rawRiskLevel
       FROM maintenance_alerts a
       LEFT JOIN vehicle_maintenance_kpi k ON a.vehiclePlate = k.plateNumber
       ORDER BY a.dueDate NULLS LAST, a.vehiclePlate`,
    );
    
    const normalizedAlerts = alerts.map((alert: any) => {
      const vehicleForRisk = {
        totalSchedules: alert.totalSchedules ?? 0,
        overdueSchedules: alert.overdueSchedules ?? 0,
        activeSchedules: alert.activeSchedules ?? 0,
        completionRate: alert.completionRate ?? 100,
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
}
