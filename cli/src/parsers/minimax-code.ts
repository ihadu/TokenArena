import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { registerParser } from "./registry";
import type { IParser, ToolDefinition } from "./types";

const TOOL_ID = "minimax-code";
const TOOL_NAME = "MiniMax Code";
const DEFAULT_DATA_DIR = join(homedir(), ".minimax");
const DEFAULT_DB_PATH = join(
  DEFAULT_DATA_DIR,
  "v2",
  "sqlite",
  "runtime-state.sqlite",
);
const MAVIS_DATA_DIR = join(homedir(), ".mavis");

const USAGE_QUERY = `SELECT
  session_id AS sessionId,
  model AS model,
  ts AS timestamp,
  input_tokens AS inputTokens,
  output_tokens AS outputTokens,
  reasoning_tokens AS reasoningTokens,
  cache_read_tokens AS cacheReadTokens,
  cache_write_tokens AS cacheWriteTokens
  FROM local_runtime_token_usage
  WHERE input_tokens > 0
    OR output_tokens > 0
    OR reasoning_tokens > 0
    OR cache_read_tokens > 0
    OR cache_write_tokens > 0
  ORDER BY ts`;

const SESSION_PROJECTS_QUERY = `SELECT
  sessions.session_id AS sessionId,
  sessions.workspace_dir AS sessionWorkspaceDir,
  sessions.project_workspace_dir AS sessionProjectWorkspaceDir,
  projects.workspace_dir AS projectWorkspaceDir,
  projects.display_name AS projectDisplayName
  FROM local_runtime_sessions AS sessions
  LEFT JOIN local_runtime_projects AS projects
    ON projects.project_id = sessions.project_id`;

const MESSAGES_QUERY = `SELECT
  session_id AS sessionId,
  role,
  created_at_ms AS createdAtMs
  FROM local_runtime_message_rows
  WHERE role IN ('user', 'assistant')
  ORDER BY created_at_ms`;

interface MinimaxUsageRow {
  sessionId?: unknown;
  model?: unknown;
  timestamp?: unknown;
  inputTokens?: unknown;
  outputTokens?: unknown;
  reasoningTokens?: unknown;
  cacheReadTokens?: unknown;
  cacheWriteTokens?: unknown;
}

interface MinimaxSessionRow {
  sessionId?: unknown;
  sessionWorkspaceDir?: unknown;
  sessionProjectWorkspaceDir?: unknown;
  projectWorkspaceDir?: unknown;
  projectDisplayName?: unknown;
}

interface MinimaxMessageRow {
  sessionId?: unknown;
  role?: unknown;
  createdAtMs?: unknown;
}

type SqliteQueryRows = <TRow>(dbPath: string, query: string) => Promise<TRow[]>;

export interface MinimaxCodeParserOptions {
  dataDir?: string;
  dbPath?: string;
  queryRows?: SqliteQueryRows;
}

function createToolDefinition(dataDir: string): ToolDefinition {
  return {
    id: TOOL_ID,
    name: TOOL_NAME,
    dataDir,
  };
}

