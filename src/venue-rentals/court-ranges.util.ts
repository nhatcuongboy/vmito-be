/** What is left of `[start, end)` after cutting out [taken]. */
export function subtractRanges(
  start: Date,
  end: Date,
  taken: Array<{ startTime: Date; endTime: Date }>
) {
  const left: Array<{ startTime: Date; endTime: Date }> = [];
  let cursor = start;
  const ordered = [...taken].sort(
    (a, b) => a.startTime.getTime() - b.startTime.getTime()
  );
  for (const range of ordered) {
    if (range.endTime <= cursor || range.startTime >= end) continue;
    if (range.startTime > cursor) {
      left.push({ startTime: cursor, endTime: range.startTime });
    }
    if (range.endTime > cursor) cursor = range.endTime;
  }
  if (cursor < end) left.push({ startTime: cursor, endTime: end });
  return left;
}
