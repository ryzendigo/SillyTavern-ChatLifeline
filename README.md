# Chat Lifeline

A SillyTavern extension that stops you losing hours of conversation to silent
save failures — and tries to fix them before you even notice.

## The problem

After a SillyTavern tab has been open for a while, the chat-save API can start
failing — commonly a 403 from an expired CSRF token, or a proxy rejecting an
oversized body. **The UI carries on as though nothing is wrong.** Messages keep
appearing, generation keeps working, and nothing reaches disk. You find out when
you refresh, and by then it is gone.

See SillyTavern issues
[#3349](https://github.com/SillyTavern/SillyTavern/issues/3349) and
[#2429](https://github.com/SillyTavern/SillyTavern/issues/2429) — *"the user isn't
notified that there's a problem and can continue the conversation, however
messages will be lost."*

This extension exists because it happened to me. Fourteen hours.

## What it does

Four layers, in order of preference:

**1. Mirror.** Every message sent, received, swiped, edited or deleted is copied
to browser IndexedDB immediately. This survives a refresh, a crash, and a
server-side failure.

**2. Detect.** Every 45 seconds it asks the server how many messages it holds for
the current chat and compares that with what is in the tab.

**3. Repair.** If the server has fallen behind, it silently re-issues the save
through SillyTavern's own save function — which re-reads the current CSRF token.
Most stalls clear on the first retry and you never see a thing. If you want to
know, enable *Notify me when a repair succeeds*.

**4. Warn.** If repair fails, a red banner locks to the top of the screen **before
you reload**:

> ⚠️ SAVES ARE NOT REACHING THE SERVER — 14 message(s) exist only in this tab.
> DO NOT RELOAD. Download the backup, restart SillyTavern, then re-import.

with **Download backup**, **Retry save** and **Dismiss**. Closing the tab while
unsaved messages exist triggers the browser's "are you sure?" prompt.

**Plus recovery on load.** When a chat opens, if the browser mirror holds more
messages than the loaded chat, you are told and offered the download. That is the
case where the loss has already happened — this gets it back.

## Install

Extensions → Install Extension → paste this repository URL.

Or manually:

```bash
git clone https://github.com/ryzendigo/SillyTavern-ChatLifeline \
  SillyTavern/data/<user>/extensions/chat-lifeline
```

Reload SillyTavern. Settings appear under Extensions → Chat Lifeline.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| Enabled | on | Master switch |
| Try to repair saving automatically | on | Silently retry a failed save |
| Notify me when a repair succeeds | on | Toast when a stall is fixed |
| Check every | 45s | Poll interval |
| Warn when unsaved messages reach | 2 | Banner threshold |
| Snapshots kept per chat | 8 | Storage bound |

**Check now** reports all three numbers at once — tab, server, browser backup —
so you can confirm saving is healthy at any time.

## If the banner appears

1. **Do not reload.**
2. Click **Retry save**. It often clears on its own.
3. If it does not, click **Download backup**.
4. Restart SillyTavern, or close and reopen the tab for a fresh session.
5. Import the downloaded `.jsonl` from the chat menu.

## Safety

The extension **never writes to chat files** and **never deletes anything on the
server**. It reads counts, keeps copies in your browser, calls SillyTavern's own
save function, and offers a download. Every recovery is a deliberate click.

## Limitations

- IndexedDB is per-browser, per-profile. Private windows may not persist it.
- Keeps the newest 8 snapshots per chat by default to bound storage.
- If the server is entirely unreachable it reports that rather than a count, and
  will not cry wolf about unsaved messages.
- Auto-repair depends on `saveChatConditional`/`saveChat` being exposed on the
  context; if they are not, it falls back to detect-and-warn only.

## Belt and braces

If you self-host, pair this with a server-side snapshot cron. A silent save
failure is a client problem, but a second copy on disk costs nothing. Restarting
SillyTavern nightly also clears the stale sessions that cause this in the first
place.

## Licence

MIT
