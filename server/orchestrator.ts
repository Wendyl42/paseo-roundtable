import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import type {
  ProfileSummary,
  RoomMember,
  RoomDelivery,
  RoomMessage,
  RoomSnapshot,
} from "../shared/contracts";
import { RoundtableStore, appendRoomMessage } from "./store";
import { cancelQueued, enqueue, inFlight, pending, prepare, readTurn, type TurnRead } from "./dispatch";

interface FullProfileConfig extends ProfileSummary {
  options?: Record<string, unknown>;
  systemPrompt?: string;
}

export class RoundtableOrchestrator {
  private recovery?: Promise<void>;
  private stopped = false;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly spawning = new Map<string, Array<{ turnId: string | null; outcome: PluginTurnOutcome }>>();
  private readonly watching = new Map<string, PaseoAgentHandle>();

  constructor(private readonly store: RoundtableStore) {}

  async listProfiles(paseo: PaseoApi): Promise<FullProfileConfig[]> {
    const { config } = await paseo.config.get();
    const configured = config.agentProfiles ?? [];
    if (configured.length > 0) {
      return configured.map((p) => {
        const mergedOptions =
          p.featureValues || p.options
            ? { ...(p.featureValues ?? {}), ...(p.options ?? {}) }
            : undefined;
        return {
          id: p.id,
          name: p.name,
          provider: p.provider,
          model: p.model,
          modeId: p.modeId,
          thinkingOptionId: p.thinkingOptionId,
          notes: p.notes,
          options: mergedOptions,
          systemPrompt: p.systemPrompt,
        };
      });
    }

    // Fallback when user has not created named Agent Profiles yet: expose ready providers.
    const snapshot = await paseo.providers.snapshot();
    const fallbacks: FullProfileConfig[] = [];
    for (const entry of snapshot.entries) {
      if (!entry.enabled || entry.status !== "ready") continue;
      const models = entry.models ?? [];
      const defaultModel =
        models.find((m) => m.isDefault) ??
        models.find((m) => m.isSelectable !== false) ??
        models[0];
      if (!defaultModel) continue;
      const providerLabel = entry.label ?? entry.provider;
      fallbacks.push({
        id: `fallback_${entry.provider}_${defaultModel.id}`,
        name: `${providerLabel} (${defaultModel.label || defaultModel.id})`,
        provider: entry.provider,
        model: defaultModel.id,
        modeId: entry.defaultModeId ?? undefined,
        thinkingOptionId: defaultModel.defaultThinkingOptionId,
      });
    }
    return fallbacks;
  }

  async resolveProfilesByIds(paseo: PaseoApi, profileIds: string[]): Promise<FullProfileConfig[]> {
    const catalog = await this.listProfiles(paseo);
    const byId = new Map(catalog.map((p) => [p.id, p]));
    const resolved: FullProfileConfig[] = [];
    const seen = new Set<string>();
    for (const id of profileIds) {
      if (seen.has(id)) continue;
      const profile = byId.get(id);
      if (!profile) {
        throw new Error(`未找到对应的 Agent Profile: ${id}`);
      }
      seen.add(id);
      resolved.push(profile);
    }
    return resolved;
  }

  async createRoom(
    paseo: PaseoApi,
    input: {
      workspaceId: string;
      title?: string;
      profileIds: string[];
      initialMessage?: string;
    },
  ): Promise<RoomSnapshot> {
    const profiles = await this.resolveProfilesByIds(paseo, input.profileIds);
    const room = await this.store.createRoom({
      workspaceId: input.workspaceId,
      title: input.title,
      members: profiles.map((p) => ({
        profileId: p.id,
        name: p.name,
        provider: p.provider,
        model: p.model,
        modeId: p.modeId,
        thinkingOptionId: p.thinkingOptionId,
        options: p.options,
        systemPrompt: p.systemPrompt,
      })),
    });

    const firstText = input.initialMessage?.trim();
    if (firstText) {
      return this.sendUserMessage(paseo, {
        roomId: room.id,
        text: firstText,
      });
    }
    return room;
  }

