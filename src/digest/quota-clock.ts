const pacific = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function pacificDay(now: number): string {
  return pacific.format(now);
}

export function nextPacificMidnight(now: number): number {
  const day = pacificDay(now);
  let low = now;
  let high = now + 26 * 3_600_000;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (pacificDay(mid) === day) low = mid;
    else high = mid;
  }
  return high;
}