function toSafeNumber(value: unknown): number {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) && numberValue > 0 ? numberValue : 0;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseTimestamp(value: unknown): Date | null {
  const numberValue = Number(value);
  if (!Number.isFinite(numberValue)) {
    return null;
  }

  const timestamp = new Date(numberValue);
  return Number.isNaN(timestamp.getTime()) ? null : timestamp;
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function getPathLeaf(value: string): string {
  const normalized = normalizePath(value);
  const leaf = normalized.split("/").filter(Boolean).pop();
  return leaf || "unknown";
}

function isInternalWorkspace(workspaceDir: string, dataDir: string): boolean {
  const workspace = normalizePath(workspaceDir);
  for (const root of [dataDir, MAVIS_DATA_DIR].map(normalizePath)) {
    if (workspace === root || workspace.startsWith(`${root}/`)) {
      return true;
    }
  }

  return false;
}

function resolveProject(row: MinimaxSessionRow, dataDir: string): string {
  const displayName = asString(row.projectDisplayName)?.trim();
  if (displayName) {
    return displayName;
  }

  const workspaceCandidates = [
    row.projectWorkspaceDir,
    row.sessionProjectWorkspaceDir,
    row.sessionWorkspaceDir,
  ];

  for (const candidate of workspaceCandidates) {
    const workspaceDir = asString(candidate);
    if (!workspaceDir || isInternalWorkspace(workspaceDir, dataDir)) {
      continue;
    }

    const leaf = getPathLeaf(workspaceDir);
    if (leaf !== "unknown") {
      return leaf;
    }
  }

  return "unknown";
}

function withSuppressedSqliteWarning<T>(fn: () => Promise<T>): Promise<T> {
  const originalEmitWarning = process.emitWarning;

  process.emitWarning = ((
    warning: string | Error,
    ...args: unknown[]
  ): void => {
    const warningName =
      typeof warning === "string"
        ? typeof args[0] === "string"
          ? args[0]
          : ""
        : warning.name;
    const warningMessage =
      typeof warning === "string" ? warning : warning.message;

    if (
      warningName === "ExperimentalWarning" &&
      warningMessage.includes("SQLite")
    ) {
      return;
    }

    (
      originalEmitWarning as (
        warning: string | Error,
        ...warningArgs: unknown[]
      ) => void
    ).call(process, warning, ...args);
  }) as typeof process.emitWarning;

  return fn().finally(() => {
    process.emitWarning = originalEmitWarning;
  });
}

async function readSqliteRowsWithBuiltin<TRow>(
  dbPath: string,
  query: string,
): Promise<TRow[] | null> {
  try {
    return await withSuppressedSqliteWarning(async () => {
      const sqliteModuleId = "node:sqlite";
      const sqlite = (await import(sqliteModuleId)) as {
        DatabaseSync: new (
          location: string,
        ) => {
          close(): void;
          prepare(sql: string): {
            all(): TRow[];
          };
        };
      };
      const db = new sqlite.DatabaseSync(dbPath);

      try {
        return db.prepare(query).all() as TRow[];
      } finally {
        db.close();
      }
    });
  } catch (err) {
    const error = err as NodeJS.ErrnoException;
    const message = (err as Error).message;
    if (
      error.code === "ERR_UNKNOWN_BUILTIN_MODULE" ||
      message.includes("node:sqlite")
    ) {
      return null;
    }

    throw err;
  }
}

function readSqliteRowsWithCli<TRow>(dbPath: string, query: string): TRow[] {
  const candidates = [
    process.env.TOKEN_ARENA_SQLITE3,
    "sqlite3",
    "sqlite3.exe",
  ].filter((value): value is string => Boolean(value));

  let lastError: Error | null = null;

  for (const command of candidates) {
    try {
      const output = execFileSync(
        command,
        ["-readonly", "-json", dbPath, query],
        {
          encoding: "utf-8",
          maxBuffer: 100 * 1024 * 1024,
          timeout: 30000,
          windowsHide: true,
        },
      ).trim();

      if (!output || output === "[]") {
        return [];
      }

      return JSON.parse(output) as TRow[];
    } catch (err) {
      lastError = err as Error;
      const nodeError = err as NodeJS.ErrnoException & { status?: number };
      if (nodeError.status === 127 || nodeError.message?.includes("ENOENT")) {
        continue;
      }

      throw err;
    }
  }

  throw new Error(
    `sqlite3 CLI not found. Install sqlite3 or set TOKEN_ARENA_SQLITE3 to its full path. Last error: ${lastError?.message || "not found"}`,
  );
}

async function readSqliteRows<TRow>(
  dbPath: string,
  query: string,
): Promise<TRow[]> {
  const builtinRows = await readSqliteRowsWithBuiltin<TRow>(dbPath, query);
  return builtinRows ?? readSqliteRowsWithCli<TRow>(dbPath, query);
}

export class MinimaxCodeParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly dataDir: string;
  private readonly dbPath: string;
  private readonly queryRows: SqliteQueryRows;

  constructor(options: MinimaxCodeParserOptions = {}) {
    this.dataDir = options.dataDir || DEFAULT_DATA_DIR;
    this.dbPath = options.dbPath || DEFAULT_DB_PATH;
    this.queryRows = options.queryRows || readSqliteRows;
    this.tool = createToolDefinition(this.dataDir);
  }

  async parse(): Promise<ParseResult> {
    if (!existsSync(this.dbPath)) {
      return { buckets: [], sessions: [] };
    }

    const projectBySession = await this.loadProjects();
    const usageRows = await this.queryRows<MinimaxUsageRow>(
      this.dbPath,
      USAGE_QUERY,
    );
    const entries: TokenUsageEntry[] = [];

    for (const row of usageRows) {
      const sessionId = asString(row.sessionId);
      const timestamp = parseTimestamp(row.timestamp);
      if (!sessionId || !timestamp) {
        continue;
      }

      // MiniMax reports cache writes separately. TokenArena has no cache-write
      // column, so fold writes into input tokens to keep totals accurate.
      const inputTokens =
        toSafeNumber(row.inputTokens) + toSafeNumber(row.cacheWriteTokens);
      const outputTokens = toSafeNumber(row.outputTokens);
      const reasoningTokens = toSafeNumber(row.reasoningTokens);
      const cachedTokens = toSafeNumber(row.cacheReadTokens);

      if (
        inputTokens === 0 &&
        outputTokens === 0 &&
        reasoningTokens === 0 &&
        cachedTokens === 0
      ) {
        continue;
      }

      entries.push({
        sessionId,
        source: TOOL_ID,
        model: asString(row.model) || "unknown",
        project: projectBySession.get(sessionId) || "unknown",
        timestamp,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cachedTokens,
      });
    }

    let messageRows: MinimaxMessageRow[];
    try {
      messageRows = await this.queryRows<MinimaxMessageRow>(
        this.dbPath,
        MESSAGES_QUERY,
      );
    } catch {
      return {
        buckets: aggregateToBuckets(entries),
        sessions: [],
      };
    }

    const sessionEvents: SessionEvent[] = [];
    for (const row of messageRows) {
      const sessionId = asString(row.sessionId);
      if (!sessionId) continue;

      const role =
        row.role === "user" || row.role === "assistant" ? row.role : null;
      if (!role) continue;

      const timestamp = parseTimestamp(row.createdAtMs);
      if (!timestamp) continue;

      sessionEvents.push({
        sessionId,
        source: TOOL_ID,
        project: projectBySession.get(sessionId) || "unknown",
        timestamp,
        role,
      });
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
    };
  }

  isInstalled(): boolean {
    return existsSync(this.dbPath);
  }

  private async loadProjects(): Promise<Map<string, string>> {
    let sessionRows: MinimaxSessionRow[];
    try {
      sessionRows = await this.queryRows<MinimaxSessionRow>(
        this.dbPath,
        SESSION_PROJECTS_QUERY,
      );
    } catch {
      return new Map();
    }

    const projectBySession = new Map<string, string>();
    for (const row of sessionRows) {
      const sessionId = asString(row.sessionId);
      if (!sessionId) continue;

      projectBySession.set(sessionId, resolveProject(row, this.dataDir));
    }

    return projectBySession;
  }
}

registerParser(new MinimaxCodeParser());
