package expo.modules.t3agentnotifications

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.util.Base64
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import expo.modules.notifications.notifications.model.Notification
import expo.modules.notifications.notifications.model.NotificationAction
import expo.modules.notifications.notifications.model.NotificationBehaviorRecord
import expo.modules.notifications.notifications.model.NotificationContent
import expo.modules.notifications.notifications.model.NotificationRequest
import expo.modules.notifications.notifications.model.NotificationResponse
import expo.modules.notifications.notifications.model.TextInputNotificationAction
import expo.modules.notifications.service.NotificationsService
import expo.modules.notifications.service.delegates.ExpoPresentationDelegate
import org.json.JSONObject

internal object UltraAlerts {
  private const val CHANNEL = "agent-alerts"
  private const val RESULTS_CHANNEL = "agent-results"
  private const val STORE = "ultra-alerts"
  private val digest = Regex("[a-f0-9]{64}")

  // Expo uses each child title in its group summary, including on the lock screen.
  private val labels = mapOf(
    "approval" to (R.string.ultra_approval_title to R.string.ultra_approval_message),
    "question" to (R.string.ultra_question_title to R.string.ultra_question_message),
    "progress" to (R.string.ultra_progress_title to R.string.ultra_progress_message),
    "completed" to (R.string.ultra_completed_title to R.string.ultra_completed_message),
    "failed" to (R.string.ultra_failed_title to R.string.ultra_failed_message),
    "usageReset" to (R.string.ultra_usage_reset_title to R.string.ultra_usage_reset_message)
  )
  private val states = mapOf(
    "approval" to R.string.ultra_state_approval,
    "question" to R.string.ultra_state_needs_you,
    "progress" to R.string.ultra_state_working,
    "completed" to R.string.ultra_state_done,
    "failed" to R.string.ultra_state_failed
  )
  private val routingKeys = setOf(
    "rich",
    "environmentId",
    "threadId",
    "eventId",
    "kind",
    "requestId",
    "runId",
    "outcome",
    "proofMessageId",
    "replyable",
    "botId"
  )

  @Synchronized
  fun receive(context: Context, data: Map<String, String>) {
    if (data["kind"] == "clear") {
      clear(context, data)
      return
    }
    val manager = NotificationManagerCompat.from(context)
    if (!manager.areNotificationsEnabled()) return
    val request = prepare(context, data) ?: return
    if (Build.VERSION.SDK_INT >= 26) {
      manager.createNotificationChannel(
        NotificationChannel(
          CHANNEL,
          context.getString(R.string.ultra_alerts),
          NotificationManager.IMPORTANCE_HIGH
        )
      )
      manager.createNotificationChannel(
        NotificationChannel(
          RESULTS_CHANNEL,
          context.getString(R.string.ultra_results),
          NotificationManager.IMPORTANCE_LOW
        )
      )
    }
    // Expo owns group summaries, their cleanup on swipe/tap, and cold-start response routing.
    object : ExpoPresentationDelegate(context) {
      override suspend fun createNotification(
        notification: Notification,
        notificationBehavior: NotificationBehaviorRecord?
      ) = render(context, notification, data)
    }.presentNotification(request, null)
  }

  private fun remember(context: Context, event: String, run: String?, terminal: Boolean): Boolean {
    val store = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val seen = store.getString("seen", null)?.lines().orEmpty()
    if (event in seen || (run != null && "done:$run" in seen)) return false
    val history = if (terminal) seen + "done:$run" else seen
    store.edit().putString("seen", (history + event).takeLast(128).joinToString("\n")).apply()
    return true
  }

  private fun threadTag(data: Map<String, String>) =
    "ultra-thread:${Uri.encode(data["environmentId"])}/${Uri.encode(data["threadId"])}"

  /** Pushes can overtake each other, so a thread only ever moves forward in host time. */
  private fun advance(context: Context, tag: String, at: Long, clearing: Boolean): Boolean {
    val store = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val times = store.getString("threads", null)?.lines().orEmpty().mapNotNull { line ->
      val parts = line.split('\t', limit = 2)
      parts.getOrNull(1)?.let { key -> parts[0].toLongOrNull()?.let { key to it } }
    }.toMap()
    val last = times[tag] ?: Long.MIN_VALUE
    if (at < last || (at == last && !clearing)) return false
    val kept = (times - tag).entries.toList().takeLast(127).map { "${it.value}\t${it.key}" }
    store.edit().putString("threads", (kept + "$at\t$tag").joinToString("\n")).apply()
    return true
  }

  @Synchronized
  internal fun clear(context: Context, data: Map<String, String>) {
    val at = data["at"]?.toLongOrNull()
    if (at == null || data["environmentId"].isNullOrBlank() || data["threadId"].isNullOrBlank()) return
    val tag = threadTag(data)
    if (advance(context, tag, at, true)) {
      ExpoPresentationDelegate(context).dismissNotifications(listOf(tag))
    }
  }

