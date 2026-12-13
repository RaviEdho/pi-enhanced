import { randomUUID } from "node:crypto";
import { PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { buildCommitCardPayload, buildConversationSettingPayload } from "./components.mjs";
import { readGatewayConfig } from "./config.mjs";
import { replyEphemeral } from "./interactions.mjs";
import { discordOptionLabel, splitMessage, startTyping } from "./messages.mjs";
import { log, safeErrorName, summarizeDiscordError } from "./logging.mjs";
import { writePrivateJson } from "./persistence.mjs";
import { getThreadSessionKey } from "./threads.mjs";

const UI_DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MODEL_SESSION_KEY = "gateway:default-model-catalog";
const BLOCKED_GATEWAY_PROVIDERS = new Set(["google-antigravity"]);

function isAllowedGatewayModel(model) {
  return Boolean(model && typeof model.provider === "string" && !BLOCKED_GATEWAY_PROVIDERS.has(model.provider));
}

function buildScheduleCommand() {
  return new SlashCommandBuilder().setName("schedule").setDescription("Manage scheduled reminders, Pi agent jobs, and shell commands in this conversation")
    .addSubcommand((sub) => sub.setName("create").setDescription("Schedule a reminder, a fresh Pi agent run, or a shell command")
      .addStringOption((opt) => opt.setName("kind").setDescription("Reminder, unattended Pi task, or shell command (no model)").setRequired(true)
        .addChoices({ name: "Reminder", value: "reminder" }, { name: "Agent", value: "agent" }, { name: "Shell", value: "shell" }))
      .addStringOption((opt) => opt.setName("when").setDescription("in 10m, tomorrow 05:00, ISO timestamp, every 1h, or five-field cron").setRequired(true).setMaxLength(120))
      .addStringOption((opt) => opt.setName("text").setDescription("Reminder text, self-contained agent instructions, or a shell command").setRequired(true).setMaxLength(1800))
      .addStringOption((opt) => opt.setName("timezone").setDescription("Override the gateway timezone for a local time or cron").setMaxLength(80))
      .addStringOption((opt) => opt.setName("delivery").setDescription("default (home if set), here, home, dm, or an allowed channel ID").setMaxLength(20)))
    .addSubcommand((sub) => sub.setName("list").setDescription("Privately list your jobs and recent outcomes in this conversation")
      .addIntegerOption((opt) => opt.setName("page").setDescription("Page number").setMinValue(1).setMaxValue(50)))
    .addSubcommand((sub) => sub.setName("cancel").setDescription("Cancel future runs of a job you own in this conversation")
      .addStringOption((opt) => opt.setName("id").setDescription("Job ID from /schedule list").setRequired(true).setMinLength(36).setMaxLength(36)));
}

export function createCommandHandlers({ client, config, configPath, allowedUsers, allowedChannels, threads, sessions, lifecycle, reloadConfig, scheduledJobs }) {
  const pendingDiscordCommands = new Map();

  async function registerSlashCommands(readyClient) {
    try {
      const commands = [
        new SlashCommandBuilder()
          .setName("usage")
          .setDescription("Privately view provider quotas across configured accounts"),
        new SlashCommandBuilder()
          .setName("sethome")
          .setDescription("Set the home channel for gateway notifications to this channel"),
        new SlashCommandBuilder()
          .setName("model")
          .setDescription("Choose the conversation model or the default for new conversations")
          .addStringOption((option) => option
            .setName("model")
            .setDescription("Search available models, or leave blank to open the picker")
            .setRequired(false)
            .setAutocomplete(true)),
        new SlashCommandBuilder()
          .setName("steer")
          .setDescription("Send an instruction to the active agent instead of waiting in the message queue")
          .addStringOption((option) => option
            .setName("message")
            .setDescription("Instruction to apply before the agent's next model call")
            .setRequired(true)
            .setMinLength(1)),
        new SlashCommandBuilder()
          .setName("stop")
          .setDescription("Force stop the running agent in this conversation"),
        new SlashCommandBuilder()
          .setName("commit")
          .setDescription("Review and commit changes in this conversation's working directory")
          .addStringOption((option) => option
            .setName("args")
            .setDescription("Optional instruction or flags, e.g. fix login timeout, -u, -s, or -m")
            .setRequired(false)),
        new SlashCommandBuilder()
          .setName("git")
          .setDescription("Summarize changes, review commits, or unstage changes")
          .addSubcommand((sub) => sub
            .setName("summary")
            .setDescription("Summarize changes with selectable commit topics")
            .addStringOption((option) => option
              .setName("scope")
              .setDescription("Changes to inspect; leave blank to choose automatically")
              .addChoices({ name: "Staged", value: "staged" }, { name: "Unstaged and untracked", value: "unstaged" })))
          .addSubcommand((sub) => sub
            .setName("commit")
            .setDescription("Review and commit selected changes")
            .addStringOption((option) => option
              .setName("args")
              .setDescription("Optional instruction or flags, e.g. model failure fallback")))
          .addSubcommand((sub) => sub
            .setName("unstage")
            .setDescription("Unstage all changes without changing working-tree files")),
        new SlashCommandBuilder()
          .setName("thinking")
          .setDescription("Choose the thinking level for this Discord conversation")
          .addStringOption((option) => option
            .setName("level")
            .setDescription("Search available thinking levels")
            .setRequired(true)
            .setAutocomplete(true)),
      ];
      if (scheduledJobs) commands.push(buildScheduleCommand());
      const definitions = commands.map((command) => command.toJSON());
      await readyClient.application?.commands.set(definitions);

      // Keep these as global commands only; registering both scopes makes Discord
      // display duplicate entries. Remove guild-scoped copies created by older versions,
      // while preserving any unrelated commands registered directly in those guilds.
      const gatewayCommandNames = new Set(["sethome", "model", "thinking", "reasoning", "commit", "git", "stop", "steer", "usage", "schedule"]);
      for (const guild of readyClient.guilds.cache.values()) {
        try {
          const guildCommands = await guild.commands.fetch();
          await Promise.all(
            guildCommands
              .filter((command) => gatewayCommandNames.has(command.name))
              .map((command) => command.delete()),
          );
        } catch (error) {
          log(`Failed to remove duplicate guild slash commands in ${guild.id}: ${summarizeDiscordError(error)}`);
        }
      }
      log("Discord slash commands registered globally; duplicate guild-scoped commands cleaned up.");
    } catch (error) {
      log(`Failed to register slash commands: ${summarizeDiscordError(error)}`);
    }
  }

  async function handleAutocomplete(interaction) {
    const setting = interaction.commandName === "model" || interaction.commandName === "thinking"
      ? interaction.commandName
      : undefined;
    if (!setting) return;

    const respond = async (choices) => {
      try {
        await interaction.respond(choices);
      } catch {
        // Discord autocomplete interactions expire quickly; stale replies are best-effort.
      }
    };

    if (lifecycle.isStopping() || (!allowedUsers.has("*") && !allowedUsers.has(interaction.user?.id))) {
      await respond([]);
      return;
    }
    const defaultModel = setting === "model" && isDefaultModelChannel(interaction);
    const sessionKey = defaultModel ? DEFAULT_MODEL_SESSION_KEY : getConversationSessionKey(interaction);
    if (!sessionKey) {
      await respond([]);
      return;
    }

    try {
      const expectedOption = setting === "model" ? "model" : "level";
      const focused = interaction.options.getFocused(true);
      if (focused.name !== expectedOption) {
        await respond([]);
        return;
      }
      const session = defaultModel ? await sessions.get(sessionKey) : sessions.peek(sessionKey);
      if (!session || session.closed) {
        await respond([]);
        return;
      }

      const response = await session.request(
        setting === "model" ? "get_available_models" : "get_available_thinking_levels",
        {},
        2000,
      );
      if (!response.success) {
        await respond([]);
        return;
      }
      const query = typeof focused.value === "string" ? focused.value : "";
      const options = setting === "model"
        ? buildModelAutocompleteChoices(response.data?.models, query)
        : buildThinkingAutocompleteChoices(response.data?.levels, query);
      await respond(options);
    } catch (error) {
      log(`Discord /${setting} autocomplete failed: ${safeErrorName(error)}`);
      await respond([]);
    }
  }

  async function handleChatInputCommand(interaction) {
    if (interaction.commandName === "schedule" && scheduledJobs) {
      await lifecycle.trackTask(scheduledJobs.handleCommand(interaction));
      return;
    }
    if (interaction.commandName === "usage") {
      await lifecycle.trackTask(handleUsageCommand(interaction));
      return;
    }
    if (interaction.commandName === "steer") {
      await lifecycle.trackTask(handleSteerCommand(interaction));
      return;
    }
    if (interaction.commandName === "stop") {
      await lifecycle.trackTask(handleStopCommand(interaction));
      return;
    }
    if (interaction.commandName === "commit") {
      await lifecycle.trackTask(handleCommitCommand(interaction));
      return;
    }
    if (interaction.commandName === "git") {
      const subcommand = interaction.options.getSubcommand();
      if (!["summary", "commit", "unstage"].includes(subcommand)) {
        await replyEphemeral(interaction, "Supported Git operations: summary, commit, and unstage.");
        return;
      }
      const args = subcommand === "summary"
        ? interaction.options.getString("scope") || ""
        : subcommand === "commit" ? interaction.options.getString("args")?.trim() || "" : "";
      await lifecycle.trackTask(handleCommitCommand(interaction, {
        command: "git", args: `${subcommand}${args ? ` ${args}` : ""}`, summary: subcommand === "summary",
      }));
      return;
    }
    if (interaction.commandName === "model" || interaction.commandName === "thinking") {
      await handleConversationSettingCommand(interaction, interaction.commandName);
      return;
    }
    if (interaction.commandName !== "sethome") return;

    if (!allowedUsers.has("*") && !allowedUsers.has(interaction.user?.id)) {
      await replyEphemeral(interaction, "You are not authorized to configure this bot.");
      return;
    }

    if (!interaction.guildId) {
      await replyEphemeral(interaction, "The home channel must be a server text channel. Please run this command in a server channel.");
      return;
    }

    let targetChannel = interaction.channel;
    let targetChannelId = interaction.channelId;
    let isThread = false;

    if (targetChannel?.isThread?.()) {
      isThread = true;
      targetChannelId = targetChannel.parentId;
      targetChannel = targetChannel.parent || (targetChannelId ? await client.channels.fetch(targetChannelId).catch(() => null) : null);
    }

    if (!targetChannel || !targetChannelId) {
      await replyEphemeral(interaction, "Could not determine the target channel.");
      return;
    }

    if (!targetChannel.isTextBased?.() || typeof targetChannel.send !== "function") {
      await replyEphemeral(interaction, "The home channel must be a text-based server channel where the bot can send messages.");
      return;
    }

    const me = interaction.guild?.members?.me || (await interaction.guild?.members?.fetchMe().catch(() => null));
    if (me) {
      const permissions = targetChannel.permissionsFor?.(me);
      if (permissions && (!permissions.has(PermissionFlagsBits.ViewChannel) || !permissions.has(PermissionFlagsBits.SendMessages))) {
        await replyEphemeral(
          interaction,
          `I don't have permission to view or send messages in <#${targetChannelId}>. Please ensure the bot has View Channel and Send Messages permissions.`
        );
        return;
      }
    }

    let latestConfig;
    try {
      latestConfig = readGatewayConfig(configPath);
    } catch {
      await replyEphemeral(interaction, "The saved gateway configuration is invalid or unavailable.");
      return;
    }
    if (!latestConfig.allowedUserIds.includes("*") && !latestConfig.allowedUserIds.includes(interaction.user?.id)) {
      await replyEphemeral(interaction, "You are not authorized to configure this bot.");
      return;
    }
    if (targetChannelId === latestConfig.homeChannelId) {
      const text = isThread
        ? `<#${targetChannelId}> (parent channel of this thread) is already configured as the home channel.`
        : `<#${targetChannelId}> is already configured as the home channel.`;
      try {
        await interaction.reply({ content: text, allowedMentions: { parse: [] } });
      } catch {
        // Best-effort response.
      }
      return;
    }

    latestConfig.homeChannelId = targetChannelId;
    latestConfig.configuredAt = new Date().toISOString();
    if (!latestConfig.allowedChannelIds.includes("*") && !latestConfig.allowedChannelIds.includes(targetChannelId)) {
      latestConfig.allowedChannelIds.push(targetChannelId);
    }
    writePrivateJson(configPath, latestConfig);
    if (!reloadConfig()) {
      await replyEphemeral(interaction, "The home channel was saved, but the gateway could not apply the settings. Check the gateway logs.");
      return;
    }
    log(`Home channel set to ${targetChannelId} by ${interaction.user?.tag || interaction.user?.id}`);

    const confirmationText = isThread
      ? `Home channel set to <#${targetChannelId}> (parent channel of this thread).`
      : `Home channel set to <#${targetChannelId}>.`;

    try {
      await interaction.reply({ content: confirmationText, allowedMentions: { parse: [] } });
    } catch (replyError) {
      log(`Failed to reply to /sethome command: ${safeErrorName(replyError)}`);
    }
  }

  async function handleUsageCommand(interaction) {
    if (lifecycle.isStopping()) {
      await replyEphemeral(interaction, "The Discord gateway is restarting or stopping. Please try again when it is back online.");
      return;
    }
    if (!allowedUsers.has("*") && !allowedUsers.has(interaction.user?.id)) {
      await replyEphemeral(interaction, "You are not authorized to use this bot.");
      return;
    }
    let sessionKey = getConversationSessionKey(interaction);
    let withoutSession = false;
    if (!sessionKey && interaction.guildId != null && config.allowServerMessages !== false && interaction.channelId) {
      const channel = interaction.channel;
      const allowedId = channel?.isThread?.() ? channel.parentId : interaction.channelId;
      if (allowedId && (allowedChannels.has("*") || allowedChannels.has(allowedId))) {
        sessionKey = "usage:global";
        withoutSession = true;
      }
    }
    if (!sessionKey) {
      await replyEphemeral(interaction, "Use this command in an allowed channel or direct message.");
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    try {
      await sessions.enqueue(sessionKey, async () => {
        const session = await sessions.get(sessionKey);
        const available = await session.request("get_commands");
        if (!available.success || !available.data?.commands?.some((command) => command.name === "discord-usage" && command.source === "extension")) {
          await interaction.editReply("The usage extension is not loaded in this Pi session. Enable pi-enhanced and restart the gateway.");
          return;
        }
        const privateNotifications = [];
        await session.promptAndWait(withoutSession ? "/discord-usage no-session" : "/discord-usage", {
          workflow: "usage", privateNotifications,
          channelId: interaction.channelId, userId: interaction.user.id,
        }, [], { extensionCommand: true });
        const text = privateNotifications.join("\n") || "Could not retrieve the usage report.";
        const chunks = splitMessage(text);
        for (const [index, chunk] of chunks.entries()) {
          const payload = { content: `\`\`\`\n${chunk.replaceAll("\`\`\`", "\`\`\u200b\`")}\n\`\`\``, allowedMentions: { parse: [] } };
          if (index === 0) await interaction.editReply(payload);
          else await interaction.followUp({ ...payload, ephemeral: true });
        }
      });
    } catch (error) {
      log(`Discord /usage failed: ${safeErrorName(error)}`);
      await interaction.editReply("Could not load the usage report. Please try again.").catch(() => undefined);
    }
  }

  async function handleSteerCommand(interaction) {
    if (lifecycle.isStopping()) {
      await replyEphemeral(interaction, "The Discord gateway is restarting or stopping. Please try again when it is back online.");
      return;
    }
    if (!allowedUsers.has("*") && !allowedUsers.has(interaction.user?.id)) {
      await replyEphemeral(interaction, "You are not authorized to control this bot.");
      return;
    }
    const sessionKey = getConversationSessionKey(interaction);
    if (!sessionKey) {
      await replyEphemeral(interaction, "Use this command in a direct message or an active gateway conversation thread.");
      return;
    }
    const message = interaction.options?.getString("message")?.trim();
    if (!message) {
      await replyEphemeral(interaction, "Provide a non-empty steering message.");
      return;
    }

    await interaction.deferReply({ ephemeral: true });
    try {
      // Do not enqueue behind the run being steered or open an idle session.
      // Keep the run's interaction/UI owner unchanged, even in shared threads.
      const session = sessions.peek(sessionKey);
      // A different participant can steer this shared run. Never let their
      // instructions borrow the initiating participant's history permissions.
      const owner = session?.running && session.interaction?.userId !== interaction.user.id ? session.interaction : undefined;
      const previousScope = owner?.historyScope;
      // A unique invalid scope lets a rejected steer restore authority only if
      // no other steer or lifecycle transition has changed it in the meantime.
      const revokedScope = owner ? { kind: "revoked" } : undefined;
      if (owner) owner.historyScope = revokedScope;
      const restoreScope = () => {
        if (owner && session.running && session.interaction === owner && owner.historyScope === revokedScope) owner.historyScope = previousScope;
      };
      const conversationLabel = interaction.guildId == null
        ? `DM with ${interaction.user.username}`
        : `Discord thread ${interaction.channelId}`;
      const prompt = `Discord message from ${interaction.user.username} (user ID ${interaction.user.id}) in ${conversationLabel}:\n\n${message}`;
      const result = await session?.steer(prompt);
      if (!result) {
        restoreScope();
        await interaction.editReply("There is no active agent run to steer. Send a normal message to start one; /commit workflows and workspace handoffs cannot be steered.");
        return;
      }
      if (!result.success) {
        restoreScope();
        throw new Error("Pi rejected the steering message");
      }
      await interaction.editReply(result.data?.disposition === "handled"
        ? "The steering message was handled by Pi."
        : "Steering message sent to the active run. Pi will apply it after the current turn's tool calls, before its next model call.");
    } catch (error) {
      log(`Discord /steer failed: ${safeErrorName(error)}`);
      await interaction.editReply("Could not confirm the steering message. Check the conversation and gateway logs before retrying.").catch(() => undefined);
    }
  }

  async function handleStopCommand(interaction) {
    if (!allowedUsers.has("*") && !allowedUsers.has(interaction.user?.id)) {
      await replyEphemeral(interaction, "You are not authorized to control this bot.");
      return;
    }
    const sessionKey = getConversationSessionKey(interaction);
    if (!sessionKey) {
      await replyEphemeral(interaction, "Use this command in a direct message or an active gateway conversation thread.");
      return;
    }

    // Never enqueue cancellation behind the work it must interrupt. Keep /stop
    // available during a restart drain so a stuck run cannot block the restart.
    await interaction.deferReply({ ephemeral: true });
    try {
      const stopped = await sessions.stopRunning(sessionKey);
      await interaction.editReply(stopped
        ? "Stopped the running agent in this conversation."
        : "There is no agent running in this conversation.");
    } catch (error) {
      log(`Discord /stop failed: ${safeErrorName(error)}`);
      await interaction.editReply("Could not stop the agent. Check the gateway logs before retrying.").catch(() => undefined);
    }
  }

  async function handleCommitCommand(interaction, { command = "commit", args = interaction.options?.getString("args")?.trim() || "", summary = false } = {}) {
    const unstage = command === "git" && args === "unstage";
    const workflowLabel = unstage ? "Unstage" : summary ? "Git summary and commit" : "Commit";
    const workflowCard = (text, options = {}) => buildCommitCardPayload(text, {
      ...options, ...(unstage ? { title: "Git unstage" } : {}),
    });
    if (lifecycle.isStopping()) {
      await replyEphemeral(interaction, "The Discord gateway is restarting or stopping. Please try again when it is back online.");
      return;
    }
    if (!allowedUsers.has("*") && !allowedUsers.has(interaction.user?.id)) {
      await replyEphemeral(interaction, "You are not authorized to control this bot.");
      return;
    }
    const sessionKey = getConversationSessionKey(interaction);
    if (!sessionKey || typeof interaction.channel?.send !== "function") {
      await replyEphemeral(interaction, "Use this command in a direct message or an active gateway conversation thread.");
      return;
    }

    await interaction.deferReply({ ephemeral: true });
    try {
      await sessions.enqueue(sessionKey, () => sessions.withRunSlot(async () => {
        // Resolve after dequeuing: earlier work may have switched this conversation's
        // workspace. The command runs in this child's ctx.cwd, never config.cwd.
        const session = await sessions.get(sessionKey);
        const available = await session.request("get_commands");
        if (!available.success || !available.data?.commands?.some((entry) => entry.name === command && entry.source === "extension")) {
          await interaction.editReply(workflowCard(`The /${command} extension command is not loaded in this Pi session. Enable pi-enhanced for the gateway's configured Pi executable, then restart the gateway.`, { notifyType: "error" }));
          return;
        }
        await interaction.editReply(workflowCard(unstage
          ? "Unstaging all changes. Working-tree file contents will be kept; the result will appear in this conversation."
          : summary ? "The changes summary and selectable commit topics will appear in this conversation. Selecting a topic opens commit review; final approval is still required." : "Staging prompts and commit review will appear in this conversation.", { workspace: session.cwd }));
        const typing = startTyping(interaction.channel);
        try {
          // Send the real extension command, not a natural-language agent prompt.
          // The prompt response arrives only after the command and its dialogs finish.
          await session.promptAndWait(`/${command}${args ? ` ${args}` : ""}`, {
            channel: interaction.channel,
            channelId: interaction.channelId,
            userId: interaction.user.id,
            typing,
            workflow: unstage ? "git-unstage" : "commit",
          }, [], { extensionCommand: true });
          await interaction.editReply(workflowCard(session.forceStopped
            ? `${workflowLabel} workflow stopped. Any changes already made are not undone.`
            : `${workflowLabel} workflow finished. See ${unstage ? "the conversation" : "the updated card"} for the result.`, { workspace: session.cwd })).catch(() => undefined);
        } catch (error) {
          if (session.forceStopped) {
            await interaction.editReply(workflowCard(`${workflowLabel} workflow stopped. Any changes already made are not undone.`, { workspace: session.cwd })).catch(() => undefined);
            return;
          }
          if (!unstage) await session.ui.sendCommitNotice(interaction.channel, `Could not complete the ${workflowLabel.toLowerCase()} workflow. Check the gateway logs before retrying.`, "error").catch(() => undefined);
          throw error;
        } finally {
          typing.stop();
        }
      }));
    } catch (error) {
      log(`Discord /${command} failed: ${safeErrorName(error)}`);
      await interaction.editReply(workflowCard(`Could not complete the ${workflowLabel.toLowerCase()} workflow. Check the conversation and gateway logs before retrying.`, { notifyType: "error" })).catch(() => undefined);
    }
  }

  async function handleConversationSettingCommand(interaction, setting) {
    if (lifecycle.isStopping()) {
      await replyEphemeral(interaction, "The Discord gateway is restarting or stopping. Please try again when it is back online.");
      return;
    }
    if (!allowedUsers.has("*") && !allowedUsers.has(interaction.user?.id)) {
      await replyEphemeral(interaction, "You are not authorized to control this bot.");
      return;
    }

    const defaultModel = setting === "model" && isDefaultModelChannel(interaction);
    const sessionKey = defaultModel ? DEFAULT_MODEL_SESSION_KEY : getConversationSessionKey(interaction);
    if (!sessionKey) {
      await replyEphemeral(interaction, "Use this command in a direct message or an active gateway conversation thread; /model also works in allowed server channels to set the default.");
      return;
    }

    await interaction.deferReply({ ephemeral: true });
    try {
      const session = await sessions.get(sessionKey);
      if (session.running) {
        await interaction.editReply("This conversation is currently generating a response. Try again when it finishes.");
        return;
      }

      let options;
      let state;
      if (setting === "model") {
        const [modelsResponse, stateResponse] = await Promise.all([
          session.request("get_available_models"),
          session.request("get_state"),
        ]);
        if (!modelsResponse.success || !stateResponse.success) throw new Error("Could not read model settings");
        options = Array.isArray(modelsResponse.data?.models)
          ? modelsResponse.data.models.filter(isAllowedGatewayModel)
          : [];
        state = stateResponse.data;
        if (options.length === 0) {
          await interaction.editReply("No models are currently available to this Pi session.");
          return;
        }
      } else {
        const [levelsResponse, stateResponse] = await Promise.all([
          session.request("get_available_thinking_levels"),
          session.request("get_state"),
        ]);
        if (!levelsResponse.success || !stateResponse.success) throw new Error("Could not read thinking settings");
        options = Array.isArray(levelsResponse.data?.levels) ? levelsResponse.data.levels : [];
        state = stateResponse.data;
        if (options.length === 0) {
          await interaction.editReply("The current model does not support configurable thinking levels.");
          return;
        }
      }

      const selectedValue = interaction.options?.getString(setting === "model" ? "model" : "level");
      if (selectedValue !== null && selectedValue !== undefined) {
        const selected = setting === "model"
          ? options.find((option) => `${option?.provider}/${option?.id}` === selectedValue)
          : options.find((option) => option === selectedValue);
        if (selected === undefined) {
          await interaction.editReply(`That ${setting === "model" ? "model" : "thinking level"} is not available to this Pi session.`);
          return;
        }

        const label = setting === "model"
          ? `${selected.provider}/${selected.id}`
          : String(selected);
        if (defaultModel) {
          saveDefaultModel(interaction, selected);
          await interaction.editReply({ content: `New conversations will use default model **${label}**. Existing conversations are unchanged.`, allowedMentions: { parse: [] } });
          return;
        }
        void lifecycle.trackTask(sessions.enqueue(sessionKey, async () => {
          if (lifecycle.isStopping()) throw new Error("The gateway is restarting or stopping");
          if (session.closed || sessions.peek(sessionKey) !== session) {
            throw new Error("The conversation session is no longer active");
          }
          if (session.running) throw new Error("This conversation is currently generating a response");
          const result = setting === "model"
            ? await session.request("set_model", { provider: selected.provider, modelId: selected.id })
            : await session.request("set_thinking_level", { level: selected });
          if (!result.success) throw new Error(result.error || "Pi rejected the setting");
        }).then(async () => {
          await interaction.editReply({
            content: `This conversation will use ${setting === "model" ? "model" : "thinking level"} **${label}**.`,
            allowedMentions: { parse: [] },
          });
        }).catch(async (error) => {
          log(`Discord /${setting} selection failed: ${safeErrorName(error)}`);
          await interaction.editReply(`Could not apply that ${setting} setting. Run the command again and choose an available option.`).catch(() => undefined);
        }));
        return;
      }

      const token = randomUUID();
      const pending = {
        token,
        setting,
        defaultModel,
        session,
        sessionKey,
        userId: interaction.user.id,
        channelId: interaction.channelId,
        options,
        current: defaultModel
          ? (config.model ? `${config.model.provider}/${config.model.id}` : "")
          : setting === "model" ? `${state?.model?.provider}/${state?.model?.id}` : state?.thinkingLevel,
        page: 0,
      };
      pending.timer = setTimeout(() => pendingDiscordCommands.delete(token), UI_DEFAULT_TIMEOUT_MS);
      pending.timer.unref?.();
      pendingDiscordCommands.set(token, pending);
      await interaction.editReply(buildConversationSettingPayload(pending));
    } catch (error) {
      log(`Discord /${setting} failed: ${safeErrorName(error)}`);
      await interaction.editReply(`Could not load ${setting} settings from this Pi session.`).catch(() => undefined);
    }
  }

  function isDefaultModelChannel(interaction) {
    return !!interaction.guildId && config.allowServerMessages !== false &&
      !!interaction.channelId && !!interaction.channel && !interaction.channel.isThread?.() &&
      !!interaction.channel.isTextBased?.() &&
      (allowedChannels.has("*") || allowedChannels.has(interaction.channelId));
  }

  function saveDefaultModel(interaction, selected) {
    if (!isAllowedGatewayModel(selected)) throw new Error("That model provider is not permitted in the Discord gateway");
    if (lifecycle.isStopping() || !isDefaultModelChannel(interaction)) throw new Error("Channel is no longer authorized");
    const latest = readGatewayConfig(configPath);
    if (latest.allowServerMessages === false ||
        !latest.allowedUserIds.some((id) => id === "*" || id === interaction.user?.id) ||
        !latest.allowedChannelIds.some((id) => id === "*" || id === interaction.channelId)) {
      throw new Error("Channel or user is no longer authorized");
    }
    latest.model = { provider: selected.provider, id: selected.id };
    latest.configuredAt = new Date().toISOString();
    writePrivateJson(configPath, latest);
    if (!reloadConfig() || config.model?.provider !== selected.provider || config.model?.id !== selected.id) {
      throw new Error("Could not apply default model");
    }
  }

  function getConversationSessionKey(interaction) {
    const userId = interaction.user?.id;
    if (!userId || !interaction.channelId) return undefined;
    if (interaction.guildId == null) {
      return config.allowDirectMessages !== false ? `dm:${interaction.channelId}:${userId}` : undefined;
    }
    if (config.allowServerMessages === false || !interaction.channel?.isThread?.()) return undefined;
    const registration = threads.get(interaction.channelId);
    if (!registration || (!allowedChannels.has("*") && !allowedChannels.has(registration.parentChannelId))) return undefined;
    return getThreadSessionKey(interaction.channelId, registration);
  }

  async function handleConversationSettingInteraction(interaction) {
    const [, token, action] = interaction.customId.split(":");
    const pending = pendingDiscordCommands.get(token);
    if (!pending || interaction.user?.id !== pending.userId || interaction.channelId !== pending.channelId) {
      await replyEphemeral(interaction, "This setting picker is no longer active or belongs to another user.");
      return;
    }
    if ((!allowedUsers.has("*") && !allowedUsers.has(interaction.user?.id)) ||
        (pending.defaultModel ? !isDefaultModelChannel(interaction) : getConversationSessionKey(interaction) !== pending.sessionKey)) {
      await replyEphemeral(interaction, "You are no longer authorized to use this setting picker.");
      return;
    }
    if (action === "prev" || action === "next") {
      const pageCount = Math.ceil(pending.options.length / 25);
      pending.page = action === "prev"
        ? Math.max(0, pending.page - 1)
        : Math.min(pageCount - 1, pending.page + 1);
      await interaction.update(buildConversationSettingPayload(pending));
      return;
    }
    if (!interaction.isStringSelectMenu?.() || action !== "select") {
      await replyEphemeral(interaction, "That control doesn't match this setting picker.");
      return;
    }

    const selectedIndex = Number(interaction.values?.[0]);
    const selected = Number.isInteger(selectedIndex) ? pending.options[selectedIndex] : undefined;
    if (selected === undefined) {
      await replyEphemeral(interaction, "That setting is no longer available.");
      return;
    }
    clearTimeout(pending.timer);
    pendingDiscordCommands.delete(token);
    await interaction.deferUpdate();
    if (pending.defaultModel) {
      try {
        saveDefaultModel(interaction, selected);
        await interaction.editReply({ content: `New conversations will use default model **${selected.provider}/${selected.id}**. Existing conversations are unchanged.`, components: [], allowedMentions: { parse: [] } });
      } catch (error) {
        log(`Discord default model selection failed: ${safeErrorName(error)}`);
        await interaction.editReply({ content: "Could not save the default model. Run /model again in an allowed channel.", components: [] });
      }
      return;
    }
    void lifecycle.trackTask(sessions.enqueue(pending.sessionKey, async () => {
      if (lifecycle.isStopping()) throw new Error("The gateway is restarting or stopping");
      if (pending.session.closed || sessions.peek(pending.sessionKey) !== pending.session) {
        throw new Error("The conversation session is no longer active");
      }
      const result = pending.setting === "model"
        ? await pending.session.request("set_model", { provider: selected.provider, modelId: selected.id })
        : await pending.session.request("set_thinking_level", { level: selected });
      if (!result.success) throw new Error(result.error || "Pi rejected the setting");
      const label = pending.setting === "model"
        ? `${selected.provider}/${selected.id}`
        : String(selected);
      await interaction.editReply({
        content: `This conversation will use ${pending.setting === "model" ? "model" : "thinking level"} **${label}**.`,
        components: [],
        allowedMentions: { parse: [] },
      });
    }).catch(async (error) => {
      log(`Discord /${pending.setting} selection failed: ${safeErrorName(error)}`);
      await interaction.editReply({
        content: `Could not apply that ${pending.setting} setting. Run the command again and choose an available option.`,
        components: [],
        allowedMentions: { parse: [] },
      }).catch(() => undefined);
    }));
  }

  function close() {
    for (const pending of pendingDiscordCommands.values()) clearTimeout(pending.timer);
    pendingDiscordCommands.clear();
  }

  function cancelSession(session) {
    for (const [token, pending] of pendingDiscordCommands) {
      if (pending.session !== session) continue;
      clearTimeout(pending.timer);
      pendingDiscordCommands.delete(token);
    }
  }

  return { registerSlashCommands, handleAutocomplete, handleChatInputCommand, handleConversationSettingInteraction, close, cancelSession };
}

function buildModelAutocompleteChoices(models, query) {
  if (!Array.isArray(models)) return [];
  const seen = new Set();
  return models
    .map((model, index) => {
      if (!isAllowedGatewayModel(model) || typeof model?.id !== "string") return undefined;
      const value = `${model.provider}/${model.id}`;
      if (value.length > 100 || seen.has(value)) return undefined;
      seen.add(value);
      const modelName = typeof model.name === "string" && model.name.trim() ? model.name.trim() : model.id;
      const searchText = `${modelName} ${value}`.toLowerCase();
      const score = autocompleteMatchScore(query, searchText);
      if (score === undefined) return undefined;
      const label = modelName === model.id ? value : `${value} — ${modelName}`;
      return {
        choice: { name: discordOptionLabel(label), value },
        score,
        index,
      };
    })
    .filter(Boolean)
    .sort((left, right) => left.score - right.score || left.index - right.index)
    .slice(0, 25)
    .map((item) => item.choice);
}

function buildThinkingAutocompleteChoices(levels, query) {
  if (!Array.isArray(levels)) return [];
  return levels
    .filter((level) => typeof level === "string" && level.length <= 100)
    .map((level, index) => ({
      choice: { name: discordOptionLabel(level), value: level },
      score: autocompleteMatchScore(query, level.toLowerCase()),
      index,
    }))
    .filter((item) => item.score !== undefined)
    .sort((left, right) => left.score - right.score || left.index - right.index)
    .slice(0, 25)
    .map((item) => item.choice);
}

function autocompleteMatchScore(query, searchableText) {
  const normalized = String(query || "").trim().toLowerCase();
  if (!normalized) return 0;
  const terms = normalized.split(/\s+/);
  if (!terms.every((term) => searchableText.includes(term))) return undefined;
  if (searchableText.startsWith(normalized)) return 0;
  if (searchableText.includes(normalized)) return 1;
  return 2;
}
