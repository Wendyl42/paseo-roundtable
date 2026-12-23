Roundtable Chat adds multi-agent conversations to a Paseo workspace. Each member uses its own Agent Profile and keeps a separate session. You can start with one member, invite more later and let them respond to one another without a moderator.

## How it works

Open 群聊 in the workspace header for recent rooms or use the workspace tab picker or Command Center to open the full launcher. Select profiles and optionally enter a title and your first message.

- Members respond to the same initial transcript independently. Later turns receive unread messages verbatim. Each member has an ordered delivery queue. Different members can work in parallel.
- Toggle names above the composer to pause or resume replies. A pause stays in effect until you change it, including after a restart. It cancels unsent requests for that member. A reply already in progress can still finish. Sending and advancing are disabled while everyone is paused.
- All members share the room history. Resuming catches up on skipped messages at the next dispatch. A new member receives the full earlier conversation at its first dispatch.
- Use 再聊一轮 to let active members with new material respond. When everyone is caught up, all active members get a continuation prompt.
- Open the menu on an answer to copy it, inspect the native session or view its context. The context shows the new messages, previous room history recorded for that session, and the exact input text sent by the plugin. This excludes provider instructions and internal model state. Pre-upgrade replies lack a per-turn record. Earlier read markers from the old format are labeled separately.
- 成员管理 offers 移出房间 to unlink and archive a member, or 脱离群聊 to unlink and keep the existing session. The latter attempts to open the session if the client supports it. The plugin keeps the transcript. Adding that profile back creates a new session. Opening a linked session alone keeps the membership intact.

## Setup

Requires Paseo 0.21.1 or newer with a server runtime that provides `node:sqlite`. Tested on the bundled Node 24 runtime. Set up profiles in Settings → Host → Agent profiles. Without profiles, the plugin offers the default models of ready providers.

## Data, permissions and recovery

The plugin starts background agents in the current workspace with the selected profiles' modes, system prompts and provider options. Permissions follow those settings. The default chat instructions discourage file changes without an explicit request. Chat text and history are sent to the selected providers when members reply. Large histories can exceed a provider's input limit.

The host stores `roundtable.sqlite3` under `$PASEO_HOME/plugin-data/paseo-roundtable/` (default `~/.paseo/plugin-data/paseo-roundtable/`). It contains transcripts, profile settings, session bindings, read markers and delivery records including the exact plugin input. Treat this directory as private.

On first use the plugin imports the older `rooms.json` or individual `rooms/*.json` records in a single transaction and verifies each room before committing. A failed import leaves the original files intact and can be retried after correcting the source. The original JSON and any earlier `rooms.json.bak` remain historical copies, including rooms later deleted. The plugin only writes to SQLite after cutover. The `.ready` marker prevents an accidental reimport if the database goes missing.

For a current backup use a SQLite-aware online backup or stop the plugin cleanly before copying the entire data directory. WAL files can contain committed changes. Keep them with the database. Restoring the old JSON alone would lose changes made after cutover.

Use the room menu to copy a Markdown transcript or save it to the current workspace. Existing `6. Agent观察室/对话导出` directories receive dated monthly exports. Other workspaces use `roundtable-exports/`. Exports contain the room conversation and participant information. They exclude delivery prompts and profile settings.

Failed turns show an error and allow retry when applicable. A wait timeout can leave a provider running. Check the native session before retrying work with side effects. Only replies that the plugin can associate with a recorded delivery enter the room.
