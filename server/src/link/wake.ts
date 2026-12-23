// Wake pushes (`POST /v1/wake`, `send` with `wake`). The target's FCM token is read from D1 `push_tokens`
// (stored by `PUT /v1/devices/push`); an FCM `UNREGISTERED` answer deletes that row. No wake log is kept: the only
// trace of a wake is the day row `rate:wake:<day>` of the target account's limiter object.
import type { Env, LinkEnv } from "../env";
import { ApiError } from "../http/errors";
import { limitWake } from "../limits/limits";
import { sendWake } from "../push/fcm";
import { rowsGuard } from "./rows";

export type WakeOutcome = "sent" | "no_token";

/** Sends one wake to `deviceId`; the caller has already checked that the device may be woken from its room. */
export async function wakeDevice(env: Env, deviceId: string, wakeId: string, now = Date.now(), shareId?: string): Promise<WakeOutcome> {
  // The target's account too, whose day of wakes is counted with the device's hour.
  const row = await env.DB.prepare("SELECT fcm_token, account_id FROM push_tokens WHERE device_id = ?")
    .bind(deviceId)
    .first<{ fcm_token: string; account_id: string }>();
  if (row === null) {
    return "no_token";
  }
  // Past 80 % of the service's rows written today no wake is asked until 00:00 UTC; the
  // envelope that would have gone with it is refused the same way, so the sender learns it in one answer.
  const guard = await rowsGuard(env as LinkEnv, now);
  if (!guard.keep) {
    throw new ApiError("rate_limited", guard.retryAfterMs);
  }
  // A wake asked in a share room counts in the share's day, never the target account's own.
  await limitWake(env, row.account_id, deviceId, shareId);
  const result = await sendWake(
    { serviceAccount: env.FCM_SERVICE_ACCOUNT, projectId: env.FIREBASE_PROJECT_ID },
    row.fcm_token,
    wakeId,
    deviceId,
    now,
  );
  if (result === "unregistered") {
    await env.DB.prepare("DELETE FROM push_tokens WHERE device_id = ? AND fcm_token = ?").bind(deviceId, row.fcm_token).run();
    return "no_token";
  }
  return "sent";
}
