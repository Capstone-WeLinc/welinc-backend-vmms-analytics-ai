import assert from 'node:assert/strict';
import test from 'node:test';
import { VehicleKpiService } from '../src/analytics/vehicle-kpi.service';

const service = new VehicleKpiService({} as never);

test('risk score combines capped schedule, finding, open repair, and recurrence factors', () => {
  const vehicle = {
    totalSchedules: 10,
    activeSchedules: 7,
    overdueSchedules: 2,
    completionRate: 80,
    unresolvedFindings: 3,
    openRepairFollowUps: 1,
    referralEpisodes12m: 2,
    recurringItemIds: '["brakes"]',
  };

  const factors = service.calculateRiskFactors(vehicle);
  assert.equal(factors.scheduleHealth.points, 42);
  assert.equal(factors.unresolvedChecklistFindings.points, 15);
  assert.equal(factors.openRepairFollowUp.points, 10);
  assert.equal(factors.referralRecurrence.points, 10);
  assert.equal(service.calculateRiskScore(vehicle), 77);
});

test('factor and total score caps are respected', () => {
  const vehicle = {
    totalSchedules: 100,
    activeSchedules: 100,
    overdueSchedules: 90,
    completionRate: 0,
    unresolvedFindings: 100,
    openRepairFollowUps: 1,
    referralEpisodes12m: 20,
    recurringItemIds: ['brakes'],
  };
  const factors = service.calculateRiskFactors(vehicle);

  assert.equal(factors.scheduleHealth.points, 50);
  assert.equal(factors.unresolvedChecklistFindings.points, 25);
  assert.equal(factors.openRepairFollowUp.points, 10);
  assert.equal(factors.referralRecurrence.points, 15);
  assert.equal(service.calculateRiskScore(vehicle), 100);
});

test('open failures and repair referrals force review even with a low score', () => {
  assert.equal(
    service.getRoadworthinessOutlook(1, 10, { unresolvedFindings: 1 }),
    'REVIEW',
  );
  assert.equal(
    service.getRoadworthinessOutlook(1, 10, { openRepairFollowUps: 1 }),
    'REVIEW',
  );
  assert.equal(service.getRoadworthinessOutlook(0, null), 'NOT_ASSESSED');
});
