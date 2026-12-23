export function scheduledChargeStopAt(
  startedAt: Date,
  durationMinutes: number,
  endTime: string | undefined,
): Date | undefined {
  const stopTimes: Date[] = [];
  const duration = Math.max(0, Math.floor(durationMinutes));
  if (duration > 0) {
    stopTimes.push(new Date(startedAt.getTime() + duration * 60_000));
  }

  const end = parseScheduleTime(endTime);
  if (end) {
    const fixedEnd = new Date(startedAt);
    fixedEnd.setHours(end.hours, end.minutes, 0, 0);
    if (fixedEnd.getTime() <= startedAt.getTime()) {
      fixedEnd.setDate(fixedEnd.getDate() + 1);
    }
    stopTimes.push(fixedEnd);
  }

  return stopTimes.length ? stopTimes.reduce((earliest, candidate) => candidate < earliest ? candidate : earliest) : undefined;
}

function parseScheduleTime(value: string | undefined): { hours: number; minutes: number } | undefined {
  const match = (value || "").trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!match) {
    return undefined;
  }
  return { hours: Number(match[1]), minutes: Number(match[2]) };
}
