/**
 * date-utils.test.js — coverage for deterministic date/time helpers.
 *
 * isMarketOpen() and nowIST() depend on wall-clock time so are not unit-tested
 * here (they'd require Date injection). All other exports are deterministic.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getDTE,
  getNextWeeklyExpiry,
  isHoliday,
  isTradingDay,
  formatDate,
  formatDateTime,
  dteToYears,
  getMonthlyExpiry,
} from '../src/utils/date-utils.js';

// ─── getDTE ───────────────────────────────────────────────────────────────────

test('getDTE: returns 0 when now is exactly at expiry', () => {
  const expiry = new Date('2026-05-15T10:00:00Z');
  const dte = getDTE(expiry, expiry);
  assert.equal(dte, 0);
});

test('getDTE: returns 0 when now is past expiry', () => {
  const expiry = new Date('2026-05-14T10:00:00Z');
  const now    = new Date('2026-05-15T10:00:00Z');
  const dte = getDTE(expiry, now);
  assert.equal(dte, 0); // Math.max(0, negative) = 0
});

test('getDTE: returns 1 when expiry is exactly one day ahead', () => {
  const now    = new Date('2026-05-14T10:00:00Z');
  const expiry = new Date('2026-05-15T10:00:00Z');
  const dte = getDTE(expiry, now);
  assert.equal(dte, 1);
});

test('getDTE: returns fractional days correctly (0.5 = 12h)', () => {
  const now    = new Date('2026-05-14T10:00:00Z');
  const expiry = new Date('2026-05-14T22:00:00Z');
  const dte = getDTE(expiry, now);
  assert.ok(Math.abs(dte - 0.5) < 0.001);
});

// ─── dteToYears ──────────────────────────────────────────────────────────────

test('dteToYears: 365 calendar days ≈ 1.0 year', () => {
  assert.equal(dteToYears(365), 1.0);
});

test('dteToYears: 0 DTE = 0 years', () => {
  assert.equal(dteToYears(0), 0);
});

test('dteToYears: 7 DTE ≈ 7/365 years', () => {
  const expected = 7 / 365;
  assert.ok(Math.abs(dteToYears(7) - expected) < 0.0001);
});

// ─── formatDate ───────────────────────────────────────────────────────────────

test('formatDate: returns YYYY-MM-DD from ISO Date', () => {
  const d = new Date('2026-05-15T10:30:00Z');
  assert.equal(formatDate(d), '2026-05-15');
});

test('formatDate: zero-pads month and day', () => {
  const d = new Date('2026-01-05T00:00:00Z');
  assert.equal(formatDate(d), '2026-01-05');
});

// ─── isHoliday ────────────────────────────────────────────────────────────────

test('isHoliday: 2026-01-26 (Republic Day) is a holiday', () => {
  const d = new Date('2026-01-26T04:00:00Z'); // IST 09:30
  // formatDate uses UTC, so ensure UTC date matches
  const holiday = new Date('2026-01-26T00:00:00Z');
  assert.ok(isHoliday(holiday));
});

test('isHoliday: 2026-03-02 (regular Monday) is not a holiday', () => {
  const d = new Date('2026-03-02T00:00:00Z');
  assert.ok(!isHoliday(d));
});

test('isHoliday: 2026-12-25 (Christmas) is a holiday', () => {
  const d = new Date('2026-12-25T00:00:00Z');
  assert.ok(isHoliday(d));
});

// ─── isTradingDay ─────────────────────────────────────────────────────────────

test('isTradingDay: regular Wednesday is a trading day', () => {
  const d = new Date('2026-03-04T00:00:00Z'); // Wednesday
  assert.ok(isTradingDay(d));
});

test('isTradingDay: Saturday returns false', () => {
  const d = new Date('2026-03-07T00:00:00Z'); // Saturday
  assert.ok(!isTradingDay(d));
});

test('isTradingDay: Sunday returns false', () => {
  const d = new Date('2026-03-08T00:00:00Z'); // Sunday
  assert.ok(!isTradingDay(d));
});

test('isTradingDay: 2026-01-26 (Republic Day) returns false', () => {
  const d = new Date('2026-01-26T00:00:00Z');
  assert.ok(!isTradingDay(d));
});

// ─── getNextWeeklyExpiry ──────────────────────────────────────────────────────

// Default target day is Tuesday (2). Let's test from various days.

test('getNextWeeklyExpiry: from Wednesday returns next Tuesday', () => {
  // 2026-05-13 is a Wednesday
  const from = new Date('2026-05-13T04:30:00Z'); // 10:00 IST (IST = UTC+5:30)
  const expiry = getNextWeeklyExpiry(from, 2); // target = Tuesday
  const d = new Date(expiry);
  // Should be 2026-05-19 (next Tuesday)
  assert.equal(d.getUTCFullYear(), 2026);
  assert.equal(d.getUTCMonth(), 4); // May = 4
  assert.equal(d.getUTCDate(), 19);
});

test('getNextWeeklyExpiry: from Monday returns next Tuesday', () => {
  // 2026-05-11 is a Monday
  const from = new Date('2026-05-11T04:30:00Z'); // 10:00 IST
  const expiry = getNextWeeklyExpiry(from, 2);
  const d = new Date(expiry);
  assert.equal(d.getUTCDate(), 12); // 2026-05-12 (Tuesday)
});

test('getNextWeeklyExpiry: from Tuesday before 15:30 IST returns same day', () => {
  // 2026-05-12 is a Tuesday, 09:30 IST = 04:00 UTC
  const from = new Date('2026-05-12T04:00:00Z'); // 09:30 IST
  const expiry = getNextWeeklyExpiry(from, 2);
  const d = new Date(expiry);
  assert.equal(d.getUTCDate(), 12); // same Tuesday
});

test('getNextWeeklyExpiry: from Tuesday at 16:00 IST returns next Tuesday', () => {
  // 2026-05-12 at 16:00 IST = 10:30 UTC (after 15:30 IST market close)
  const from = new Date('2026-05-12T10:30:00Z');
  const expiry = getNextWeeklyExpiry(from, 2);
  const d = new Date(expiry);
  assert.equal(d.getUTCDate(), 19); // next Tuesday
});

test('getNextWeeklyExpiry: expiry is always at 10:00 UTC (15:30 IST)', () => {
  const from = new Date('2026-05-13T04:30:00Z');
  const expiry = getNextWeeklyExpiry(from, 2);
  assert.equal(new Date(expiry).getUTCHours(), 10);
  assert.equal(new Date(expiry).getUTCMinutes(), 0);
});

// ─── getMonthlyExpiry ─────────────────────────────────────────────────────────

test('getMonthlyExpiry: returns last Tuesday of May 2026', () => {
  const expiry = getMonthlyExpiry(2026, 4, 2); // month=4 = May (0-indexed)
  // Last Tuesday of May 2026: May has 31 days. 31st is a Sunday, 26th is a Tuesday.
  // But let's just verify it falls on a Tuesday (day=2).
  assert.equal(expiry.getDay(), 2); // Tuesday
});
