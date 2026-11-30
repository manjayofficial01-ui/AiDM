// Scheduler next-run arithmetic across a DST transition.
//
// computeNextRun() used to advance by 24 h of ABSOLUTE time. Across a DST
// change 24 h is 23 h or 25 h of wall-clock time, so:
//   - a daily 03:00 schedule reported its next run at 04:00 (or 02:00);
//   - a weekly schedule could report NO upcoming run at all, so the schedule
//     vanished from the Settings › Scheduler list for a week even though it
//     was still armed and still fired.
//
// The fix advances by CALENDAR days, so the local wall clock is preserved.
//
// Run: node test/scheduler-dst.js
'use strict';

// Must be set BEFORE any Date is created: Node re-reads TZ for subsequent
// date operations, so the whole process runs in the target zone.
process.env.TZ = 'America/New_York';

const { computeNextRun } = require('../src/scheduler');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  OK  ', name, extra === undefined ? '' : `(${extra})`); }
  else { fail++; console.log('  FAIL', name, extra === undefined ? '' : `(${extra})`); }
}

// 2026 DST in America/New_York: spring forward Sun Mar 8, fall back Sun Nov 1.
const SPRING_FORWARD = new Date(2026, 2, 8, 2, 0, 0);
const FALL_BACK = new Date(2026, 10, 1, 2, 0, 0);

console.log('\n── 1. daily keeps its wall-clock time across a DST change ──');
{
  // 03:00 on the day after the spring-forward transition.
  const now = new Date(2026, 2, 8, 3, 0, 0);
  const next = computeNextRun({ enabled: true, type: 'daily', time: '03:00' }, now);
  check('next daily run is at 03:00, not 04:00',
    next && next.getHours() === 3, next && next.toString());
  check('next daily run is the next calendar day',
    next && next.getDate() === 9 && next.getMonth() === 2, next && next.toDateString());
}
{
  const now = new Date(2026, 10, 1, 3, 0, 0);
  const next = computeNextRun({ enabled: true, type: 'daily', time: '03:00' }, now);
  check('next daily run stays at 03:00 after fall-back',
    next && next.getHours() === 3, next && next.toString());
  check('next daily run is the next calendar day after fall-back',
    next && next.getDate() === 2 && next.getMonth() === 10, next && next.toDateString());
}

console.log('\n── 2. a weekly schedule never reports "no upcoming run" ──');
{
  // Sunday 23:00 on the day the spring-forward transition starts: the old
  // +7*24h arithmetic stepped over the next Sunday entirely.
  const now = new Date(2026, 2, 1, 23, 0, 0);
  const next = computeNextRun({ enabled: true, type: 'weekly', time: '03:00', days: [0] }, now);
  check('weekly schedule still reports a next run', !!next, next && next.toDateString());
  check('weekly next run lands on a Sunday', next && next.getDay() === 0, next && next.toString());
  check('weekly next run is in the future', next && next.getTime() > now.getTime());
}
{
  // Same shape around the autumn transition.
  const now = new Date(2026, 9, 25, 23, 0, 0);
  const next = computeNextRun({ enabled: true, type: 'weekly', time: '03:00', days: [0] }, now);
  check('weekly schedule reports a next run before fall-back', !!next, next && next.toDateString());
  check('weekly next run lands on a Sunday', next && next.getDay() === 0, next && next.toString());
}

console.log('\n── 3. the next run always matches calendar arithmetic ──');
{
  // Walk a whole year hour by hour and compare against a pure calendar
  // reference. Any mismatch means the two disagree about "next".
  const reference = (schedule, now) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(schedule.time);
    const mins = Number(m[1]) * 60 + Number(m[2]);
    const at = (offset) => new Date(
      now.getFullYear(), now.getMonth(), now.getDate() + offset,
      Math.floor(mins / 60), mins % 60, 0, 0);
    if (schedule.type === 'daily') {
      const t = at(0);
      return t.getTime() > now.getTime() ? t : at(1);
    }
    const days = schedule.days;
    for (let a = 0; a <= 7; a++) {
      const cand = at(a);
      if (!days.includes(cand.getDay())) continue;
      if (cand.getTime() > now.getTime()) return cand;
    }
    return null;
  };

  const schedules = [
    { type: 'daily', time: '03:00' },
    { type: 'weekly', time: '03:00', days: [0] },
    { type: 'weekly', time: '23:30', days: [6] },
    { type: 'weekly', time: '00:30', days: [3] },
  ];
  let mismatches = 0;
  let worstMinutes = 0;
  let firstBad = null;
  const start = new Date(2026, 0, 1, 0, 0, 0);
  const end = new Date(2026, 11, 31, 23, 0, 0);
  for (const s of schedules) {
    const sched = { ...s, enabled: true };
    for (let t = start.getTime(); t <= end.getTime(); t += 60 * 60 * 1000) {
      const now = new Date(t);
      const got = computeNextRun(sched, now);
      const want = reference(sched, now);
      const gotT = got ? got.getTime() : null;
      const wantT = want ? want.getTime() : null;
      if (gotT !== wantT) {
        mismatches++;
        if (gotT === null || wantT === null) {
          worstMinutes = Math.max(worstMinutes, Infinity);
        } else {
          worstMinutes = Math.max(worstMinutes, Math.abs(gotT - wantT) / 60000);
        }
        if (!firstBad) firstBad = { sched: s, now, got, want };
      }
    }
  }
  check('every schedule agrees with calendar arithmetic for a full year',
    mismatches === 0, `${mismatches} mismatching hours`);
  check('no schedule ever reports "no upcoming run"',
    worstMinutes !== Infinity);
  if (firstBad) {
    console.log('     first mismatch:', JSON.stringify({
      sched: firstBad.sched,
      now: firstBad.now.toString(),
      got: firstBad.got ? firstBad.got.toString() : null,
      want: firstBad.want ? firstBad.want.toString() : null,
    }));
  }
}

console.log(`\nscheduler-dst: ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
