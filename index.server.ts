import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  addMembersRpc,
  advanceRoundRpc,
  createRoomRpc,
  deleteRoomRpc,
  exportRoomMarkdownRpc,
  getReplyContextRpc,
  getRoomRpc,
  listProfilesRpc,
  listRoomsRpc,
  removeMemberRpc,
  renameRoomRpc,
  retryMemberRpc,
  roomEventsSubscription,
  roomListSubscription,
  sendRoomMessageRpc,
  toggleMemberRpc,
} from "./shared/contracts";
import { RoundtableOrchestrator } from "./server/orchestrator";
import { RoundtableStore } from "./server/store";
import { getReplyContext, publicRoom } from "./server/reply-context";

export default function contribute(server: PluginServerContext) {
  const store = new RoundtableStore();
  const orchestrator = new RoundtableOrchestrator(store);
  // Open on activation even if the desktop has no room tab open. A failed
  // import leaves the sources untouched; subsequent RPCs retry and report it.
  void store.ensureLoaded().then(
    () => console.log("[paseo-roundtable] SQLite ready"),
    () => console.error("[paseo-roundtable] SQLite initialization failed. Check the data directory."),
  );

  server.handle(listProfilesRpc, async (_input, { paseo }) => {
    const profiles = await orchestrator.listProfiles(paseo);
    return {
      profiles: profiles.map((p) => ({
        id: p.id,
        name: p.name,
        provider: p.provider,
        model: p.model,
        modeId: p.modeId,
        thinkingOptionId: p.thinkingOptionId,
        notes: p.notes,
      })),
    };
  });

  server.handle(listRoomsRpc, async ({ workspaceId }, { paseo }) => {
    await orchestrator.recover(paseo);
    const rooms = await store.listRooms(workspaceId);
    return { rooms };
  });

  server.handle(getRoomRpc, async ({ roomId }, { paseo }) => {
    await orchestrator.recover(paseo);
    const room = await store.getRoom(roomId);
    return { room: room && publicRoom(room) };
  });

  server.handle(getReplyContextRpc, async ({ roomId, messageId }) => {
    const room = await store.getRoom(roomId);
    if (!room) throw new Error("找不到该群聊房间");
    return { context: getReplyContext(room, messageId) };
  });

  server.handle(retryMemberRpc, async (input, { paseo }) => {
    return { room: publicRoom(await orchestrator.retryMember(paseo, input)) };
  });

  server.handle(createRoomRpc, async (input, { paseo }) => {
    const room = await orchestrator.createRoom(paseo, input);
    return { room: publicRoom(room) };
  });

  server.handle(renameRoomRpc, async ({ roomId, title }) => {
    const room = await store.mutateRoom(roomId, (draft) => {
      draft.title = title.trim();
      draft.autoTitle = false;
    });
    return { room: publicRoom(room) };
  });

  server.handle(deleteRoomRpc, async (input, { paseo }) => {
    const deleted = await orchestrator.deleteRoom(paseo, input);
    return { deleted };
  });

  server.handle(addMembersRpc, async (input, { paseo }) => {
    const room = await orchestrator.addMembers(paseo, input);
    return { room: publicRoom(room) };
  });

  server.handle(toggleMemberRpc, async (input) => {
    return { room: publicRoom(await orchestrator.toggleMember(input)) };
  });

  server.handle(removeMemberRpc, async (input, { paseo }) => {
    let archiveWarning: string | undefined;
    const room = await orchestrator.removeMember(paseo, input, (warning) => { archiveWarning = warning; });
    return { room: publicRoom(room), archiveWarning };
  });

  server.handle(sendRoomMessageRpc, async (input, { paseo }) => {
    const room = await orchestrator.sendUserMessage(paseo, input);
    return { room: publicRoom(room) };
  });

  server.handle(advanceRoundRpc, async (input, { paseo }) => {
    const { room, dispatchedCount } = await orchestrator.advanceRound(paseo, input);
    return { room: publicRoom(room), dispatchedCount };
  });

  server.handle(exportRoomMarkdownRpc, async (input, { paseo }) => {
    return orchestrator.exportMarkdown(paseo, input);
  });

  server.handle(roomListSubscription, async ({ workspaceId }, { push, signal, paseo }) => {
    await orchestrator.recover(paseo);
    return store.subscribe((event) => {
      if (signal.aborted) return;
      const changed = event.type === "room.updated" ? event.room : event;
      if (changed.workspaceId !== workspaceId) return;
      const roomId = event.type === "room.updated" ? event.room.id : event.roomId;
      void push({ roomId }).catch(() => {});
    });
  });

  server.handle(roomEventsSubscription, async (filter, { push, signal, paseo }) => {
    await orchestrator.recover(paseo);
    const unsubscribe = store.subscribe((event) => {
      if (signal.aborted) return;
      if (filter.roomId) {
        const eventRoomId = event.type === "room.updated" ? event.room.id : event.roomId;
        if (eventRoomId !== filter.roomId) return;
      }
      if (filter.workspaceId) {
        const eventWsId =
          event.type === "room.updated" ? event.room.workspaceId : event.workspaceId;
        if (eventWsId !== filter.workspaceId) return;
      }
      void push(event.type === "room.updated" ? { ...event, room: publicRoom(event.room) } : event)
        .catch(() => {});
    });
    return () => {
      unsubscribe();
    };
  });

  const stopTurnBefore = server.addHook("agent.turn.before", async ({ agent, turnId }) => {
    await orchestrator.handleTurnBefore(agent.id, turnId);
  });

  const stopTurnAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, turnId, outcome }, { paseo }) => {
      await orchestrator.captureAgentTurn(paseo, agent.id, turnId, outcome);
    },
  );

  return async () => {
    stopTurnBefore();
    stopTurnAfter();
    orchestrator.dispose();
    await store.close();
  };
}
