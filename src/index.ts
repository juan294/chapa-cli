import { parseArgs, DEFAULT_SERVER } from "./cli.js";
import { assertTrustedServer, TlsUsageError } from "./trust.js";
import type { CliArgs } from "./cli.js";
import { loadConfig, deleteConfig } from "./config.js";
import { createLogger } from "./logger.js";
import type { Logger } from "./logger.js";
import type { InsightsUpload } from "./shared.js";
import { queueTelemetry, classifyError, EMPTY_TELEMETRY_STATS } from "./telemetry.js";
import type { TelemetryPayload } from "./telemetry.js";
import {
  LINKED_GITHUB_REQUIRED_SCOPES,
  LINKED_GITHUB_TOKEN_HELP_URL,
  linkGitHubAccount,
  readGitHubLinkStatus,
  unlinkGitHubAccount,
} from "./upload.js";
import type { LinkResult, ServerFailure } from "./upload.js";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Injected by tsup at build time; falls back for dev/test
declare const __CLI_VERSION__: string;
const VERSION = typeof __CLI_VERSION__ !== "undefined" ? __CLI_VERSION__ : "0.0.0-dev";

const HELP_TEXT = `chapa-cli v${VERSION}

Link a second GitHub account (for example an EMU work account) to your Chapa badge.

Commands:
  chapa login                          Authenticate with Chapa (opens browser)
  chapa logout                         Clear stored credentials
  chapa merge --emu-handle <emu>       Link a second GitHub account; Chapa collects its activity daily
  chapa unlink                         Remove the linked GitHub account and its stored token
  chapa insights --file <path>         Upload Claude Code insights report

Options:
  --emu-handle <handle>   GitHub handle of the account to link (required for merge)
  --emu-token <token>     GitHub token of that account (or set GITHUB_EMU_TOKEN)
                          Required scopes: repo, read:user, read:org
  --handle <handle>       Override personal handle (auto-detected from login)
  --token <token>         Override auth token (auto-detected from login)
  --file <path>           Path to Claude Code insights HTML file (required for insights)
  --server <url>          Chapa server URL (default: https://chapa.thecreativetoken.com)
  --verbose               Show detailed debug output and timings
  --json                  Output result as JSON (for scripting)
  --version, -v           Show version number
  --help, -h              Show this help message
`;

/** Sentinel error for known CLI error exits (validation failures, expected errors). */
class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliError";
  }
}

type InsightsModule = typeof import("./insights.js");