  async addMembers(
    paseo: PaseoApi,
    input: { roomId: string; profileIds: string[] },
  ): Promise<RoomSnapshot> {
    const profiles = await this.resolveProfilesByIds(paseo, input.profileIds);
    return this.store.mutateRoom(input.roomId, (room) => {
      const existingProfileIds = new Set(room.members.map((m) => m.profileId));
      for (const p of profiles) {
        if (existingProfileIds.has(p.id)) continue;
        existingProfileIds.add(p.id);
        room.members.push({
          id: `mem_${randomUUID()}`,
          profileId: p.id,
          name: p.name,
          provider: p.provider,
          model: p.model,
          modeId: p.modeId,
          thinkingOptionId: p.thinkingOptionId,
          options: p.options,
          systemPrompt: p.systemPrompt,
          agentId: null,
          active: true,
          status: "idle",
          lastError: null,
          seenMessageIds: [],
          lastCapturedSeq: 0,
        });
      }
    });
  }

  async removeMember(
    paseo: PaseoApi,
    input: { roomId: string; memberId: string; archiveAgent?: boolean; expectedAgentId?: string | null },
    onArchiveWarning?: (message: string) => void,
  ): Promise<RoomSnapshot> {
    let agentIdToArchive: string | null = null;
    const updated = await this.store.mutateRoom(input.roomId, (room) => {
      const index = room.members.findIndex((m) => m.id === input.memberId);
      if (index === -1) {
        if (input.expectedAgentId !== undefined) throw new Error("成员已移出，请刷新房间");
        return false;
      }
      const selected = room.members[index];
      if (input.expectedAgentId !== undefined && selected.agentId !== input.expectedAgentId) {
        throw new Error("成员会话已变化，请核对后重试");
      }
      if (input.archiveAgent === false) {
        if (!selected.agentId) throw new Error("该成员尚无可脱离的会话");
        if (selected.status === "timeout") throw new Error("原会话可能仍在运行，请先核对会话记录");
        if (room.deliveries?.some((d) =>
          d.memberId === input.memberId && (d.status === "queued" || inFlight(d)),
        )) throw new Error("请等待本轮投递结束后再脱离群聊");
      }
      const [removed] = room.members.splice(index, 1);
      cancelQueued(room, input.memberId, "成员已移出");
      const current = pending(room, input.memberId);
      if (current) {
        current.status = "canceled";
        current.error = "成员已移出";
      }
      if (input.archiveAgent !== false && removed?.agentId) {
        agentIdToArchive = removed.agentId;
      }
      return true;
    });

    for (const d of updated.deliveries ?? []) {
      if (d.memberId === input.memberId) this.stopWatching(d);
    }
    if (agentIdToArchive) {
      try {
        await paseo.agents.ref(agentIdToArchive).archive();
      } catch (err) {
        console.warn("[paseo-roundtable] Failed to archive removed member agent:", err);
        onArchiveWarning?.("已移出成员，但归档原会话失败：" + errorText(err));
      }
    }
    return updated;
  }

  async deleteRoom(
    paseo: PaseoApi,
    input: { roomId: string; archiveAgents?: boolean },
  ): Promise<boolean> {
    const deleted = await this.store.deleteRoom(input.roomId);
    if (!deleted) return false;
    for (const d of deleted.deliveries ?? []) this.stopWatching(d);
    if (input.archiveAgents !== false) {
      for (const member of deleted.members) {
        if (!member.agentId) continue;
        void paseo.agents
          .ref(member.agentId)
          .archive()
          .catch((err) => {
            console.warn("[paseo-roundtable] Failed to archive room agent:", err);
          });
      }
    }
    return true;
  }

  async toggleMember(input: { roomId: string; memberId: string; active: boolean }) {
    return this.store.mutateRoom(input.roomId, (room) => {
      const member = room.members.find((m) => m.id === input.memberId);
      if (!member || member.active === input.active) return false;
      member.active = input.active;
      if (!input.active) {
        cancelQueued(room, member.id, "成员已暂停");
        if (!pending(room, member.id) && member.status === "running") member.status = "idle";
      }
    });
  }