  /** A result nobody is waiting on. A verdict was asked for, so it still alerts. */
  private fun isQuiet(data: Map<String, String>) =
    data["kind"] == "completed" && data.containsKey("at") &&
      data["attention"] != "1" && !data.containsKey("outcome")

  internal fun prepare(context: Context, data: Map<String, String>): Notification? {
    val event = data["eventId"].orEmpty()
    val environment = data["environmentId"].orEmpty()
    val thread = data["threadId"].orEmpty()
    val kind = data["kind"]
    // A usage reset belongs to an account, not a thread.
    val usage = kind == "usageReset"
    val hasTarget = environment.isNotBlank() && (usage || thread.isNotBlank())
    if (!digest.matches(event) || !hasTarget ||
      kind !in labels
    ) {
      return null
    }
    val run = when (kind) {
      "completed", "failed", "progress" -> data["runId"]?.takeIf(digest::matches)
      else -> null
    }
    val at = data["at"]?.toLongOrNull()?.takeUnless { usage }
    val tag = when {
      at != null -> threadTag(data)
      run == null -> "ultra-event:$event"
      else -> "ultra-run:$run"
    }
    val group = data["groupId"]?.takeIf(digest::matches)?.let { "ultra-project:$it" }
    val terminal = run != null && kind != "progress"
    val path = "/threads/${Uri.encode(environment)}/${Uri.encode(thread)}"
    return when {
      !remember(context, event, run, terminal) -> null
      at != null && !advance(context, tag, at, false) -> null
      !usage && AgentNotifications.isThreadVisible(path) -> {
        if (terminal || at != null) ExpoPresentationDelegate(context).dismissNotifications(listOf(tag))
        null
      }
      else -> {
        val content = NotificationContent.Builder()
          .setBody(JSONObject(data.filterKeys { it in routingKeys }))
          .setAutoDismiss(true)
          .setGroup(group)
          .build()
        Notification(NotificationRequest(tag, content, null))
      }
    }
  }

  private fun notificationIcon(context: Context): Int =
    context.packageManager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
      .metaData?.getInt("expo.modules.notifications.default_notification_icon")
      ?.takeIf { it != 0 } ?: context.applicationInfo.icon.takeIf { it != 0 }
      ?: R.drawable.agent_activity_mark

