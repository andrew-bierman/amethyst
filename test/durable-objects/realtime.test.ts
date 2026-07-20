import {
  createExecutionContext,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { DocumentEvent } from "../../src/durable-objects/document-coordinator-do.ts";
import { CONTENT_OUTBOX_KEY, CONTENT_SEQUENCE_KEY } from "../../src/durable-objects/section-do.ts";
import { sectionDoName } from "../../src/durable-objects/section-routing.ts";
import worker from "../../src/index.ts";

function nextFrame(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    socket.addEventListener("message", (event) => resolve(JSON.parse(String(event.data))), { once: true });
  });
}
function closed(socket: WebSocket): Promise<CloseEvent> {
  return new Promise((resolve) => socket.addEventListener("close", resolve, { once: true }));
}

async function connect(docId: string, principalId: string, afterCursor: number): Promise<WebSocket> {
  const response = await env.DOCUMENT_COORDINATOR_DO.getByName(docId).fetch(
    new Request(`https://coordinator/events?afterCursor=${afterCursor}`, {
      headers: { upgrade: "websocket", "x-amethyst-principal-id": principalId },
    }),
  );
  const socket = response.webSocket!;
  socket.accept();
  return socket;
}

describe("document realtime protocol", () => {
  it("denies a coordinator-only partial grant until the registry projection is repaired", async () => {
    const registry = env.REGISTRY_DO.getByName("global");
    const owner = `projection-owner-${crypto.randomUUID()}`;
    const principalId = `projection-agent-${crypto.randomUUID()}`;
    const credential = await registry.mintApiKey(principalId, "test", "projection guard");
    if (!credential.ok || !credential.apiKey) throw new Error("credential setup failed");
    const docId = `projection-doc-${crypto.randomUUID()}`;
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
    await coordinator.initializeDocument("Projection", owner);
    await coordinator.addCollaborator(principalId, owner, "editor");
    await registry.registerDocument(docId, "Projection", owner);
    const request = () =>
      worker.fetch(
        new Request(`https://worker.example/api/v1/documents/${docId}/events/stream?afterCursor=0`, {
          headers: {
            upgrade: "websocket",
            authorization: `Bearer ${credential.apiKey}`,
            "x-amethyst-agent-id": principalId,
          },
        }),
        env,
        createExecutionContext(),
      );
    expect((await request()).status).toBe(404);
    await registry.addCollaborator(docId, principalId);
    const repaired = await request();
    expect(repaired.status).toBe(101);
    repaired.webSocket!.accept();
    repaired.webSocket!.close();
  });

  it("reconciles a persisted content publication after a crash and deduplicates retries", async () => {
    const docId = `outbox-${crypto.randomUUID()}`;
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
    await coordinator.initializeDocument("Outbox", "owner");
    const section = await coordinator.createSection("Body", undefined, "owner");
    const sectionStub = env.SECTION_DO.getByName(sectionDoName(docId, section.sectionId));
    const snapshot = await sectionStub.readMarkdown();
    const pending = {
      sequence: 1,
      docId,
      sectionId: section.sectionId,
      actorId: "owner",
      baseVersion: snapshot.baseVersion,
    };
    await runInDurableObject(sectionStub, async (_instance, state) => {
      await state.storage.put(CONTENT_OUTBOX_KEY, [pending]);
      await state.storage.put(CONTENT_SEQUENCE_KEY, 1);
      await state.storage.setAlarm(Date.now());
    });

    await evictDurableObject(sectionStub);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    expect(await runDurableObjectAlarm(sectionStub)).toBe(true);
    expect(info).toHaveBeenCalledWith({
      schemaVersion: 1,
      event: "reconciliation.lifecycle",
      component: "section_content_publication",
      outcome: "delivered",
      attempts: 0,
    });
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/owner|outbox-|sectionId|docId|baseVersion/i);
    info.mockRestore();
    await coordinator.publishSectionContentEvent(pending);
    const replay = await coordinator.readDocumentEvents(0, "owner");
    if (replay.status !== "events") throw new Error("expected replay");
    const updates = replay.events.filter((event) => event.operation === "section_updated");
    expect(updates).toHaveLength(1);
    expect(updates[0]).not.toHaveProperty("markdown");
  });

  it("acknowledges a late content publication after section deletion without emitting it", async () => {
    const docId = `deleted-outbox-${crypto.randomUUID()}`;
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
    await coordinator.initializeDocument("Deleted outbox", "owner");
    const section = await coordinator.createSection("Body", undefined, "owner");
    await coordinator.deleteSection(section.sectionId, "owner");
    const before = await coordinator.readDocumentEvents(0, "owner");
    if (before.status !== "events") throw new Error("expected replay");
    await coordinator.publishSectionContentEvent({
      sequence: 1,
      docId,
      sectionId: section.sectionId,
      actorId: "owner",
      baseVersion: "opaque",
    });
    const after = await coordinator.readDocumentEvents(before.nextCursor, "owner");
    expect(after).toEqual({ status: "events", events: [], nextCursor: before.nextCursor });
  });
  it("authenticates before resource routing on the public upgrade path", async () => {
    const unknown = `unknown-${crypto.randomUUID()}`;
    const unauthorized = await worker.fetch(
      new Request(`https://worker.example/api/v1/documents/${unknown}/events/stream?afterCursor=0`, {
        headers: { upgrade: "websocket" },
      }),
      env,
      createExecutionContext(),
    );
    expect(unauthorized.status).toBe(401);
    expect(await env.REGISTRY_DO.getByName("global").hasDocument(unknown)).toBe(false);

    const principalId = `public-${crypto.randomUUID()}`;
    const credential = await env.REGISTRY_DO.getByName("global").mintApiKey(principalId, "test", "realtime");
    if (!credential.ok || !credential.apiKey) throw new Error("credential setup failed");
    const docId = `public-doc-${crypto.randomUUID()}`;
    await env.DOCUMENT_COORDINATOR_DO.getByName(docId).initializeDocument("Public", principalId);
    await env.REGISTRY_DO.getByName("global").registerDocument(docId, "Public", principalId);
    const response = await worker.fetch(
      new Request(`https://worker.example/api/v1/documents/${docId}/events/stream?afterCursor=0`, {
        headers: {
          upgrade: "websocket",
          authorization: `Bearer ${credential.apiKey}`,
          "x-amethyst-agent-id": principalId,
        },
      }),
      env,
      createExecutionContext(),
    );
    expect(response.status).toBe(101);
    response.webSocket!.accept();
    response.webSocket!.close();
  });

  it("orders metadata-only events for two clients and replays after a cursor", async () => {
    const docId = `realtime-${crypto.randomUUID()}`;
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
    await coordinator.initializeDocument("Realtime", "owner");
    await coordinator.addCollaborator("editor", "owner", "editor");
    const baseline = await coordinator.readDocumentEvents(0, "owner");
    if (baseline.status !== "events") throw new Error("event setup failed");
    const first = await connect(docId, "owner", baseline.nextCursor);
    const second = await connect(docId, "editor", baseline.nextCursor);

    const firstPending = nextFrame(first);
    const secondPending = nextFrame(second);
    const section = await coordinator.createSection("Plan", undefined, "owner");
    const [firstFrame, secondFrame] = await Promise.all([firstPending, secondPending]);
    expect(firstFrame).toEqual(secondFrame);
    expect(firstFrame).toMatchObject({
      type: "event",
      event: { type: "structure", operation: "section_created", sectionId: section.sectionId },
    });
    expect(JSON.stringify(firstFrame)).not.toContain("markdown");
    const event = firstFrame.event as DocumentEvent;
    first.send(JSON.stringify({ type: "ack", cursor: event.cursor }));
    second.send(JSON.stringify({ type: "ack", cursor: event.cursor }));

    await coordinator.claimSection(section.sectionId, "editor");
    const replay = await connect(docId, "owner", event.cursor);
    expect(await nextFrame(replay)).toMatchObject({
      type: "event",
      event: { cursor: event.cursor + 1, type: "claim", operation: "claim_acquired" },
    });
    first.close();
    second.close();
    replay.close();
  });

  it("returns an explicit gap outside bounded retention", async () => {
    const docId = `gap-${crypto.randomUUID()}`;
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
    await coordinator.initializeDocument("Gap", "owner");
    const section = await coordinator.createSection("Plan", undefined, "owner");
    for (let index = 0; index < 130; index += 1) {
      await coordinator.claimSection(section.sectionId, "owner");
      await coordinator.releaseSection(section.sectionId, "owner");
    }
    expect(await coordinator.readDocumentEvents(0, "owner")).toMatchObject({
      status: "gap",
      action: "resync_document",
    });
    const socket = await connect(docId, "owner", 0);
    expect(await nextFrame(socket)).toMatchObject({ type: "gap", action: "resync_document" });
  });

  it("closes invalid ACKs and removed collaborators deterministically", async () => {
    const docId = `close-${crypto.randomUUID()}`;
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
    await coordinator.initializeDocument("Close", "owner");
    await coordinator.addCollaborator("editor", "owner", "viewer");
    const baseline = await coordinator.readDocumentEvents(0, "owner");
    if (baseline.status !== "events") throw new Error("event setup failed");
    const invalid = await connect(docId, "editor", baseline.nextCursor);
    const invalidClosed = closed(invalid);
    invalid.send(JSON.stringify({ type: "ack", cursor: baseline.nextCursor + 100 }));
    expect((await invalidClosed).code).toBe(4002);

    const revoked = await connect(docId, "editor", baseline.nextCursor);
    const revokedFrame = nextFrame(revoked);
    const revokedClosed = closed(revoked);
    await coordinator.removeCollaborator("editor", "owner");
    expect(await revokedFrame).toMatchObject({ type: "close", reason: "access_revoked" });
    expect((await revokedClosed).code).toBe(4003);
  });

  it("closes a slow consumer with an explicit resync action and emits no phantom release", async () => {
    const docId = `slow-${crypto.randomUUID()}`;
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
    await coordinator.initializeDocument("Slow", "owner");
    const section = await coordinator.createSection("Plan", undefined, "owner");
    const baseline = await coordinator.readDocumentEvents(0, "owner");
    if (baseline.status !== "events") throw new Error("event setup failed");
    await coordinator.releaseSection(section.sectionId, "owner");
    expect(await coordinator.readDocumentEvents(baseline.nextCursor, "owner")).toEqual({
      status: "events",
      events: [],
      nextCursor: baseline.nextCursor,
    });
    const socket = await connect(docId, "owner", baseline.nextCursor);
    const closedFrame = new Promise<Record<string, unknown>>((resolve) => {
      socket.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
        if (frame.type === "close") resolve(frame);
      });
    });
    const closeEvent = closed(socket);
    for (let index = 0; index < 33; index += 1) {
      await coordinator.claimSection(section.sectionId, "owner");
      await coordinator.releaseSection(section.sectionId, "owner");
    }
    expect(await closedFrame).toMatchObject({
      type: "close",
      reason: "slow_consumer",
      action: "resync_document",
    });
    expect((await closeEvent).code).toBe(4009);
  });

  it("expires connections and honors the emergency realtime switch through alarms", async () => {
    const docId = `expiry-${crypto.randomUUID()}`;
    const coordinator = env.DOCUMENT_COORDINATOR_DO.getByName(docId);
    await coordinator.initializeDocument("Expiry", "owner");
    const socket = await connect(docId, "owner", 0);
    await runInDurableObject(coordinator, async (instance) => {
      const context = (instance as unknown as { ctx: DurableObjectState }).ctx;
      for (const server of context.getWebSockets()) {
        const attachment = server.deserializeAttachment() as { expiresAt: number };
        attachment.expiresAt = 0;
        server.serializeAttachment(attachment);
      }
    });
    const expired = closed(socket);
    await runDurableObjectAlarm(coordinator);
    expect((await expired).code).toBe(4001);

    const killed = await connect(docId, "owner", 0);
    const killedClose = closed(killed);
    const original = env.REALTIME_ENABLED;
    try {
      env.REALTIME_ENABLED = "false";
      await runDurableObjectAlarm(coordinator);
      expect((await killedClose).code).toBe(4010);
    } finally {
      env.REALTIME_ENABLED = original;
    }
  });

  it("forces closure when an API credential rotates or is revoked", async () => {
    const principalId = `credential-${crypto.randomUUID()}`;
    const docId = `credential-doc-${crypto.randomUUID()}`;
    const registry = env.REGISTRY_DO.getByName("global");
    await registry.mintApiKey(principalId, "test", "setup");
    await env.DOCUMENT_COORDINATOR_DO.getByName(docId).initializeDocument("Credential", principalId);
    await registry.registerDocument(docId, "Credential", principalId);
    const rotatedSocket = await connect(docId, principalId, 0);
    const rotatedFrame = nextFrame(rotatedSocket);
    const rotatedClose = closed(rotatedSocket);
    expect((await registry.rotateApiKey(principalId, "test", "rotate")).ok).toBe(true);
    expect(await rotatedFrame).toMatchObject({ type: "close", reason: "credential_rotated" });
    expect((await rotatedClose).code).toBe(4003);

    const revokedSocket = await connect(docId, principalId, 0);
    const revokedFrame = nextFrame(revokedSocket);
    const revokedClose = closed(revokedSocket);
    expect((await registry.revokeApiKey(principalId, "test", "revoke")).ok).toBe(true);
    expect(await revokedFrame).toMatchObject({ type: "close", reason: "credential_revoked" });
    expect((await revokedClose).code).toBe(4003);
  });
});