  async sendUserMessage(
    paseo: PaseoApi,
    input: { roomId: string; text: string; targetMemberIds?: string[] },
  ): Promise<RoomSnapshot> {
    return (await this.schedule(paseo, input, input.text.trim())).room;
  }

  async advanceRound(paseo: PaseoApi, input: { roomId: string; targetMemberIds?: string[] }) {
    return this.schedule(paseo, input);
  }

  private async schedule(
    paseo: PaseoApi, input: { roomId: string; targetMemberIds?: string[] }, text?: string,
  ) {
    await this.recover(paseo);
    const targets: string[] = [];
    const room = await this.store.mutateRoom(input.roomId, (draft) => {
      const active = draft.members.filter((m) =>
        m.active && (!input.targetMemberIds || input.targetMemberIds.includes(m.id)),
      );
      if (text === "") return false;
      if (text !== undefined) {
        if (!active.length) throw new Error("请先恢复或添加一位群聊成员");
        appendRoomMessage(draft, { author: { kind: "user", label: "用户" }, text });
      }
      if (!active.length || !draft.messages.length) return false;
      const behind = text ? active : active.filter((m) => {
        const reserved = draft.deliveries?.findLast((d) =>
          d.memberId === m.id && (inFlight(d) || d.status === "queued"),
        )?.throughIndex ?? -1;
        const seen = new Set(m.seenMessageIds);
        return draft.messages.some((msg, i) => i > reserved && !seen.has(msg.id));
      });
      for (const member of behind.length ? behind : active) {
        enqueue(draft, member);
        targets.push(member.id);
      }
    });
    for (const id of targets) this.pump(paseo, room.id, id);
    return { room, dispatchedCount: targets.length };
  }

  async retryMember(paseo: PaseoApi, input: { roomId: string; memberId: string }) {
    await this.recover(paseo);
    const room = await this.store.mutateRoom(input.roomId, (draft) => {
      const member = draft.members.find((m) => m.id === input.memberId);
      if (!member?.active) throw new Error("请先恢复该成员");
      const last = draft.deliveries?.findLast((d) => d.memberId === member.id);
      if (!last || !["failed", "timeout", "canceled"].includes(last.status) ||
          !last.prompt || pending(draft, member.id)) {
        throw new Error("没有可重试的投递，请推进下一轮");
      }
      enqueue(draft, member, last);
    });
    this.pump(paseo, room.id, input.memberId);
    return room;
  }

  // The durable running record acts as the per-member lock. No SDK work is
  // awaited inside a store transaction, so other agents can run in parallel.
  private pump(paseo: PaseoApi, roomId: string, memberId: string) {
    if (this.stopped) return;
    void this.dispatch(paseo, roomId, memberId).catch(async (error) => {
      logFailure(error);
      // A failed durable claim leaves the queue intact. Retry it once. A
      // persisted running record is never submitted again by dispatch().
      if (!this.stopped && await this.store.getRoom(roomId)) {
        await this.dispatch(paseo, roomId, memberId);
      }
    }).catch(logFailure);
  }

  private async dispatch(paseo: PaseoApi, roomId: string, memberId: string) {
    let claimed: string | undefined;
    const room = await this.store.mutateRoom(roomId, (draft) => {
      const member = draft.members.find((m) => m.id === memberId);
      if (!member?.active || pending(draft, memberId)) return false;
      const next = draft.deliveries?.find((d) => d.memberId === memberId && d.status === "queued");
      if (!next) return false;
      prepare(draft, member, next);
      claimed = next.id;
    });
    const d = room.deliveries?.find((item) => item.id === claimed);
    if (!d || this.stopped) return;
    const member = room.members.find((m) => m.id === memberId)!;
    try {
      if (!member.agentId) return await this.spawn(paseo, room, member, d);
      const handle = paseo.agents.ref(member.agentId);
      try {
        await handle.send(d.prompt, { activeTurnBehavior: "queue", messageId: d.id });
      } catch (err) {
        if (!isMissingOrArchivedAgentError(err)) throw err;
        const rebuilt = await this.store.mutateRoom(roomId, (draft) => {
          const current = pending(draft, memberId);
          const target = draft.members.find((m) => m.id === memberId);
          if (!target || current?.id !== d.id || target.agentId !== d.agentId) return false;
          target.agentId = null;
          target.lastCapturedSeq = 0;
          target.seenMessageIds = [];
          prepare(draft, target, current, true);
        });
        const next = pending(rebuilt, memberId);
        if (next?.id === d.id) {
          await this.spawn(paseo, rebuilt, rebuilt.members.find((m) => m.id === memberId)!, next);
        }
        return;
      }
      this.watch(paseo, roomId, d, handle);
    } catch (err) {
      await this.finish(paseo, roomId, d, "failed", errorText(err));
    }
  }

