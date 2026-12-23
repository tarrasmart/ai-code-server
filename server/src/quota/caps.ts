// Free-tier allowances watched by the hourly Cron and the cost triggers. AI Code's
// accounts stay on the Free plan with no payment method: at a limit Cloudflare stops serving, it never bills.

export interface DailyQuota {
  /** `usage_daily.metric`. */
  metric: string;
  /** Free allowance per UTC day (per database for storage). */
  limit: number;
  /** The sensible next step an alert names. */
  at70: string;
  at90: string;
}

/** Durable Object duration allowance: 13,000 GB-s per day; one busy object is billed as 128 MB. */
export const DO_GB_S_PER_DAY = 13_000;
export const DO_GB_PER_OBJECT = 0.125;

export const DAILY_QUOTAS: readonly DailyQuota[] = [
  { metric: "workers_requests", limit: 100_000, at70: "Watch the 7-day trend", at90: "Halve the relay caps (30 min and 512 MB per account per day)" },
  { metric: "do_requests", limit: 100_000, at70: "Watch the 7-day trend", at90: "Halve the relay caps; limit wake pushes to 10 per hour per device and signalling to 30 messages per minute" },
  { metric: "do_gb_s", limit: DO_GB_S_PER_DAY, at70: "Watch the 7-day trend; new relays stop at 80 %", at90: "Relay already refused; consider turning relay off (direct and TURN only)" },
  { metric: "d1_rows_written", limit: 100_000, at70: "Watch the 7-day trend", at90: "Halve the relay caps; re-check purchases every second day; limit wake pushes and signalling" },
  { metric: "d1_rows_read", limit: 5_000_000, at70: "Watch the 7-day trend", at90: "Find the hot query" },
  { metric: "d1_storage_bytes", limit: 500_000_000, at70: "Check device-list compaction and retention jobs", at90: "Prune before writes fail" },
];

/**
 * The relay's share of the daily Durable Object duration: new relay sessions stop at 80 % of the free limit, so
 * the share is 80 % of 13,000 GB-s, counted as relayed seconds of one 128 MB object.
 */
export const RELAY_SHARE_SECONDS = Math.floor((DO_GB_S_PER_DAY * 0.8) / DO_GB_PER_OBJECT);
/** The quota watch mails when the day's relay time passes 50 % of that share. */
export const RELAY_SHARE_ALERT_PERCENT = 50;

/** Cost trigger: relay traffic above 500 GB in a calendar month. */
export const RELAY_MONTH_BYTES = 500_000_000_000;

/** Cost trigger: any quota above 70 % for 3 days in a row. */
export const STREAK_PERCENT = 70;
export const STREAK_DAYS = 3;

/** `usage_daily` and `milestones_daily` rows are kept 400 days. */
export const RETENTION_DAYS = 400;
