/** The UTC day `YYYY-MM-DD` of a Unix-millisecond time: the unit of `usage_daily`, quotas and `accounts` days. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
