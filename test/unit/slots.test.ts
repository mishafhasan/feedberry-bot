import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digestSlot, slotAfter } from '../../src/scheduler/slots.ts';

const utc = (year: number, month: number, day: number, hour: number): number => Date.UTC(year, month - 1, day, hour);

test('M4 slots: an interval override replaces the two daily slots', () => {
  assert.equal(slotAfter(1_000_000, 'UTC', 5), 1_000_000 + 5 * 60_000);
  assert.equal(slotAfter(1_000_000, 'UTC', 1440), 1_000_000 + 24 * 60 * 60_000);
});

test('M4 slots: 08:00 and 20:00 in UTC', () => {
  assert.equal(slotAfter(utc(2025, 10, 24, 7), 'UTC', null), utc(2025, 10, 24, 8));
  assert.equal(slotAfter(utc(2025, 10, 24, 9), 'UTC', null), utc(2025, 10, 24, 20));
  assert.equal(slotAfter(utc(2025, 10, 24, 21), 'UTC', null), utc(2025, 10, 25, 8));
});

test('M4 slots: DST is a wall-clock recomputation, not a fixed offset', () => {
  // Berlin switches to CEST on 2025-03-30 at 02:00 local, so 08:00 local is 06:00 UTC that day.
  assert.equal(slotAfter(utc(2025, 3, 30, 5), 'Europe/Berlin', null), utc(2025, 3, 30, 6));
  // The day before, 20:00 local is still 19:00 UTC (CET).
  assert.equal(slotAfter(utc(2025, 3, 29, 12), 'Europe/Berlin', null), utc(2025, 3, 29, 19));
  // After the switch back on 2025-10-26, 08:00 local is 07:00 UTC (CET).
  assert.equal(slotAfter(utc(2025, 10, 26, 5), 'Europe/Berlin', null), utc(2025, 10, 26, 7));
});

test('M4 slots: a nonexistent spring-forward hour resolves to the first valid local time', () => {
  assert.equal(digestSlot(utc(2026, 3, 7, 12), 'America/New_York', 2), utc(2026, 3, 8, 7), '02:00 EST never occurs, so the slot moves to 03:00 EDT');
  assert.equal(digestSlot(utc(2026, 3, 28, 12), 'Europe/Berlin', 2), utc(2026, 3, 29, 1), '02:00 CET never occurs, so the slot moves to 03:00 CEST');
});

test('M4 slots: a repeated fall-back hour uses the later instant', () => {
  assert.equal(digestSlot(utc(2026, 10, 31, 12), 'America/New_York', 1), utc(2026, 11, 1, 6), 'the second 01:00 is 06:00 UTC');
  assert.equal(digestSlot(utc(2026, 10, 24, 12), 'Europe/Berlin', 2), utc(2026, 10, 25, 1), 'the second 02:00 is 01:00 UTC');
});

test('M4 slots: the next slot is always in the future', () => {
  const now = utc(2025, 10, 24, 12);
  for (const tz of ['UTC', 'Europe/Berlin', 'America/New_York', 'Asia/Tokyo', 'Australia/Sydney']) {
    for (let hour = 0; hour < 24; hour++) {
      const at = now + hour * 3_600_000;
      assert.ok(slotAfter(at, tz, null) > at, `${tz} at ${new Date(at).toISOString()}`);
    }
  }
});

test('M4 slots: a half-hour zone lands on its own wall clock', () => {
  // Colombo is UTC+5:30, so 08:00 local is 02:30 UTC - the case a fixed-offset shortcut would miss.
  assert.equal(slotAfter(utc(2026, 1, 15, 1), 'Asia/Colombo', null), utc(2026, 1, 15, 2) + 30 * 60_000);
  assert.equal(digestSlot(utc(2026, 1, 15, 1), 'Asia/Colombo', 8), utc(2026, 1, 15, 2) + 30 * 60_000);
});

test('M4 slots: an unknown zone degrades to UTC instead of throwing inside the tick', () => {
  // The tick swallows its own errors into a log line, so one bad users.tz would stop every schedule.
  assert.equal(slotAfter(utc(2025, 10, 24, 7), 'Mars/Base', null), utc(2025, 10, 24, 8));
  assert.equal(digestSlot(utc(2025, 10, 24, 7), 'Mars/Base', 9), utc(2025, 10, 24, 9));
});

/** The wall clock `ms` reads as in `tz`, ISO-shaped so a test can compare it as text. */
const localClock = (ms: number, tz: string): string =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(ms);

/** `days` consecutive digest slots, each checked to be the exact wall-clock hour the owner chose. */
const digestRun = (tz: string, hour: number, from: number, days: number): number[] => {
  const slots: number[] = [];
  let at = from;
  for (let day = 0; day < days; day++) {
    const next = digestSlot(at, tz, hour);
    assert.equal(localClock(next, tz), `${localClock(next, tz).slice(0, 10)} ${String(hour).padStart(2, '0')}:00:00`, `${tz} day ${day}: the slot is ${hour}:00 local`);
    assert.ok(next > at, 'and always in the future');
    slots.push(next);
    at = next;
  }
  return slots;
};

test('M4 slots: a digest keeps its chosen wall-clock hour every day, and only the UTC gap moves with DST', () => {
  // Colombo (UTC+5:30, no DST): 07:00 local is 01:30 UTC, one 24 h gap per day.
  const colombo = digestRun('Asia/Colombo', 7, utc(2026, 12, 7, 20), 7);
  assert.deepEqual(
    colombo.map((ms) => new Date(ms).toISOString()),
    ['2026-12-08T01:30:00.000Z', '2026-12-09T01:30:00.000Z', '2026-12-10T01:30:00.000Z', '2026-12-11T01:30:00.000Z', '2026-12-12T01:30:00.000Z', '2026-12-13T01:30:00.000Z', '2026-12-14T01:30:00.000Z'],
    'the same instant every day, never shifted by the offset and never rounded',
  );

  // New York across the spring-forward and the fall-back: 07:00 stays 07:00, the gap is 23 h then 25 h.
  const spring = digestRun('America/New_York', 7, utc(2026, 3, 5, 12), 5);
  assert.deepEqual(spring.slice(1).map((ms, i) => Math.round((ms - (spring[i] as number)) / 3_600_000)), [24, 23, 24, 24], 'the 23 h day is 2026-03-08');
  const fall = digestRun('America/New_York', 7, utc(2026, 10, 30, 12), 4);
  assert.deepEqual(fall.slice(1).map((ms, i) => Math.round((ms - (fall[i] as number)) / 3_600_000)), [25, 24, 24], 'the 25 h day is 2026-11-01');
});

test("M4 slots: a digest at local midnight belongs to the local day, not UTC's", () => {
  // 00:00 in Colombo is 18:30 UTC the day before: a UTC-slot shortcut would fire seven hours off.
  const midnight = digestRun('Asia/Colombo', 0, utc(2026, 12, 7, 12), 2);
  assert.equal(new Date(midnight[0] as number).toISOString(), '2026-12-07T18:30:00.000Z');
  assert.equal(localClock(midnight[0] as number, 'Asia/Colombo').slice(0, 10), '2026-12-08', 'the local date the owner set it for');

  // A late-evening hour stays on the same UTC day: 23:00 Colombo is 17:30 UTC.
  assert.equal(new Date(digestSlot(utc(2026, 12, 7, 12), 'Asia/Colombo', 23)).toISOString(), '2026-12-07T17:30:00.000Z');
});
