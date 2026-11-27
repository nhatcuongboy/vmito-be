export function getNextAvailablePlayerNumber(
  existingNumbers: number[],
  requestedNumbers: Set<number> // Updated to Set<number>
): number {
  let candidate = 1;
  while (
    existingNumbers.includes(candidate) ||
    requestedNumbers.has(candidate)
  ) {
    candidate++;
  }
  return candidate;
}