  internal fun render(
    context: Context,
    notification: Notification,
    data: Map<String, String>
  ): android.app.Notification {
    val icon = notificationIcon(context)
    val kind = data["kind"]
    val open = NotificationsService.createNotificationResponseIntent(
      context,
      notification,
      NotificationAction(NotificationResponse.DEFAULT_ACTION_IDENTIFIER, null, true)
    )
    val (titleId, messageId) = labels.getValue(data.getValue("kind"))
    val verdict = when (data["outcome"]) {
      "passed" -> R.string.ultra_passed
      "failed" -> R.string.ultra_failed
      "blocked" -> R.string.ultra_blocked
      else -> null
    }
    val limit = listOfNotNull(data["provider"]?.take(40), data["window"]?.take(40))
      .joinToString(" · ").takeIf { kind == "usageReset" && it.isNotEmpty() }
    val message = limit ?: context.getString(
      when {
        verdict != null -> R.string.ultra_proof
        kind == "completed" && data["attention"] == "1" -> R.string.ultra_question_message
        else -> messageId
      }
    )
    val attention = kind == "completed" && data["attention"] == "1"
    val threadTitle = data["threadTitle"]?.take(80)
    val state = if (attention) R.string.ultra_state_needs_you else states[kind]
    val title = when {
      verdict != null ->
        listOfNotNull(context.getString(verdict), data["check"]?.take(64)).joinToString(" · ")
      threadTitle != null && state != null -> "${context.getString(state)} · $threadTitle"
      attention -> context.getString(R.string.ultra_question_title)
      else -> context.getString(titleId)
    }
    val channel = if (isQuiet(data)) RESULTS_CHANNEL else CHANNEL
    val detail = data["detail"]?.take(180)
    val group = notification.notificationRequest.content.group
    val publicVersion = NotificationCompat.Builder(context, channel)
      .setSmallIcon(icon)
      .setContentTitle("Ultra Code")
      .setContentText(context.getString(R.string.ultra_alerts))
      .build()
    val builder = NotificationCompat.Builder(context, channel)
      .setSmallIcon(icon)
      .setContentTitle(title)
      .setContentText(detail ?: message)
      .setSubText(data["project"]?.take(80))
      .setAutoCancel(true)
      .setContentIntent(open)
      .setVisibility(visibility(data))
      .setPublicVersion(publicVersion)
      .setStyle(
        NotificationCompat.BigTextStyle().bigText(
          if (verdict != null || threadTitle != null) detail ?: message else listOfNotNull(message, detail).joinToString("\n")
        )
      )
    if (group != null) {
      builder.setGroup(group)
        .setDeleteIntent(
          NotificationsService.createGroupedNotificationDeletedIntent(context, notification)
        )
    }
    if (kind == "progress") showProgress(builder, data)
    if (kind == "completed") {
      thumbnail(data["image"])?.let {
        builder.setStyle(
          NotificationCompat.BigPictureStyle().bigPicture(it).setSummaryText(detail ?: message)
        )
      }
    }
    if (kind == "question" && data["replyable"] == "1" && !data["requestId"].isNullOrBlank()) {
      builder.addAction(replyAction(context, notification))
    }
    if (verdict != null && digest.matches(data["runId"].orEmpty())) {
      val retry = NotificationsService.createNotificationResponseIntent(
        context,
        notification,
        NotificationAction("ultra.recheck", context.getString(R.string.ultra_retry), true)
      )
      builder.addAction(
        NotificationCompat.Action.Builder(0, context.getString(R.string.ultra_retry), retry)
          .setAuthenticationRequired(true).build()
      )
    }
    if (kind == "failed" && verdict == null && !data["botId"].isNullOrBlank()) {
      val investigate = NotificationsService.createNotificationResponseIntent(
        context,
        notification,
        NotificationAction(
          "ultra.bot.investigate",
          context.getString(R.string.ultra_bot_investigate),
          true
        )
      )
      builder.addAction(
        NotificationCompat.Action.Builder(0, context.getString(R.string.ultra_bot_investigate), investigate)
          .setAuthenticationRequired(true).build()
      )
      val pause = NotificationsService.createNotificationResponseIntent(
        context,
        notification,
        NotificationAction(
          "ultra.bot.pause",
          context.getString(R.string.ultra_bot_pause),
          true
        )
      )
      builder.addAction(
        NotificationCompat.Action.Builder(0, context.getString(R.string.ultra_bot_pause), pause)
          .setAuthenticationRequired(true).build()
      )
    }
    val label = when {
      kind == "usageReset" -> null
      verdict != null -> R.string.ultra_proof
      kind == "approval" -> R.string.ultra_review
      else -> R.string.ultra_open_thread
    }
    if (label != null) {
      builder.addAction(
        NotificationCompat.Action.Builder(0, context.getString(label), open)
          .setAuthenticationRequired(true).build()
      )
    }
    return builder.build()
  }

  // PRIVATE alone can expose content on devices configured to show every lock-screen detail.
  private fun visibility(data: Map<String, String>): Int {
    val hasPreview =
      listOf("check", "detail", "project", "image", "threadTitle").any(data::containsKey)
    val unprotectedReply = Build.VERSION.SDK_INT < 31 && data["replyable"] == "1"
    return if (hasPreview ||
      unprotectedReply
    ) {
      NotificationCompat.VISIBILITY_SECRET
    } else {
      NotificationCompat.VISIBILITY_PRIVATE
    }
  }

  private fun showProgress(builder: NotificationCompat.Builder, data: Map<String, String>) {
    val total = data["progressTotal"]?.toIntOrNull()?.takeIf { it > 0 }
    val current = data["progressCurrent"]?.toIntOrNull()?.takeIf { it in 0..(total ?: -1) }
    builder.setProgress(total ?: 0, current ?: 0, current == null)
      .setSilent(true).setOnlyAlertOnce(true).setTimeoutAfter(2 * 60 * 60 * 1000L)
  }

  private fun replyAction(context: Context, notification: Notification): NotificationCompat.Action {
    val label = context.getString(R.string.ultra_reply)
    val intent = NotificationsService.createNotificationResponseIntent(
      context,
      notification,
      TextInputNotificationAction("ultra.reply", label, true, label)
    )
    val input = RemoteInput.Builder(
      NotificationsService.USER_TEXT_RESPONSE_KEY
    ).setLabel(label).build()
    return NotificationCompat.Action.Builder(0, label, intent).addRemoteInput(input)
      .setAuthenticationRequired(true).setAllowGeneratedReplies(false).build()
  }

  private fun thumbnail(encoded: String?): Bitmap? {
    if (encoded == null || encoded.length > 1800) return null
    return try {
      val bytes = Base64.decode(encoded, Base64.NO_WRAP)
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
      if (bounds.outMimeType == "image/jpeg" && bounds.outWidth in 1..112 &&
        bounds.outHeight in 1..112
      ) {
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
      } else {
        null
      }
    } catch (_: IllegalArgumentException) {
      null
    }
  }
}