  private async spawn(paseo: PaseoApi, room: RoomSnapshot, member: RoomMember, d: RoomDelivery) {
    const requestedId = d.agentId!;
    const early: Array<{ turnId: string | null; outcome: PluginTurnOutcome }> = [];
    this.spawning.set(requestedId, early);
    try {
      let handle: PaseoAgentHandle;
      try {
        handle = await this.spawnMemberAgent(paseo, room, member, d);
      } catch (error) {
        // A disconnected create may have succeeded on the host. Reconcile
        // the reserved ID before permitting a retry to create another agent.
        const candidate = paseo.agents.ref(requestedId);
        const snapshot = await candidate?.refresh?.().catch(() => null);
        const meta = snapshot?.agent.metadata;
        if (meta?.["roundtable.roomId"] !== room.id ||
            meta?.["roundtable.memberId"] !== member.id) throw error;
        handle = candidate;
      }
      let bound = false;
      try {
        const updated = await this.store.mutateRoom(room.id, (draft) => {
          const target = draft.members.find((m) => m.id === member.id);
          const current = pending(draft, member.id);
          if (!target || target.agentId || current?.id !== d.id) return false;
          target.agentId = current.agentId = handle.id;
        });
        bound = pending(updated, member.id)?.agentId === handle.id;
      } finally {
        if (!bound) await handle.archive();
      }
      if (!bound) return;
      this.spawning.delete(requestedId);
      this.watch(paseo, room.id, { ...d, agentId: handle.id }, handle);
      for (const event of early) {
        await this.captureAgentTurn(paseo, handle.id, event.turnId, event.outcome);
      }
    } finally {
      this.spawning.delete(requestedId);
    }
  }

  private async spawnMemberAgent(
    paseo: PaseoApi,
    room: RoomSnapshot,
    member: RoomMember,
    delivery: RoomDelivery,
  ): Promise<PaseoAgentHandle> {
    const providerModel = await this.resolveProviderModel(paseo, member);
    const live = await this.store.getRoom(room.id);
    if (!live || pending(live, member.id)?.id !== delivery.id || this.stopped) {
      throw new Error("成员投递已取消");
    }
    return paseo.workspaces.ref(room.workspaceId).agents.create({
      config: {
        provider: providerModel,
        ...(member.modeId ? { modeId: member.modeId } : {}),
        ...(member.thinkingOptionId ? { thinkingOptionId: member.thinkingOptionId } : {}),
        ...(member.options ? { options: member.options } : {}),
        ...(member.systemPrompt ? { systemPrompt: member.systemPrompt } : {}),
      },
      title: `[群聊:${room.title}] ${member.name}`,
      background: true,
      labels: {
        "roundtable.roomId": room.id,
        "roundtable.memberId": member.id,
      },
      metadata: {
        "roundtable.roomId": room.id,
        "roundtable.memberId": member.id,
        "roundtable.profileId": member.profileId,
      },
      agentId: delivery.agentId!,
      idempotencyKey: delivery.id,
      clientMessageId: delivery.id,
      prompt: delivery.prompt,
    });
  }

  private async resolveProviderModel(paseo: PaseoApi, member: RoomMember): Promise<string> {
    if (member.provider.includes("/")) {
      return member.provider;
    }
    if (member.model && member.model.trim().length > 0) {
      return `${member.provider}/${member.model.trim()}`;
    }
    const modelsRes = await paseo.providers.listModels(member.provider);
    const models = modelsRes.models ?? [];
    const picked =
      models.find((m) => m.isDefault) ??
      models.find((m) => m.isSelectable !== false) ??
      models[0];
    if (!picked) {
      throw new Error(`Provider "${member.provider}" 下没有可用模型`);
    }
    return `${member.provider}/${picked.id}`;
  }

