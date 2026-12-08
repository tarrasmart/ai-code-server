// Wake pushes (`send` with `wake`). The target's FCM token is read from D1 `push_tokens`
// (stored by route 12); an FCM `UNREGISTERED` answer deletes that row. No wake log is kept: the only
// trace of a wake is the hourly `rate:wake:<window>` counter of the target device.
import type { Env } from "../env";
import { limitWake } from "../limits/limits";
import { sendWake } from "../push/fcm";

export type WakeOutcome = "sent" | "no_token";

/** Sends one wake to `deviceId`; the caller has already checked that the device may be woken from its room. */
export async function wakeDevice(env: Env, deviceId: string, wakeId: string, now = Date.now()): Promise<WakeOutcome> {
  const row = await env.DB.prepare("SELECT fcm_token FROM push_tokens WHERE device_id = ?").bind(deviceId).first<{ fcm_token: string }>();
  if (row === null) {
    return "no_token";
  }
  await limitWake(env, deviceId);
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
