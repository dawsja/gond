# Move a Gond bot to Hermes Agent

1. In Gond, open **Settings → Account → Export to Hermes Agent**. Your primary bot is selected. Choose a different bot if needed.
2. Turn on **Include chat history** if you want the agent to be able to look up old messages. Choose **Download for Hermes**. Keep the file private.
3. In Hermes Desktop, choose **Import agent** beside the **+** button and open the downloaded `.tar.gz` file as is. Hermes creates a new agent. Repeat for each bot you want to take with you.
4. Choose a model and reconnect the apps you use in Hermes. Ask the new agent about something it remembers. Review its skills and routines before relying on them. Turn off a routine in Gond before resuming its copy in Hermes.

If you use the terminal, open **Import details**, copy the command and run it in the folder containing the file. On a remote Hermes installation, transfer the file privately to that computer first. If the agent name is already taken, append `--name` and an unused name.

```sh
hermes profile import ./gond-patch-12345678.tar.gz --name patch-work
hermes -p patch-work setup
hermes -p patch-work cron list
```

## What comes across

| In Gond | In the new Hermes agent |
| --- | --- |
| Name, title, instructions and reply preferences | `profile.yaml` and `SOUL.md` |
| Bot memory and shared team memory | `memories/MEMORY.md` and `memories/USER.md`. The agent gets its own copy. The memory limits leave room for new notes. |
| Additional memory topics | References in the `/gond-archive` skill, available on demand |
| Skills in the current Gond profile | Skills prefixed with `gond-`, including instructions and portable Markdown and text documents |
| Five-field schedules and reminders with a next run | Paused jobs with the original time zone and local delivery. Check timing, delivery and any linked skill before resuming. |
| App triggers, other unsupported schedules and skills with missing files | Open `/gond-archive` and ask for the migration review. Reconnect the app and recreate its trigger yourself. |
| Optional direct chat | A reference in `/gond-archive`. To continue the conversation, choose **Import details → Download chat JSON** in Gond and use **Sessions → Import** in the Hermes dashboard for this agent. |

Your Gond data stays in place. Gond builds the download on request and sends it to your browser. The file is unencrypted. Gond leaves out account and provider credentials, app connections, approval settings, executable files, skill setup metadata, other bots’ chats, rooms, attachments and internal activity. It masks stored secret values and recognizable tokens in the exported text. Private details you wrote yourself can still appear. Only import files you trust, since instructions and skills influence the new agent.

For a full conversation archive including attachments, use **Export your chats** in Gond. The Hermes download is limited to 32 MiB of content and 2,048 files. Direct chat is limited to 50,000 messages and 20 MiB of message data, split into sessions of up to 10,000 messages or 4 MiB each. If chat history is too large, download the agent without it.

## Compatibility

Tested with [Hermes Agent v1.1.2](https://github.com/NousResearch/hermes-agent/releases/tag/v1.1.2). Its [agent migration plugin](https://github.com/NousResearch/hermes-agent/blob/v1.1.2/apps/docs/content/en/user-guide/import-from-other-agents.md) has no Gond source. Gond writes the native [agent archive](https://github.com/NousResearch/hermes-agent/blob/v1.1.2/apps/docs/content/en/user-guide/profile-distributions.md#export-and-import-a-profile-file) directly, with a single named directory. Desktop and the CLI use the same [profile importer](https://github.com/NousResearch/hermes-agent/blob/v1.1.2/hermes_cli/profiles.py#L2136-L2179). It refuses to overwrite an existing agent.

Hermes handles [session JSON](https://github.com/NousResearch/hermes-agent/blob/v1.1.2/web/src/lib/session-import.ts) separately. Gond follows the [session import limits](https://github.com/NousResearch/hermes-agent/blob/v1.1.2/persistence/housekeeping/maintenance.py#L87-L91) and leaves Hermes to build its own database. Importing the same chat file again skips existing session IDs. Each download is a snapshot. Later edits in either app stay there.