  // The host does not expose the SDK at registration time. Recover once when
  // the first SDK-backed handler runs, without replaying any uncertain sends.
  recover(paseo: PaseoApi): Promise<void> {
    return this.recovery ??= this.resume(paseo).catch((err) => {
      this.recovery = undefined;
      throw err;
    });
  }

  private async resume(paseo: PaseoApi) {
    for (const id of await this.store.listInterruptedRoomIds()) {
      const room = await this.store.mutateRoom(id, (draft) => {
        let changed = false;
        for (const m of draft.members) {
          const d = pending(draft, m.id);
          if (d?.agentId) {
            // Agent creation reserves an ID in the ledger before the SDK call.
            if (!m.agentId) {
              m.agentId = d.agentId;
              changed = true;
            }
          } else if (m.status === "running" || m.status === "permission") {
            if (d) d.status = "failed";
            m.status = "error";
            m.lastError = "上次投递中断，无法核实结果，请推进下一轮";
            changed = true;
          }
        }
        return changed;
      });
      for (const m of room.members) {
        const d = pending(room, m.id);
        if (d?.agentId && m.agentId === d.agentId) {
          this.watch(paseo, id, d, paseo.agents.ref(d.agentId));
        } else if (room.deliveries?.some((x) => x.memberId === m.id && x.status === "queued")) {
          this.pump(paseo, id, m.id);
        }
      }
    }
  }

  dispose() {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.watching.clear();
    this.spawning.clear();
  }

  private stopWatching(d: RoomDelivery) {
    clearTimeout(this.timers.get(d.id));
    this.timers.delete(d.id);
    this.watching.delete(d.id);
  }

  private watch(paseo: PaseoApi, roomId: string, d: RoomDelivery, handle: PaseoAgentHandle) {
    if (this.stopped) return;
    this.watching.set(d.id, handle);
    const check = async (misses: number) => {
      const current = await this.store.getRoom(roomId);
      if (!current || pending(current, d.memberId)?.id !== d.id) return this.stopWatching(d);
      const result = await handle.waitForFinish(30 * 60_000);
      if (!this.watching.has(d.id)) return;
      // waitForFinish is agent-wide. A different (e.g. manually started) turn
      // can finish before ours even starts. Prefer a turn-specific hook.
      const reconcile = async () => {
        if (!this.watching.has(d.id)) return;
        if (result.status === "timeout") {
          return this.finish(paseo, roomId, d, "timeout", "等待超时，原会话可能仍在运行");
        }
        const read = await readTurn(handle, d);
        if (!this.watching.has(d.id)) return;
        if (read?.latest && result.status === "permission" &&
            (!result.final?.activeTurn || result.final.activeTurn.turnId === read.turnId)) {
          await this.markRunning(roomId, d, read.turnId, "permission");
          later(() => check(0), 3000);
          return;
        }
        // The wait may refer to an earlier manual turn. In the meantime
        // our own prompt could be queued or have produced only partial text.
        if (read?.busy || (!read && handle.queue &&
            (await handle.queue.list()).items.some((item) => item.id === d.id))) {
          later(() => check(0), 3000);
          return;
        }
        if (read?.latest && result.status === "idle" && read.text && !read.error) {
          return this.finish(paseo, roomId, d, "completed", undefined, read);
        }
        if (read?.latest && (result.status === "error" || read.error)) {
          return this.finish(paseo, roomId, d, "failed", result.error || read.error || "执行失败", read);
        }
        if (misses >= 5) {
          return this.finish(paseo, roomId, d, "failed", result.error || "无法核实本轮回复，请检查原会话");
        }
        later(() => check(misses + 1), 1000);
      };
      later(reconcile, result.status === "idle" ? 600 : 0);
    };
    const fail = async (error: unknown) => {
      if (this.watching.has(d.id)) await this.finish(paseo, roomId, d, "failed", errorText(error));
    };
    const later = (fn: () => Promise<void>, ms: number) => {
      if (!this.watching.has(d.id)) return;
      this.timers.set(d.id, setTimeout(() => void fn().catch(fail).catch(logFailure), ms).unref());
    };
    void check(0).catch(fail).catch(logFailure);
  }

