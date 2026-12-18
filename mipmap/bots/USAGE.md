# Using Bots in Ultra

Use a Bot when you expect to give the same specialist work again. You can start with a conversation and add a schedule later.

## Find a specialist

Ask in a regular Ultra thread.

> Show me everything set up for my home, including paused Bots. Group the results by what they do and show which machine each one runs on.

You can follow up with **“The one that handles the patio lights. Show me its triggers.”** If two Bots look alike, identify the machine or project before asking Ultra to change one. Search covers the current environment and reachable linked environments that allow access. An offline host may have more results.

To run a Bot yourself, open **New Thread**, type `@` and select its name, or use the Bot picker below the composer. Enter the assignment and choose **Run Bot**. The locked controls show which choices come from the Bot. Its runs open as regular Ultra conversations.

## Give a Bot a job

1. Open the Bots section in Settings and choose **New Bot**. Give it a name and a short description. For example, _Prism_ could have the description _Sets WLED scenes for the patio lights at home_. This helps Ultra find it even if you forget its name.
2. Put the recurring responsibility in **Standing instructions**. Put specific requests in a manual assignment or in the relevant trigger.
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

- **Local** keeps the timer and webhook on the selected Ultra host.
- **Cloud · Pinned host** lets Cloudflare hold the schedule or event for one host. That host must come online in time to handle the delivery.
- **Cloud · Any eligible host** lets another authorized host claim the work. It needs a compatible local copy of the Bot and trigger with matching IDs. Selecting this option alone does not copy a Bot to another machine.

Ask Ultra to set up a second eligible copy on a specific linked host. For example, **“Make the Air eligible for Prism's sunset timer. Keep the same Bot and trigger IDs and show me both copies.”** Check the project, model, skill availability and permissions on the second host. Configure signing secrets privately on each host that needs them. Conversation history and credentials stay on their respective machines. A mirror uses the local configuration available there.

If a host loses connectivity, its changes wait for a successful sync. If a schedule is urgent, check the saved trigger for a sync error before relying on the change. The [operator guide](./README.md) describes host registration and [private ingress](./tailnet/README.md).

## What search uses

When semantic discovery is configured, Ultra sends the search phrase and short catalog fields to TypeSafe Jev. These include names, descriptions, assigned skill names and trigger titles. A project title can supply context for an otherwise empty entry. Keep sensitive details out of these fields. Ultra leaves standing instructions, trigger assignments, webhook credentials and conversations out of that search request. Text matching remains available when Jev is unavailable.
