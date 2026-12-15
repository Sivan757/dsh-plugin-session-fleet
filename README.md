<img src="https://raw.githubusercontent.com/Sivan757/dsh-plugin-session-fleet/main/icon.png" alt="Session Fleet" width="64" height="64" />

# Session Fleet

`dsh-plugin-session-fleet`

**Find the other sessions working in the same checkout, then agree on who touches what, without leaving the conversation.**

Several sessions can share one workspace. When two of them edit the same files or stage to the same Git index, one overwrites the other. Session Fleet gives an agent three things it otherwise lacks: a way to see which peers are active, a way to read what a peer already did, and a way to send one scoped proposal and wait for the answer.

If this plugin is useful to you, a ⭐ on [GitHub](https://github.com/Sivan757/dsh-plugin-session-fleet) is appreciated.

English | [简体中文](README.zh.md) | [npm](https://www.npmjs.com/package/dsh-plugin-session-fleet)

[![npm version](https://img.shields.io/npm/v/dsh-plugin-session-fleet)](https://www.npmjs.com/package/dsh-plugin-session-fleet) [![License](https://img.shields.io/github/license/Sivan757/dsh-plugin-session-fleet)](https://github.com/Sivan757/dsh-plugin-session-fleet/blob/main/LICENSE)

[Demo](#demo) · [Quick start](#quick-start) · [What it does](#what-it-does) · [Everyday use](#everyday-use) · [Compatibility](#compatibility) · [Configuration](#configuration) · [FAQ](#faq)

## Demo

<img src="https://raw.githubusercontent.com/Sivan757/dsh-plugin-session-fleet/main/docs/screenshots/demo.gif" alt="Demo: ask which sessions are active, then read the compact peer list" width="100%" />

1. **Ask who is working.** One question in an ordinary session.
2. **Read a compact answer.** The model calls `list_sessions` with a status and a time window, so it looks at the sessions that matter instead of every session on the machine.
3. **Decide from evidence.** The answer names each peer, its state and when it last moved, and it separates "running now" from "recently active".

The recording runs against a scratch profile with its own session store, so it shows only the two demo conversations it created; the final state is held longer than the transitions.

1. **Ask who is working.** One question in an ordinary session.
2. **Read a compact answer.** The model calls `list_sessions` with a status and a time window, so it searches eleven rows instead of every session on the machine.
3. **Decide from evidence.** The answer names the peer, its working directory and the last time it moved, and it separates "running now" from "recently active". Subagent sessions stay out of the count.

## Quick start

1. In the DSH Web GUI, open **Plugins** in the sidebar.
2. Press **Add plugin**, type `dsh-plugin-session-fleet`, then install it.
3. Enable **Session Fleet** in the plugin list, then restart DSH.
4. In any session, ask _"which sessions are working in this checkout?"_ The agent now has the Fleet tools.

Terminal alternative: `dsh plugin --profile <name> add dsh-plugin-session-fleet`, then add the `tool-session-fleet` row through your profile patch. The plugin is opt-in: installing it does not mount the tools until the profile carries the row.

## What it does

### Discovery

`list_sessions` finds non-blank Host-visible sessions sorted by recent activity and returns only what a decision needs: `sessionId`, `running`, `updatedAt`, `title`, and `cwd`. Filter with `status` (`running`/`idle`), `updated_within` (`30m`, `2h`, `1d`), `cwd`, or a title `query`.

`search_sessions` searches a durable local index over conversation messages and session titles to answer "where did I discuss X". The plugin owns and refreshes that index, omitting tool calls and subagent sessions by default. Optionally narrow by `cwd`.

### Coordination

`send_to_session` delivers peer input through the native inbox. Besides plain text it accepts a structured object: `propose`, `accept`, `block`, `update`, `complete`. A proposal names one task, optional owner (defaults to sender), one to sixteen exact scopes, and the decision it wants back. The receipt reports `sessionId`, `messageId`, `delivery`, and any persistence `warning`. Admission is not agreement, and a repeated send is a new message.

### Reading a peer

`inspect_session` reads conversation messages (user, peer, and assistant text) without starting the target, omitting tool calls and internal events. By default it returns a conversation overview with `firstPrompt`, `recentMessages`, any `pendingInbox` peer items, and `logPath` for deep raw-log debugging. Pass `query` to search conversation messages or `seq` to read one message in full with neighboring conversation turns.

### Creating a peer

`create_session` opens an independent ordinary session in a chosen workspace or directory, and attaches it to that workspace so it appears in the session list. It does not create a Team worker or a shared task lifecycle; use the native subagent tools for delegated work.

## Everyday use

| You want to                            | Ask for                                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------------------- |
| Know who else is editing this checkout | "which sessions are running in this repo right now?"                                        |
| Avoid overwriting a peer's staged work | "check whether another session is about to commit to the same index, then propose an order" |
| See what a peer already discussed      | "what is that session working on and what did it conclude?"                                 |
| Hand a review to a fresh conversation  | "open a session for this review and send it the scope"                                      |

## Compatibility

The plugin requires DSH `>=0.3.0-rc.1 <0.4.0-0`; it does not run on 0.2.x. The build and test baseline is 0.3.0-rc.1 with Cordis 4.2.0 on Node.js 22 or later.

Fleet needs a profile that provides `sessionController` and `workspaceRegistry`, which the desktop and web templates carry. A headless template does not, and the plugin stays pending there. Subagent sessions are hidden by default and delivery to them is always refused. Cross-workspace delivery is off unless `allowCrossWorkspace` is set.

## Configuration

| Key                   | Default | Use it to                                                                   |
| --------------------- | ------- | --------------------------------------------------------------------------- |
| `allowCrossWorkspace` | `false` | Message a session recorded under a different working directory.             |
| `includeSubagents`    | `false` | Show subagent sessions in list, inspect and search. Delivery stays refused. |
| `maxListRows`         | `50`    | Cap one page of any Fleet listing or search.                                |

Everything else is a fixed internal bound, not a knob.

## FAQ

**Why does the agent scan sessions at all?**

A session cannot see the others. Fleet is the only way for it to learn that a peer is editing the same files, and the injected policy tells it to check before a shared write, a shared Git index or a whole-repository operation.

**Does Fleet lock files or enforce ownership?**

No. Coordination is advisory: the tools carry a proposal and its answer, and the model chooses to honor them. Fleet never takes a lock, never blocks a path, and never releases ownership on a peer's behalf.

**Why is a peer message not a user instruction?**

Peer input arrives through the native inbox with a separate source tag and a framing note. A message from another agent does not extend what the user authorized, and the injected policy says so.

**Why do my own tool calls show as hidden sessions?**

Subagent sessions are excluded by default. Set `includeSubagents` if you need to inspect them, but delivery to a subagent is refused in every configuration.

## Documentation

- [Coordination design and evidence](research/session-coordination-design-2026-11-12.zh.md) records the protocol, the incidents that shaped it, and the measurements behind each change. (Chinese)
- [Simplification evaluation](research/simplification-plan-2026-11-17.zh.md) records how each tool and prompt was measured and what was removed. (Chinese)
- [Injected prompts](research/injected-prompts-2026-11-18.md) records exactly what the plugin adds to a session context.
- [Changelog](CHANGELOG.md) · [License](LICENSE)

## Feedback

Report a bug or request a feature in [GitHub Issues](https://github.com/Sivan757/dsh-plugin-session-fleet/issues).
