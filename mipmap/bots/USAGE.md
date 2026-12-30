# Using Bots in Ultra

Use a Bot for a job you expect to repeat. Describe it in any regular Ultra thread with permission to manage Bots.

> Create a Bot called Joker that tells me a different short joke every six hours. Keep its conversation going so it can avoid repeats. Don't run it now. Tell me what you set up.

Ultra can save the Bot, attach an interval and check the result in that conversation. To change it later, try **“Move Joker to every Friday at noon instead. Show me its next run.”** Ask for the date and time zone if the host is in another region.

You can check the result under **Settings → Bots**. The **Scheduled tasks** page lists standalone tasks. Each Bot keeps its own triggers and run history on the Bots page.

## Give a Bot an avatar

In the Bot’s chat, try **“Make your avatar a tiny lighthouse afraid of the dark.”** In another thread, name the Bot. You can also edit the avatar description in **Settings → Bots**.

Select one of four options and press **Choose**, or describe what to change in chat. The previous avatar stays in place while a replacement renders. Use **Reset avatar** to return to the default.

On a host with the [avatar studio](../../.agents/skills/avatar-studio/SKILL.md) animator installed, choosing a design sends that image and its direction to Grok Build. If the renderer is unavailable before generation, the host can use its enabled OpenRouter connection for a paid video render. Without animation support you can save a still.

## Find a specialist

Ask in a regular Ultra thread.

> Show me everything set up for my home, including paused Bots. Group the results by what they do and show which machine each one runs on.

You can follow up with **“The one that handles the patio lights. Show me its triggers.”** If two Bots look alike, identify the machine or project before asking Ultra to change one. Search covers the current environment and reachable linked environments that allow access. An offline host may have more results.

To open the editor from any regular thread, ask **“Take me to Joker’s settings.”** If you have two Bots named Joker, specify the machine. Keep the thread in front while Ultra finds the Bot. The editor opens on the device you asked from. Opening it leaves the Bot and its schedule unchanged.

If the editor doesn’t open, check that the device is connected to the Bot’s machine and open **Settings → Bots → Edit** there. You can also ask **“What is Joker set up to do?”** to get an answer in chat.

## Assign work from another thread

When an agent uses a Bot’s MCP tool, Ultra waits for the Bot’s background work and checks the answer against the assignment. If the Bot stops with an unfinished step, Ultra can ask it once to finish in the same thread. The original permissions and time limit still apply. Stop the Bot to cancel the work.

The calling thread receives the result, a request for input, or a notice that completion could not be confirmed. The wait ends at the original deadline, or one hour from the start for jobs without a time limit. Pull request watches can stay active independently. Stopping or archiving the caller suppresses delivery. A Bot already working can finish quietly within its original limits. To cancel it, stop the Bot itself.

Scheduled runs and direct messages are unchanged. To disable new checks, start the host with `ULTRA_BOT_FINISH_CHECK=false`. An automatic follow-up already sent still gets its result checked.

On upgrade, pending assignments are checked before delivery. Ultra only retries work with a saved model and matching Bot configuration that has no recorded terminal outcome. Before rolling back, disable new checks and let existing follow-ups finish and report back. An older host can mistake the first turn for the final answer and clear the time limit on a follow-up in progress.

## Chat with a Bot

Open **New Thread** and select the Bot from the picker or type `@` and choose its name. Ask **“What did you do on your last run?”** and choose **Send**. The Bot uses its saved responsibilities and recent run reports to answer. Only your own words appear in your message. Questions leave the run history and automatic triggers alone.

To start the job, send **“Run now”** on its own. You can also name the job, for example **“Run cleanup now”** for Disk Cleanup. Quoting that phrase, asking about it or including it in a longer question keeps the conversation read-only. The usual Bot permissions and time limit apply when you run it. You can also use **Run now** in **Settings → Bots**.

## Give a Bot a job

