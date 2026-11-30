import { demoFleet } from "./demo-analytics-fleet";
import {
  reportingMonths,
  manilaMonthKey,
} from "../src/analytics/reporting-months";
import {
  openDataMart,
  initializeDataMart,
  replaceVehicleSummary,
  replaceMaintenanceScheduleSummary,
  replacePreparedAnalytics,
  type MaintenanceScheduleSummaryRow,
  type VehicleMaintenanceKpiRow,
} from "../src/analytics/duckdb";

async function main() {
  const db = await openDataMart();
  try {
    await db.run("BEGIN");
    await initializeDataMart(db);
    const snapshots = (
      await db.runAndReadAll(
        "SELECT sourceRevision, CAST(generatedAt AS VARCHAR) AS generatedAt, totalVehicles FROM analytics_snapshot",
      )
    ).getRowObjectsJS();
    // Refresh our own offline data or its original July 2026 placeholder.
    if (
      snapshots.some(
        (row) =>
          !String(row.sourceRevision).startsWith("offline-demo:") &&
          !(
            row.sourceRevision == null &&
            Number(row.totalVehicles) === 12 &&
            String(row.generatedAt).startsWith("2026-07-29")
          ),
      )
    ) {
      await db.run("ROLLBACK");
      console.log("Existing synchronized analytics retained.");
      return;
    }
    const now = new Date();
    const months = reportingMonths(now);
    const schedules: MaintenanceScheduleSummaryRow[] = [];
    const kpis: VehicleMaintenanceKpiRow[] = [];
    const titles = [
      "Oil Change",
      "Brake Inspection",
      "Tire Rotation",
      "General Inspection",
    ];
    for (const [
      index,
      [
        vehicleId,
        plateNumber,
        vehicleModel,
        vehicleStatus,
        start,
        currentOdometer,
      ],
    ] of demoFleet.entries()) {
      const active = Number(vehicleStatus === "UNDER_MAINTENANCE");
      let latest = now;
      for (let quarter = 0; quarter < 4 + active; quarter++) {
        const completed = quarter < 4;
        const month =
          months[completed ? quarter * 3 + (index % 3) : months.length - 1];
        latest = completed ? new Date(month + "-01T00:00:00+08:00") : now;
        schedules.push({
          scheduleId: vehicleId + ":" + quarter,
          vehiclePlate: plateNumber,
          maintenanceTitle: titles[quarter % 4],
          triggerType: "MANUAL",
          intervalType: null,
          assignedMechanic: ["Pedro Santos", "Isabel Reyes", "Carl Santos"][
            index % 3
          ],
          scheduleStatus: completed ? "COMPLETED" : "IN_PROGRESS",
          odometerReading: completed
            ? Math.round(
                start +
                  ((currentOdometer - start) * (quarter * 3 + (index % 3))) /
                    12,
              )
            : currentOdometer,
          nextDueDate: null,
          createdAt: latest,
          partsCost: 0,
          laborCost: completed ? 500 : 0,
          totalCost: completed ? 500 : 0,
        });
      }
      kpis.push({
        vehicleId,
        plateNumber,
        vehicleModel,
        vehicleStatus,
        currentOdometer,
        totalSchedules: 4 + active,
        activeSchedules: active,
        completedSchedules: 4,
        overdueSchedules: 0,
        dueWithin7Days: 0,
        maintenanceCost: 2000,
        completionRate: 400 / (4 + active),
        latestMaintenanceDate: latest,
        nextDueDate: null,
        riskLevel: active ? "MEDIUM" : "LOW",
      });
    }
    const active = kpis.filter((k) => k.activeSchedules).length;
    const completed = schedules.length - active;
    await replaceVehicleSummary(
      db,
      kpis.map((k) => ({ ...k, totalMaintenanceSchedules: k.totalSchedules })),
    );
    await replaceMaintenanceScheduleSummary(db, schedules);
    await replacePreparedAnalytics(db, {
      vehicleKpis: kpis,
      alerts: [],
      monthlyTrends: months.map((monthKey) => {
        const rows = schedules.filter(
          (s) => manilaMonthKey(s.createdAt) === monthKey,
        );
        const completedCount = rows.filter(
          (s) => s.scheduleStatus === "COMPLETED",
        ).length;
        return {
          monthKey,
          scheduledCount: rows.length,
          completedCount,
          activeCount: rows.length - completedCount,
          overdueCount: 0,
          maintenanceCost: completedCount * 500,
        };
      }),
      statusSummary: ["COMPLETED", "IN_PROGRESS"].map((status) => {
        const scheduleCount = status === "COMPLETED" ? completed : active;
        return {
          status,
          scheduleCount,
          percentage: (100 * scheduleCount) / schedules.length,
        };
      }),
      snapshot: {
        snapshotKey: "current",
        sourceRevision: "offline-demo:" + months[11],
        generatedAt: now,
        sourceMaxUpdatedAt: now,
        totalVehicles: kpis.length,
        availableVehicles: kpis.length - active,
        underMaintenanceVehicles: active,
        underRepairVehicles: 0,
        totalSchedules: schedules.length,
        pendingSchedules: 0,
        dueSchedules: 0,
        inProgressSchedules: active,
        completedSchedules: completed,
        overdueSchedules: 0,
        cancelledSchedules: 0,
        dueWithin7Days: 0,
        activeMaintenanceVehicles: active,
        averageOdometer:
          kpis.reduce((sum, k) => sum + k.currentOdometer, 0) / kpis.length,
        totalMaintenanceCost: completed * 500,
        completionRate: (100 * completed) / schedules.length,
        fleetPerformance: (100 * (kpis.length - active)) / kpis.length,
      },
    });
    await db.run("COMMIT");
    console.log(
      "Offline demo refreshed:",
      kpis.length,
      "trucks and",
      months.length,
      "monthly trends.",
    );
  } finally {
    db.closeSync();
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