function loadInsightsModule(): Promise<InsightsModule> {
  return import("./insights.js");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function loadSavedConfig(): ReturnType<typeof loadConfig> {
  try {
    return loadConfig();
  } catch (err) {
    throw new CliError(errorMessage(err));
  }
}

function loadSavedConfigOrThrow(log: Pick<Logger, "error">): ReturnType<typeof loadConfig> {
  try {
    return loadSavedConfig();
  } catch (err) {
    const message = errorMessage(err);
    log.error(`Error: ${message}`);
    throw err;
  }
}

function deleteSavedConfig(): boolean {
  try {
    return deleteConfig();
  } catch (err) {
    throw new CliError(errorMessage(err));
  }
}

function resolveServerUrl(
  log: Pick<Logger, "warn">,
  args: Pick<CliArgs, "serverExplicit" | "server">,
  configServer?: string,
): string {
  // Explicit and default URLs passed preflight. Check a saved one before logging or using it.
  if (args.serverExplicit || configServer === undefined) return args.server;
  assertTrustedServer(configServer);
  if (configServer !== DEFAULT_SERVER) {
    log.warn(
      `Using saved server ${new URL(configServer).origin} from ~/.chapa/credentials.json. Pass --server ${DEFAULT_SERVER} to use production.`,
    );
  }
  return configServer;
}

// ── Command Handlers ──────────────────────────────────────────────────────

async function handleLogin(args: CliArgs): Promise<void> {
  const operationId = randomUUID();
  const startedAt = Date.now();
  let succeeded = false;
  let caught: unknown;

  try {
    const { login } = await import("./login.js");
    await login(args.server, { verbose: args.verbose });
    succeeded = true;
  } catch (err) {
    caught = err;
    if (err instanceof Error) {
      throw new CliError(err.message);
    }
    throw err;
  } finally {
    const totalMs = round(Date.now() - startedAt);
    queueTelemetry(args.server, {
      operationId,
      command: "login",
      stage: succeeded ? "complete" : "auth",
      success: succeeded,
      errorCategory: succeeded ? undefined : classifyError(errorMessage(caught)),
      stats: EMPTY_TELEMETRY_STATS,
      timing: { totalMs, authMs: totalMs },
      cliVersion: VERSION,
    });
  }
}

function handleLogout(): void {
  let removed: boolean;
  try {
    removed = deleteSavedConfig();
  } catch (err) {
    console.error(`Error: ${errorMessage(err)}`);
    throw err;
  }
  if (removed) {
    console.log("Logged out. Credentials removed from ~/.chapa/credentials.json");
  } else {
    console.log("Not logged in (no credentials found).");
  }
}

async function handleInsights(
  args: CliArgs,
  insightsModule: Pick<InsightsModule, "parseInsightsHtml" | "queueRecalculate" | "uploadInsights">,
): Promise<void> {
  const log = createLogger({ verbose: args.verbose, json: args.json });
  log.time("total");

  const config = loadSavedConfigOrThrow(log);
  const serverUrl = resolveServerUrl(log, args, config?.server);
  const handle = args.handle ?? config?.handle;
  const authToken = args.token ?? config?.token;
  const operationId = randomUUID();
  let parseMs = 0;
  let uploadMs = 0;
  let totalMs = 0;
  let telemetryStage: TelemetryPayload["stage"] = "parse";
  let telemetryErrorCategory: TelemetryPayload["errorCategory"] | undefined;
  let insightsSucceeded = false;
  let data: InsightsUpload | undefined;
  let caught: unknown;

  try {
    if (!args.file) {
      log.error("Error: --file is required. Provide the path to your Claude Code insights HTML file.");
      throw new CliError("--file is required");
    }

    if (!handle) {
      log.error("Error: No personal handle found. Run 'chapa login' first, or pass --handle.");
      throw new CliError("No personal handle found");
    }

    if (!authToken) {
      log.error("Error: Not authenticated. Run 'chapa login' first, or pass --token.");
      throw new CliError("Not authenticated");
    }

    const filePath = resolve(args.file);
    let html: string;
    try {
      html = readFileSync(filePath, "utf-8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        log.error(`Error: File not found: ${filePath}`);
      } else {
        log.error(`Error reading file: ${(err as Error).message}`);
      }
      throw new CliError("File read error");
    }

    log.info("Parsing insights report...");
    log.time("parse");
    try {
      data = insightsModule.parseInsightsHtml(html);
    } catch (err) {
      parseMs = log.timeEnd("parse");
      log.error(`Error parsing insights HTML: ${(err as Error).message}`);
      throw new CliError("Insights parse error");
    }
    parseMs = log.timeEnd("parse");

    // Validate minimal viability
    if (data.totalSessions < 1) {
      log.error("Error: Could not extract session data from HTML. Is this a valid Claude Code insights report?");
      throw new CliError("Invalid insights data");
    }

    log.debug(`Parsed: ${data.totalSessions} sessions, ${data.volume.messages} messages, ${data.totalToolCalls} tool calls`);
    log.debug(`Period: ${data.reportPeriod.start} to ${data.reportPeriod.end}`);

    log.info(`Uploading insights to ${serverUrl}...`);
    telemetryStage = "upload";
    log.time("upload");
    const result = await insightsModule.uploadInsights({
      data,
      token: authToken,
      serverUrl,
      logger: log,
    });
    uploadMs = log.timeEnd("upload");

    // Trigger recalculate (non-blocking, fire-and-forget)
    if (result.success) {
      insightsModule.queueRecalculate(serverUrl, authToken);
    }

    totalMs = log.timeEnd("total");

    if (!result.success) {
      telemetryErrorCategory = classifyError(result.error ?? "unknown");
      if (args.json) {
        process.stdout.write(JSON.stringify({
          success: false,
          handle,
          file: filePath,
          error: result.error,
          timing: { parseMs: round(parseMs), uploadMs: round(uploadMs), totalMs: round(totalMs) },
          cliVersion: VERSION,
        }, null, 2) + "\n");
      } else {
        log.error(`Error: ${result.error}`);
      }
      throw new CliError(result.error ?? "Upload failed");
    }

    insightsSucceeded = true;
    telemetryStage = "complete";

    if (args.json) {
      process.stdout.write(JSON.stringify({
        success: true,
        handle,
        file: filePath,
        craftScore: result.craftScore,
        timing: { parseMs: round(parseMs), uploadMs: round(uploadMs), totalMs: round(totalMs) },
        cliVersion: VERSION,
      }, null, 2) + "\n");
    } else {
      const cs = result.craftScore;
      if (cs) {
        log.info(`Craft Score: ${cs.craftScore}/100 (${cs.tier})`);
        log.info(`  Proficiency:    ${cs.dimensions.proficiency}`);
        log.info(`  Effectiveness:  ${cs.dimensions.effectiveness}`);
        log.info(`  Sophistication: ${cs.dimensions.sophistication}`);
        log.info(`Period: ${cs.reportPeriod.start} to ${cs.reportPeriod.end}`);
      }
      log.info(`Success! Insights uploaded for ${handle} (${(totalMs / 1000).toFixed(1)}s)`);
    }
  } catch (err) {
    caught = err;
    if (!telemetryErrorCategory) {
      telemetryErrorCategory = classifyError(errorMessage(err));
    }
    totalMs = totalMs || log.timeEnd("total");
  } finally {
    queueTelemetry(serverUrl, {
      operationId,
      command: "insights",
      stage: telemetryStage,
      targetHandle: handle,
      sourceHandle: handle,
      success: insightsSucceeded,
      errorCategory: insightsSucceeded ? undefined : telemetryErrorCategory,
      stats: {
        ...EMPTY_TELEMETRY_STATS,
        activeDays: data?.volume.days ?? 0,
      },
      timing: {
        totalMs: round(totalMs || log.timeEnd("total")),
        parseMs: round(parseMs),
        uploadMs: round(uploadMs),
      },
      cliVersion: VERSION,
    });
  }

  if (caught) {
    throw caught;
  }
}

/** The command that replaces a revoked, expired or under-scoped token. */
function recoveryCommand(login: string): string {
  return `npx chapa-cli@latest merge --emu-handle ${login} --emu-token <token>`;
}

/** Token setup help for answers about the linked account's token (403, 422).
 * A 409 conflict is about the account, not the token. */
function tokenGuidance(failure: ServerFailure) {
  if (failure.status !== 403 && failure.status !== 422) return undefined;
  return {
    requiredScopes: [...LINKED_GITHUB_REQUIRED_SCOPES],
    ...(failure.missingScopes?.length && { missingScopes: failure.missingScopes }),
    helpUrl: failure.helpUrl ?? LINKED_GITHUB_TOKEN_HELP_URL,
  };
}

/** A rejected or under-scoped token (422) is fixed by re-running merge with a new token. */
function failureRecovery(failure: ServerFailure, emuHandle?: string): string | undefined {
  return failure.status === 422 && emuHandle ? recoveryCommand(emuHandle) : undefined;
}

/** Human-readable lines for a failed link or unlink call. */
function describeServerFailure(failure: ServerFailure, emuHandle?: string): string[] {
  const lines = [`Error: ${failure.message}`];
  if (failure.status === 401 && !failure.message.includes("chapa login")) {
    lines.push("Run 'chapa login' and try again.");
  }
  const guidance = tokenGuidance(failure);
  if (guidance) {
    lines.push(`Token setup: ${guidance.helpUrl}`);
    lines.push(`Required scopes: ${guidance.requiredScopes.join(", ")}`);
    if (guidance.missingScopes) lines.push(`Missing scopes: ${guidance.missingScopes.join(", ")}`);
  }
  const recovery = failureRecovery(failure, emuHandle);
  if (recovery) lines.push(`Then run: ${recovery}`);
  return lines;
}

/**
 * Notes about the linked login's own Chapa profile. A server that predates
 * link-time removal sends no `duplicateProfile`, so only it falls back to the
 * support note.
 */
function duplicateProfileLines(result: Extract<LinkResult, { ok: true }>): string[] {
  switch (result.duplicateProfile) {
    case "removed":
      return [`Removed the duplicate profile ${result.login}. Its badge and share page now show 'Not on Chapa yet'.`];
    case "failed":
      return [`${result.login} has its own Chapa profile and Chapa could not remove it. Run the same command again.`];
    case "retained":
      return [result.duplicateProfileMessage
        ?? `Chapa kept ${result.login}'s own Chapa profile because it could not verify who owns it.`];
    case "retired":
      return [`Your Chapa sign-in changed during the request, so ${result.login}'s own Chapa profile was not removed. Run chapa login, then run the same command again.`];
    case "none":
      return [];
    default:
      return result.alsoRegistered
        ? [`${result.login} also has its own Chapa profile; ask support to remove it to avoid a duplicate.`]
        : [];
  }
}

async function handleMerge(args: CliArgs): Promise<void> {
  const log = createLogger({ verbose: args.verbose, json: args.json });
  log.time("total");

  // Load saved config for handle and token fallback
  const config = loadSavedConfigOrThrow(log);
  const serverUrl = resolveServerUrl(log, args, config?.server);

  const handle = args.handle ?? config?.handle;
  const emuHandle = args.emuHandle;
  const operationId = randomUUID();
  let uploadMs = 0;
  let totalMs = 0;
  let telemetryStage: TelemetryPayload["stage"] = "upload";
  let telemetryErrorCategory: TelemetryPayload["errorCategory"] | undefined;
  let mergeSucceeded = false;
  let caught: unknown;

  if (!emuHandle) {
    log.error("Error: --emu-handle is required.");
    throw new CliError("--emu-handle is required");
  }

  if (!handle) {
    log.error("Error: No personal handle found. Run 'chapa login' first, or pass --handle.");
    throw new CliError("No personal handle found");
  }

  // The linked account's token: flag, then GITHUB_EMU_TOKEN. It goes only
  // into the JSON body of the link request (never config, logs or telemetry).
  const { resolveToken } = await import("./auth.js");
  const emuToken = resolveToken(args.emuToken, "GITHUB_EMU_TOKEN");
  if (!emuToken) {
    log.error("Error: EMU token required. Use --emu-token or set GITHUB_EMU_TOKEN.");
    throw new CliError("EMU token required");
  }

  const authToken = args.token ?? config?.token;
  if (!authToken) {
    log.error("Error: Not authenticated. Run 'chapa login' first, or pass --token.");
    throw new CliError("Not authenticated");
  }

  const server = { serverUrl, authToken, logger: log };

  try {
    log.info(`Linking GitHub account ${emuHandle} on ${serverUrl}...`);
    log.time("upload");
    const result = await linkGitHubAccount({ ...server, login: emuHandle, githubToken: emuToken });
    uploadMs = log.timeEnd("upload");

    if (!result.ok) {
      telemetryErrorCategory = classifyError(`Server returned ${result.status ?? "unknown"}: ${result.message}`);
      totalMs = log.timeEnd("total");
      if (args.json) {
        process.stdout.write(JSON.stringify({
          success: false,
          targetHandle: handle,
          sourceHandle: emuHandle,
          ...(result.status !== undefined && { status: result.status }),
          ...(result.code !== undefined && { code: result.code }),
          error: result.message,
          ...tokenGuidance(result),
          recoveryCommand: failureRecovery(result, emuHandle),
          timing: { uploadMs: round(uploadMs), totalMs: round(totalMs) },
          cliVersion: VERSION,
        }, null, 2) + "\n");
      } else {
        for (const line of describeServerFailure(result, emuHandle)) log.error(line);
      }
      throw new CliError(result.message);
    }

    mergeSucceeded = true;
    telemetryStage = "complete";
    const status = await readGitHubLinkStatus(server);
    if (!status.ok) {
      log.debug(`Link status check failed: ${status.message}`);
    }
    const needsReconnect = status.ok && status.link.linked && status.link.needsReconnect;
    totalMs = log.timeEnd("total");

    if (args.json) {
      process.stdout.write(JSON.stringify({
        success: true,
        targetHandle: handle,
        sourceHandle: result.login,
        linked: true,
        alsoRegistered: result.alsoRegistered,
        duplicateProfile: result.duplicateProfile,
        ...(result.duplicateProfileMessage && { duplicateProfileMessage: result.duplicateProfileMessage }),
        collection: result.collection,
        linkStatus: status.ok ? status.link : null,
        ...(needsReconnect && { recoveryCommand: recoveryCommand(result.login) }),
        timing: { uploadMs: round(uploadMs), totalMs: round(totalMs) },
        cliVersion: VERSION,
      }, null, 2) + "\n");
    } else {
      log.info(
        `Linked ${result.login} to ${result.owner ?? handle}. Chapa will collect ${result.login}'s activity daily; your badge updates after the next collection.`,
      );
      if (result.collection === "deferred") {
        log.info("Collection will start with the next daily run.");
      }
      for (const line of duplicateProfileLines(result)) log.info(line);
      if (needsReconnect) {
        log.warn(`${result.login} needs a new token. Run: ${recoveryCommand(result.login)}`);
      }
    }
  } catch (err) {
    caught = err;
    if (!telemetryErrorCategory) {
      telemetryErrorCategory = classifyError(errorMessage(err));
    }
  } finally {
    queueTelemetry(serverUrl, {
      operationId,
      command: "merge",
      stage: telemetryStage,
      targetHandle: handle,
      sourceHandle: emuHandle,
      success: mergeSucceeded,
      errorCategory: mergeSucceeded ? undefined : telemetryErrorCategory,
      stats: EMPTY_TELEMETRY_STATS,
      // The server's telemetry contract requires fetchMs; merge fetches
      // nothing from GitHub itself any more.
      timing: {
        fetchMs: 0,
        uploadMs: round(uploadMs),
        totalMs: round(totalMs || log.timeEnd("total")),
      },
      cliVersion: VERSION,
    });
  }

  if (caught) {
    throw caught;
  }
}

async function handleUnlink(args: CliArgs): Promise<void> {
  const log = createLogger({ verbose: args.verbose, json: args.json });
  const config = loadSavedConfigOrThrow(log);
  const serverUrl = resolveServerUrl(log, args, config?.server);
  const handle = args.handle ?? config?.handle;

  const authToken = args.token ?? config?.token;
  if (!authToken) {
    log.error("Error: Not authenticated. Run 'chapa login' first, or pass --token.");
    throw new CliError("Not authenticated");
  }

  const result = await unlinkGitHubAccount({ serverUrl, authToken, logger: log });

  if (args.json) {
    process.stdout.write(JSON.stringify(result.ok
      ? { success: true, handle: result.owner ?? handle, linked: false, wasLinked: result.wasLinked, cliVersion: VERSION }
      : {
        success: false,
        handle,
        ...(result.status !== undefined && { status: result.status }),
        ...(result.code !== undefined && { code: result.code }),
        error: result.message,
        cliVersion: VERSION,
      }, null, 2) + "\n");
  }

  if (!result.ok) {
    if (!args.json) {
      for (const line of describeServerFailure(result)) log.error(line);
    }
    throw new CliError(result.message);
  }

  if (!args.json) {
    const owner = result.owner ?? handle;
    log.info(result.wasLinked !== false
      ? `Unlinked the second GitHub account${owner ? ` from ${owner}` : ""}. Chapa removed its token and stopped collecting its activity.`
      : `No second GitHub account was linked${owner ? ` to ${owner}` : ""}.`);
  }
}

// ── Main Dispatcher ───────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.version) {
    console.log(VERSION);
    return;
  }

  if (args.help) {
    console.log(HELP_TEXT);
    return;
  }

  if (args.unknownCommand) {
    console.error(`Error: Unknown command '${args.unknownCommand}'.`);
    console.error("Usage: chapa <login | logout | merge | unlink | insights> [options]");
    console.error("\nRun 'chapa --help' for more information.");
    throw new CliError(`Unknown command '${args.unknownCommand}'`);
  }

  if (args.command && args.command !== "logout") assertTrustedServer(args.server);

  if (args.command === "login") {
    await handleLogin(args);
    return;
  }

  if (args.command === "logout") {
    handleLogout();
    return;
  }

  if (args.command === "insights") {
    await handleInsights(args, await loadInsightsModule());
    return;
  }

  if (args.command === "merge") {
    await handleMerge(args);
    return;
  }

  if (args.command === "unlink") {
    await handleUnlink(args);
    return;
  }

  // Unknown or missing command
  console.error("Usage: chapa <login | logout | merge | unlink | insights> [options]");
  console.error("\nRun 'chapa --help' for more information.");
  throw new CliError("Unknown command");
}

/** Round to 1 decimal place. */
function round(n: number): number {
  return Math.round(n * 10) / 10;
}

// ── Error boundary ────────────────────────────────────────────────────────
main().catch((err: unknown) => {
  // CliError messages are already printed by the handlers above;
  // only print for unexpected errors.
  if (err instanceof TlsUsageError && process.argv.slice(2).includes("--json")) {
    process.stdout.write(JSON.stringify({ success: false, code: "TLS_USAGE", error: err.message, cliVersion: VERSION }) + "\n");
  } else if (!(err instanceof CliError)) {
    console.error(errorMessage(err));
  }
  process.exit(1);
});