1. Open **Settings → Bots → New Bot** and choose a name. For example, call your lighting specialist _Prism_.
2. Put the recurring responsibility in **Standing instructions**, such as _Set the WLED patio lights to the evening scene at sunset_. Put specific requests in a manual assignment or in the relevant trigger.
3. Choose **Add trigger** for each automatic wake-up. Give each one a recognizable name, or let Ultra generate one from its timing. Leave the trigger list empty for an on-demand Bot.
4. Review **Run settings**. Choose the project, model, approval mode and conversation behavior. Assigned skills tell the Bot which skills to use. Install those skills on each execution host. They grant no extra permissions.
5. Save the Bot. Check its trigger list and next run, then try **Run now**. Open **History** to check the actual response. Successful dispatch alone cannot tell you whether the Bot accomplished its goal.

### Example with two independent triggers

Give Joker the standing instruction _Tell one short joke. Avoid jokes already told in this conversation._ Choose a continuing conversation so it can use previous turns.

| Trigger        | Setup                   | What wakes Joker                                |
| -------------- | ----------------------- | ----------------------------------------------- |
| Joke break     | Interval, every 6 hours | The interval elapses                            |
| Low disk space | Webhook                 | A disk monitor sends a warning to the saved URL |

You can also choose a fixed time on selected days or a one-time date. Check the preview and time zone before saving. Pause a single trigger to leave the others active.

For the webhook, save the trigger first and copy its URL from the saved trigger. Configure the monitor to send the event. Creating a webhook by itself does not monitor disk space. Treat the URL as a secret. Use signature verification if the sender supports it. For a cloud Bot the sender must be able to reach the private Tailscale gateway.

**Scheduling permission** controls schedules the Bot can change itself. Leave it disabled if you create all its triggers. **Manage Self** allows the Bot to manage its own schedules while protecting user-created triggers. **Manage All** is broader and still subject to the caller's Ultra permissions.

## Choose where automatic work runs

- **Local** keeps timers, events and webhooks on the selected Ultra host.
- **Cloud · Pinned host** lets Cloudflare hold the schedule or event for one host. That host must come online in time to handle the delivery.
- **Cloud · Any eligible host** lets another authorized host claim the work. It needs a compatible local copy of the Bot and trigger with matching IDs. Selecting this option alone does not copy a Bot to another machine.

For a shared event, such as a branch update, one eligible host claims the work. A host under resource pressure, or set to **Never auto**, gives other hosts a chance to claim it first and runs it only if none do. A low-disk alert belongs to the machine that detected it. To handle a different machine’s disk alerts, use a webhook that identifies that machine.

Ask Ultra to set up a second eligible copy on a specific linked host. For example, **“Make the Air eligible for Prism's sunset timer. Keep the same Bot and trigger IDs and show me both copies.”** Check the project, model, skill availability and permissions on the second host. Configure signing secrets privately on each host that needs them. Conversation history and credentials stay on their respective machines. A mirror uses the local configuration available there.

If a host loses connectivity, its changes wait for a successful sync. If a schedule is urgent, check the saved trigger for a sync error before relying on the change. The [operator guide](./README.md) describes host registration and [private ingress](./tailnet/README.md).

## What search uses

Ultra maintains a private search summary in the background. The host uses its configured text generation model to summarize the job, including standing instructions, assigned skills and trigger assignments. If that text model is repeatedly rate-limited, the host can fall back once to the Bot's own configured model when it is available and approved for the project. When the job changes, Ultra stops using the old summary and generates a new one. You can still find a Bot by name while the update is pending. There is no description field to maintain.

For semantic search, each participating host sends the search phrase, generated summary, Bot name, skill names and trigger titles to TypeSafe Jev. A project title can supply context for an otherwise empty entry. The search request excludes raw instructions, assignments, webhook credentials and conversations. Keep sensitive material out of job text and titles. If Jev is unavailable, Ultra falls back to text matching.