  async handleTurnBefore(agentId: string, turnId?: string | null) {
    if (!turnId || this.stopped) return;
    const found = await this.store.findByAgentId(agentId);
    if (!found) return;
    const d = pending(found.room, found.member.id);
    if (!d || d.agentId !== agentId || d.turnId) return;
    const handle = this.watching.get(d.id);
    if (handle && (await readTurn(handle, d))?.turnId === turnId) {
      await this.markRunning(found.room.id, d, turnId, "running");
    }
  }

  private async markRunning(roomId: string, d: RoomDelivery, turnId: string | null, status: "running" | "permission") {
    await this.store.mutateRoom(roomId, (room) => {
      const member = room.members.find((m) => m.id === d.memberId);
      const current = pending(room, d.memberId);
      if (member?.agentId !== d.agentId || current?.id !== d.id ||
          (current.turnId && current.turnId !== turnId) ||
          (current.status === status && current.turnId === turnId)) return false;
      current.turnId = turnId;
      member.status = current.status = status;
    });
  }

  async captureAgentTurn(
    paseo: PaseoApi, agentId: string, turnId: string | null, outcome: PluginTurnOutcome,
  ): Promise<void> {
    if (this.stopped) return;
    const early = this.spawning.get(agentId);
    if (early) {
      early.push({ turnId, outcome });
      return;
    }
    const found = await this.store.findByAgentId(agentId);
    if (!found) return;
    const d = pending(found.room, found.member.id);
    if (!d || d.agentId !== agentId || (d.turnId && d.turnId !== turnId)) return;
    const read = await readTurn(paseo.agents.ref(agentId), d);
    if (!read || read.turnId !== turnId || (!turnId && !read.latest)) return;
    if (outcome.kind === "failed" || outcome.kind === "canceled") {
      const reason = outcome.kind === "failed" ? outcome.error.message : outcome.reason || "回合已取消";
      return this.finish(paseo, found.room.id, d, outcome.kind, reason, read);
    }
    // A null hook cannot distinguish a delayed notification from an active
    // turn. Only an idle SDK result can confirm such a completion.
    if (turnId && read.text) await this.finish(paseo, found.room.id, d, "completed", undefined, read);
  }

  // Atomically compare the delivery and binding, append at most once and only
  // then acknowledge its exact input. Failed turns leave all their inputs unread.
  private async finish(
    paseo: PaseoApi, roomId: string, d: RoomDelivery,
    status: "failed" | "canceled" | "timeout" | "completed", error?: string, read?: TurnRead,
  ) {
    if (this.stopped) return;
    const updated = await this.store.mutateRoom(roomId, (room) => {
      const m = room.members.find((m) => m.id === d.memberId);
      const current = pending(room, d.memberId);
      if (!m || current?.id !== d.id || (read && (m.agentId !== d.agentId ||
          current.agentId !== d.agentId || (current.turnId && current.turnId !== read.turnId)))) return false;
      current.status = status;
      current.error = error;
      current.turnId = read?.turnId ?? current.turnId;
      if (status === "completed" && read && m.agentId) {
        const reply = appendRoomMessage(room, {
          author: {
            kind: "member", memberId: m.id, profileId: m.profileId, name: m.name,
            provider: m.provider, model: m.model, agentId: m.agentId,
          },
          text: read.text, turnId: read.turnId, deliveryId: d.id,
        });
        current.replyMessageId = reply.id;
        m.lastCapturedSeq = Math.max(m.lastCapturedSeq, read.maxSeq);
        m.seenMessageIds = [...new Set([...m.seenMessageIds, ...current.messageIds, reply.id])];
      }
      m.lastError = error ?? null;
      m.status = status === "completed" ? "idle" : status === "timeout" ? "timeout" : "error";
      if (room.deliveries?.some((x) => x.memberId === m.id && x.status === "queued")) {
        m.status = "running";
      }
    });
    if (pending(updated, d.memberId)?.id === d.id) return;
    this.stopWatching(d);
    if (updated.deliveries?.some((x) => x.memberId === d.memberId && x.status === "queued")) {
      this.pump(paseo, roomId, d.memberId);
    }
  }

