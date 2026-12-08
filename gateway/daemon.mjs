import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client, GatewayIntentBits, Partials } from "discord.js";
import { loadGatewayConfig, watchGatewayConfig } from "./runtime/config.mjs";
import { createCommandHandlers } from "./runtime/commands.mjs";
import { createControlIpc } from "./runtime/control-ipc.mjs";
import { createDiscordRestTransport } from "./runtime/discord-rest.mjs";
import { createInteractionManager } from "./runtime/interactions.mjs";
import { createLifecycle } from "./runtime/lifecycle.mjs";
import { log, safeErrorName, summarizeDiscordError } from "./runtime/logging.mjs";
import { PiRpcSession } from "./runtime/pi-rpc.mjs";
import { createMessageRouter } from "./runtime/router.mjs";
import { createRouteDecider } from "./runtime/route-decider.mjs";
import { createScheduledJobs } from "./runtime/scheduled-jobs.mjs";
import { createScheduledReplyRegistry } from "./runtime/scheduled-replies.mjs";
import { createSessionManager } from "./runtime/sessions.mjs";
import { createChannelSessionRegistry } from "./runtime/channel-sessions.mjs";
import { createThreadRegistry } from "./runtime/threads.mjs";

// This remains the standalone Node entry point used by /discord and restarts.
// Discover the running installation, independent of the workspace or child Pi's extensions.
const extensionRoot = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const { config, paths, piExecutable, piArgs, startReason } = loadGatewayConfig();
const allowedUsers = new Set(config.allowedUserIds);
const allowedChannels = new Set(config.allowedChannelIds);
const discordTransport = createDiscordRestTransport();
const client = new Client({
  rest: discordTransport.options,
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
});
const threads = createThreadRegistry({ threadsPath: paths.threadsPath });
const interactions = createInteractionManager();
// Lazy callbacks break the lifecycle/command dependency without shared mutable state.
const sessions = createSessionManager({
  sessionRoot: paths.sessionRoot,
  createSession: (directory, options = {}) => new PiRpcSession(directory, {
    config, piExecutable, piArgs, interactions, extensionRoot, client, configPath: paths.configPath,
    seed: options.seed, cwd: options.cwd, scheduled: options.scheduled,
    scheduleTool: (request) => scheduledJobs.handleTool(request),
    onWorkspaceChanged: (session) => commands.cancelSession(session),
  }),
  onSessionClosed: (session) => commands.cancelSession(session),
});
let controlIpc;
const lifecycle = createLifecycle({
  client, config, paths,
  daemonPath: fileURLToPath(import.meta.url),
  sessions, interactions,
  closeTransport: discordTransport.close,
  closeCommands: () => commands.close(),
  closeScheduler: () => scheduledJobs.close(),
  closeControlIpc: () => controlIpc?.close(),
  closeConfigWatch: () => configWatch.close(),
});
const configWatch = watchGatewayConfig({
  configPath: paths.configPath, config, allowedUsers, allowedChannels, onReload: lifecycle.recordConfigReload,
});
const channelSessions = createChannelSessionRegistry({
  sessionRoot: paths.sessionRoot, sessions, getSettings: () => config.channelSessions,
});
const scheduledReplies = createScheduledReplyRegistry(paths.sessionRoot);
const scheduledJobs = createScheduledJobs({
  client, configPath: paths.configPath, path: paths.schedulesPath,
  sessions, lifecycle, threads, channelSessions, scheduledReplies,
});
const commands = createCommandHandlers({
  client, config, configPath: paths.configPath,
  allowedUsers, allowedChannels, threads, sessions, lifecycle, reloadConfig: configWatch.reload, scheduledJobs,
});
const routeDecider = createRouteDecider({ config });
const router = createMessageRouter({
  client, config, allowedUsers, allowedChannels, threads, sessions, interactions, lifecycle,
  routeDecider, channelSessions, scheduledReplies,
});

client.on("clientReady", (readyClient) => {
  lifecycle.updateStatus("ready", { botTag: readyClient.user.tag, lastError: undefined });
  log(`Connected as ${readyClient.user.tag}`);
  scheduledJobs.start();
  void commands.registerSlashCommands(readyClient);
  void lifecycle.sendHomeNotification(startReason === "start"
    ? "Discord gateway started and is online."
    : "Discord gateway restarted and is online.");
  // Warm the routing model registry while nobody is waiting on a decision.
  if (config.channelReplies?.mode === "auto") void routeDecider.warm();
});
client.on("shardDisconnect", (event) => {
  lifecycle.updateStatus("disconnected", {
    lastError: `Discord gateway disconnected (code ${Number(event?.code) || "unknown"}); reconnecting if possible.`,
  });
});
client.on("shardResume", () => lifecycle.updateStatus("ready", { lastError: undefined }));
client.on("error", (error) => {
  lifecycle.updateStatus("disconnected", { lastError: summarizeDiscordError(error) });
  log(`Discord client error: ${summarizeDiscordError(error)}`);
});
client.on("messageCreate", (message) => {
  void lifecycle.handleMessage(() => router.handleMessage(message));
});
client.on("interactionCreate", (interaction) => {
  if (interaction.isAutocomplete?.()) {
    void commands.handleAutocomplete(interaction).catch((error) => {
      log(`Discord slash-command autocomplete failed: ${safeErrorName(error)}`);
    });
    return;
  }
  if (interaction.isChatInputCommand?.()) {
    void commands.handleChatInputCommand(interaction).catch((error) => {
      log(`Discord slash command failed: ${safeErrorName(error)}`);
    });
    return;
  }
  const handler = typeof interaction.customId === "string" && interaction.customId.startsWith("picmd:")
    ? commands.handleConversationSettingInteraction
    : interactions.handleInteraction;
  void handler(interaction).catch((error) => {
    log(`Discord UI interaction failed: ${safeErrorName(error)}`);
  });
});

try {
  controlIpc = await createControlIpc({ controlPath: paths.controlPath, scheduledJobs });
} catch (error) {
  log(`Could not start Discord schedule control IPC: ${safeErrorName(error)}`);
}
lifecycle.start();
try {
  await client.login(config.token);
} catch (error) {
  const summary = summarizeDiscordError(error);
  lifecycle.updateStatus("failed", { lastError: summary });
  log(`Discord login failed: ${summary}`);
  await lifecycle.shutdown("login failure", 1);
}
