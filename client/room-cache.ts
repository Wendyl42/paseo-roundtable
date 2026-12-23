import type { QueryClient } from "@tanstack/react-query";
import type { RoomSnapshot } from "../shared/contracts";

type RoomResult = { room: RoomSnapshot | null };

// Subscription pushes and RPC responses can arrive in either order.
export function preferNewerRoom(current: RoomResult | undefined, next: RoomResult): RoomResult {
  if (current?.room && next.room && current.room.id === next.room.id &&
      (current.room.revision ?? 0) > (next.room.revision ?? 0)) return current;
  return next;
}

export function setRoomCache(queryClient: QueryClient, room: RoomSnapshot): void {
  queryClient.setQueryData<RoomResult>(["roundtable", "room", room.id], (current) =>
    preferNewerRoom(current, { room }),
  );
}
