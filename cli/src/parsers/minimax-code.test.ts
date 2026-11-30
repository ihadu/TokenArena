import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MinimaxCodeParser } from "./minimax-code";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeDbPath(): string {
  const dataDir = makeTempDir("tokenarena-minimax-");
  return join(dataDir, "state.db");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("MinimaxCodeParser", () => {
  it("parses MiniMax token usage and message rows", async () => {
    const dbPath = makeDbPath();
    writeFileSync(dbPath, "", "utf-8");

    const parser = new MinimaxCodeParser({
      dbPath,
      dataDir: "/Users/cheng/.minimax",
      queryRows: async <TRow>(targetDbPath: string, query: string) => {
        expect(targetDbPath).toBe(dbPath);

        if (query.includes("FROM local_runtime_token_usage")) {
          return [
            {
              sessionId: "mvs_alpha",
              model: "minimax/MiniMax-M3.1-Flash",
              timestamp: 1796007950401,
              inputTokens: 1000,
              outputTokens: 100,
              reasoningTokens: 5,
              cacheReadTokens: 200,
              cacheWriteTokens: 50,
            },
            {
              sessionId: "mvs_beta",
              model: "MiniMax-M2.5",
              timestamp: 1796007950401,
              inputTokens: 900,
              outputTokens: 50,
              reasoningTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
          ] as TRow[];
        }

        if (query.includes("FROM local_runtime_sessions")) {
          return [
            {
              sessionId: "mvs_alpha",
              sessionWorkspaceDir:
                "/Users/cheng/.minimax/sessions/mvs_alpha/workspace",
              sessionProjectWorkspaceDir:
                "/Users/cheng/.minimax/sessions/mvs_alpha/workspace",
              projectWorkspaceDir: null,
              projectDisplayName: null,
            },
            {
              sessionId: "mvs_beta",
              sessionWorkspaceDir: "/Users/cheng/workspace/personal/TokenArena",
              sessionProjectWorkspaceDir:
                "/Users/cheng/workspace/personal/TokenArena",
              projectWorkspaceDir: "/Users/cheng/workspace/personal/TokenArena",
              projectDisplayName: null,
            },
          ] as TRow[];
        }

        if (query.includes("FROM local_runtime_message_rows")) {
          return [
            {
              sessionId: "mvs_alpha",
              role: "user",
              createdAtMs: 1796007950339,
            },
            {
              sessionId: "mvs_alpha",
              role: "assistant",
              createdAtMs: 1796007954401,
            },
            {
              sessionId: "mvs_alpha",
              role: "assistant",
              createdAtMs: 1796007956401,
            },
            {
              sessionId: "mvs_beta",
              role: "user",
              createdAtMs: 1796007950339,
            },
            {
              sessionId: "mvs_beta",
              role: "assistant",
              createdAtMs: 1796007952339,
            },
          ] as TRow[];
        }

        return [];
      },
    });

    const result = await parser.parse();

    expect(result.buckets).toHaveLength(2);

    const alphaBucket = result.buckets.find(
      (bucket) => bucket.project === "unknown",
    );
    expect(alphaBucket).toMatchObject({
      source: "minimax-code",
      model: "minimax/MiniMax-M3.1-Flash",
      bucketStart: "2026-11-30T03:00:00.000Z",
      inputTokens: 1050,
      outputTokens: 100,
      reasoningTokens: 5,
      cachedTokens: 200,
      totalTokens: 1355,
    });

    expect(
      result.buckets.find((bucket) => bucket.project === "TokenArena"),
    ).toMatchObject({
      source: "minimax-code",
      model: "MiniMax-M2.5",
      inputTokens: 900,
      outputTokens: 50,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: 950,
    });

    expect(result.sessions).toHaveLength(2);

    const alphaSession = result.sessions.find(
      (session) => session.primaryModel === "minimax/MiniMax-M3.1-Flash",
    );
    expect(alphaSession).toMatchObject({
      source: "minimax-code",
      project: "unknown",
      durationSeconds: 6,
      activeSeconds: 2,
      messageCount: 3,
      userMessageCount: 1,
      inputTokens: 1050,
      outputTokens: 100,
      reasoningTokens: 5,
      cachedTokens: 200,
      totalTokens: 1355,
    });

    const betaSession = result.sessions.find(
      (session) => session.project === "TokenArena",
    );
    expect(betaSession).toMatchObject({
      durationSeconds: 2,
      activeSeconds: 0,
      messageCount: 2,
      userMessageCount: 1,
      totalTokens: 950,
      primaryModel: "MiniMax-M2.5",
    });
  });

  it("prefers the MiniMax project display name", async () => {
    const dbPath = makeDbPath();
    writeFileSync(dbPath, "", "utf-8");

    const parser = new MinimaxCodeParser({
      dbPath,
      dataDir: "/Users/cheng/.minimax",
      queryRows: async <TRow>(_targetDbPath: string, query: string) => {
        if (query.includes("FROM local_runtime_token_usage")) {
          return [
            {
              sessionId: "mvs_gamma",
              model: "MiniMax-M3.1-Flash",
              timestamp: 1796007950401,
              inputTokens: 10,
              outputTokens: 5,
              reasoningTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
          ] as TRow[];
        }

        if (query.includes("FROM local_runtime_sessions")) {
          return [
            {
              sessionId: "mvs_gamma",
              sessionWorkspaceDir:
                "/Users/cheng/.minimax/sessions/mvs_gamma/workspace",
              sessionProjectWorkspaceDir: null,
              projectWorkspaceDir: null,
              projectDisplayName: "Workbench",
            },
          ] as TRow[];
        }

        if (query.includes("FROM local_runtime_message_rows")) {
          return [
            {
              sessionId: "mvs_gamma",
              role: "user",
              createdAtMs: 1796007950339,
            },
            {
              sessionId: "mvs_gamma",
              role: "assistant",
              createdAtMs: 1796007952339,
            },
          ] as TRow[];
        }

        return [];
      },
    });

    const result = await parser.parse();

    expect(result.buckets[0]).toMatchObject({ project: "Workbench" });
    expect(result.sessions[0]).toMatchObject({ project: "Workbench" });
  });

  it("returns buckets when the message rows query fails", async () => {
    const dbPath = makeDbPath();
    writeFileSync(dbPath, "", "utf-8");

    const parser = new MinimaxCodeParser({
      dbPath,
      dataDir: "/Users/cheng/.minimax",
      queryRows: async <TRow>(_targetDbPath: string, query: string) => {
        if (query.includes("FROM local_runtime_token_usage")) {
          return [
            {
              sessionId: "mvs_delta",
              model: "MiniMax-M2.5",
              timestamp: 1796007950401,
              inputTokens: 70,
              outputTokens: 30,
              reasoningTokens: 0,
              cacheReadTokens: 10,
              cacheWriteTokens: 0,
            },
          ] as TRow[];
        }

        if (query.includes("FROM local_runtime_sessions")) {
          return [] as TRow[];
        }

        throw new Error("message rows table missing");
      },
    });

    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "minimax-code",
      project: "unknown",
      inputTokens: 70,
      outputTokens: 30,
      cachedTokens: 10,
      totalTokens: 110,
    });
    expect(result.sessions).toEqual([]);
  });

  it("reports installation from the runtime database", async () => {
    const dbPath = makeDbPath();
    expect(new MinimaxCodeParser({ dbPath }).isInstalled()).toBe(false);

    writeFileSync(dbPath, "", "utf-8");
    expect(new MinimaxCodeParser({ dbPath }).isInstalled()).toBe(true);
  });
});
