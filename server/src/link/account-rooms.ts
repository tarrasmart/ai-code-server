// Account deletion in the signalling rooms (`DELETE /v1/account` step 2): the account room
// and the rooms of the shares it owned end for everyone; in shares it had joined only its own sockets leave.
import type { DeletedAccount } from "../account/delete";
import type { LinkEnv } from "../env";

export async function closeAccountRooms(env: LinkEnv, gone: DeletedAccount): Promise<void> {
  const room = (name: string) => env.SIGNAL_ROOM.get(env.SIGNAL_ROOM.idFromName(name));
  await Promise.all([
    room(`account:${gone.accountId}`).accountDeleted(),
    ...gone.ownedShares.map((id) => room(`share:${id}`).accountDeleted()),
    ...gone.joinedShares.map((id) => room(`share:${id}`).memberDeleted(id, gone.accountId, gone.deviceIds)),
  ]);
}