  async exportMarkdown(
    paseo: PaseoApi,
    input: { roomId: string; saveToVault?: boolean },
  ): Promise<{ markdown: string; savedPath: string | null }> {
    const room = await this.store.getRoom(input.roomId);
    if (!room) {
      throw new Error(`找不到群聊房间 (${input.roomId})`);
    }
    const markdown = formatRoomAsMarkdown(room);
    if (!input.saveToVault) {
      return { markdown, savedPath: null };
    }

    const ws = await paseo.workspaces.ref(room.workspaceId).refresh();
    const workspaceDir = ws?.workspaceDirectory;
    if (!workspaceDir) {
      throw new Error("无法获取当前 Workspace 的本地目录路径");
    }

    const now = new Date();
    const yyyy = String(now.getFullYear());
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const datePrefix = `${yyyy}-${mm}-${dd}`;
    const monthFolder = `${yyyy}-${mm}`;

    const vaultObserverExportRoot = path.join(workspaceDir, "6. Agent观察室", "对话导出");
    let targetDir: string;
    try {
      const stat = await fs.stat(vaultObserverExportRoot);
      targetDir = stat.isDirectory()
        ? path.join(vaultObserverExportRoot, monthFolder)
        : path.join(workspaceDir, "roundtable-exports");
    } catch {
      targetDir = path.join(workspaceDir, "roundtable-exports");
    }

    await fs.mkdir(targetDir, { recursive: true });
    const safeTitle = sanitizeFileName(room.title || "群聊记录");
    let targetPath = path.join(targetDir, `${datePrefix} ${safeTitle}.md`);
    let suffix = 2;
    while (await fileExists(targetPath)) {
      targetPath = path.join(targetDir, `${datePrefix} ${safeTitle}-${suffix}.md`);
      suffix += 1;
    }

    await fs.writeFile(targetPath, markdown, "utf8");
    return { markdown, savedPath: targetPath };
  }
}

function formatMessageSpeaker(msg: RoomMessage): string {
  if (msg.author.kind === "user") return "用户";
  if (msg.author.kind === "member") return msg.author.name;
  return msg.author.label;
}

function isMissingOrArchivedAgentError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    (msg.includes("agent") && msg.includes("not found")) ||
    msg.includes("unknown agent") ||
    msg.includes("no such agent") ||
    msg.includes("archived")
  );
}

function formatRoomAsMarkdown(room: RoomSnapshot): string {
  const createdDate = room.createdAt.slice(0, 10);
  const participantModels = room.members.map((m) =>
    m.model ? `${m.name} (${m.provider}/${m.model})` : `${m.name} (${m.provider})`,
  );
  const frontmatter = [
    "---",
    `date: ${createdDate}`,
    "author: Paseo Roundtable",
    "participants:",
    ...participantModels.map((p) => `  - "${p.replace(/"/g, '\\"')}"`),
    "tags:",
    "  - Agent",
    "  - 对话记录",
    "  - Roundtable",
    "---",
    "",
    `> [!info] 群聊房间：${room.title}`,
    `> 参与成员：${room.members.map((m) => m.name).join("、") || "无"}`,
    "",
  ].join("\n");

  const turns = room.messages.map((msg, idx) => {
    const num = String(idx + 1).padStart(2, "0");
    const speaker = formatMessageSpeaker(msg);
    const timeStr = formatBeijingTime(msg.createdAt);
    return `# ${num} ${speaker} · ${timeStr}\n\n${msg.text}`;
  });

  return `${frontmatter}${turns.join("\n\n---\n\n")}\n`;
}

function formatBeijingTime(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString("zh-CN", {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return iso;
  }
}

function sanitizeFileName(raw: string): string {
  const cleaned = raw.replace(/[\\/:*?"<>|]/g, "-").replace(/\s+/g, " ").trim();
  return cleaned || "群聊记录";
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function logFailure(error: unknown) {
  console.error("[paseo-roundtable] Delivery failed:", error);
}
