package expo.modules.t3agentnotifications

import android.app.Notification
import android.app.NotificationManager
import android.graphics.Bitmap
import android.os.Bundle
import android.util.Base64
import androidx.core.app.RemoteInput
import androidx.lifecycle.Lifecycle
import expo.modules.notifications.notifications.model.NotificationResponse
import expo.modules.notifications.notifications.model.TextInputNotificationResponse
import expo.modules.notifications.service.NotificationsService
import java.io.ByteArrayOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], manifest = Config.NONE)
class UltraAlertsTest : AgentNotificationsFixture() {
  private fun payload(kind: String, event: String) = mapOf(
    "rich" to "1", "eventId" to event.repeat(64), "kind" to kind,
    "environmentId" to "environment", "threadId" to "thread", "groupId" to "c".repeat(64),
    "title" to "Private title", "message" to "Private message", "project" to "Private project",
    "detail" to "Private detail"
  )

  private fun render(data: Map<String, String>): Notification =
    UltraAlerts.render(context, requireNotNull(UltraAlerts.prepare(context, data)), data)

  @Test
  fun inlineReplyRetainsTheExactRequestWithoutForwardingPrivatePreviews() {
    val question = payload("question", "1") + mapOf("replyable" to "1", "requestId" to "q1")
    val alert = render(question)
    val reply = alert.actions.first()
    assertTrue(reply.isAuthenticationRequired)
    assertEquals(NotificationsService.USER_TEXT_RESPONSE_KEY, reply.remoteInputs.single().resultKey)
    val intent = shadowOf(reply.actionIntent).savedIntent
    val key = NotificationsService.USER_TEXT_RESPONSE_KEY
    RemoteInput.addResultsToIntent(
      arrayOf(RemoteInput.Builder(key).build()),
      intent,
      Bundle().apply {
        putString(key, "my answer")
      }
    )
    val response = NotificationsService.getNotificationResponseFromBroadcastIntent(intent)
    assertEquals("ultra.reply", response.actionIdentifier)
    assertEquals("my answer", (response as TextInputNotificationResponse).userText)
    val body = requireNotNull(response.notification.notificationRequest.content.body)
    assertEquals("q1", body.getString("requestId"))
    assertEquals("thread", body.getString("threadId"))
    assertFalse(body.has("detail"))
    assertFalse(body.has("project"))
    assertNull(UltraAlerts.prepare(context, question))
    assertNull(render(payload("question", "2")).actions.single().remoteInputs)
  }

  @Test
  fun reviewOnlyOpensTheRequestAndRedactsAllPublicContent() {
    val alert = render(payload("approval", "a") + ("requestId" to "a1"))
    assertEquals(Notification.VISIBILITY_SECRET, alert.visibility)
    val generic = render(payload("approval", "b") - "project" - "detail")
    assertEquals(Notification.VISIBILITY_PRIVATE, generic.visibility)
    assertEquals(
      context.getString(R.string.ultra_approval_title),
      alert.extras.getString(Notification.EXTRA_TITLE)
    )
    assertEquals(
      context.getString(R.string.ultra_approval_message),
      generic.extras.getString(Notification.EXTRA_TEXT)
    )
    assertNull(alert.publicVersion.actions)
    assertFalse(alert.publicVersion.extras.toString().contains("Private"))
    val review = alert.actions.single()
    assertTrue(review.isAuthenticationRequired)
    val intent = shadowOf(review.actionIntent).savedIntent
    val response = NotificationsService.getNotificationResponseFromBroadcastIntent(intent)
    assertEquals(NotificationResponse.DEFAULT_ACTION_IDENTIFIER, response.actionIdentifier)
    assertEquals(
      "a1",
      response.notification.notificationRequest.content.body?.getString("requestId")
    )
  }

  @Test
  fun outcomeActionsRetainTheRunWithoutForwardingEvidence() {
    val run = "b".repeat(64)
    val data = payload("failed", "e") + mapOf(
      "runId" to run, "outcome" to "failed", "check" to "Restore audio", "proofMessageId" to "report-1"
    )
    val alert = render(data)
    assertEquals(2, alert.actions.size)
    assertTrue(alert.actions.all { it.isAuthenticationRequired })
    assertEquals("Private detail", alert.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString())
    val retry = NotificationsService.getNotificationResponseFromBroadcastIntent(
      shadowOf(alert.actions.first().actionIntent).savedIntent
    )
    assertEquals("ultra.recheck", retry.actionIdentifier)
    val body = requireNotNull(retry.notification.notificationRequest.content.body)
    assertEquals(run, body.getString("runId"))
    assertEquals("failed", body.getString("outcome"))
    assertEquals("report-1", body.getString("proofMessageId"))
    assertFalse(body.has("detail"))
    assertFalse(body.has("check"))
    assertFalse(alert.actions.first().actionIntent == alert.actions.last().actionIntent)
    assertNull(UltraAlerts.prepare(context, data))
  }

  @Test
  fun progressSharesTheTerminalTagAndCannotReplaceALaterFailure() {
    val run = "runId" to "f".repeat(64)
    val data = payload("progress", "1") + run +
      mapOf("progressCurrent" to "2", "progressTotal" to "3")
    val request = requireNotNull(UltraAlerts.prepare(context, data))
    val progress = UltraAlerts.render(context, request, data)
    assertEquals(2, progress.extras.getInt(Notification.EXTRA_PROGRESS))
    assertEquals(3, progress.extras.getInt(Notification.EXTRA_PROGRESS_MAX))
    val failure = payload("failed", "2") + run
    val result = requireNotNull(UltraAlerts.prepare(context, failure))
    assertEquals(request.notificationRequest.identifier, result.notificationRequest.identifier)
    val alert = UltraAlerts.render(context, result, failure)
    assertEquals(
      "${context.getString(R.string.ultra_failed_message)}\nPrivate detail",
      alert.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString()
    )
    assertEquals(progress.group, alert.group)
    assertEquals("ultra-project:" + "c".repeat(64), alert.group)
    assertNull(UltraAlerts.prepare(context, payload("progress", "3") + run))
  }

  @Test
  @GraphicsMode(GraphicsMode.Mode.NATIVE)
  fun validImageExpandsAndInvalidImageFallsBackToText() {
    val out = ByteArrayOutputStream()
    Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888).compress(Bitmap.CompressFormat.JPEG, 50, out)
    val preview = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    val picture = render(payload("completed", "d") + ("image" to preview))
    assertEquals(
      Notification.BigPictureStyle::class.java.name,
      picture.extras.getString(Notification.EXTRA_TEMPLATE)
    )
    val fallback = render(payload("completed", "e") + ("image" to "invalid"))
    assertEquals(
      Notification.BigTextStyle::class.java.name,
      fallback.extras.getString(Notification.EXTRA_TEMPLATE)
    )
  }

  @Test
  fun usageResetsNeedNoThreadAndHideTheAccountFromTheLockScreen() {
    val reset = mapOf(
      "rich" to "1", "eventId" to "9".repeat(64), "kind" to "usageReset",
      "environmentId" to "environment", "groupId" to "c".repeat(64),
      "provider" to "Codex", "window" to "Weekly", "project" to "dev@example.com"
    )
    val alert = render(reset)
    assertEquals(
      context.getString(R.string.ultra_usage_reset_title),
      alert.extras.getString(Notification.EXTRA_TITLE)
    )
    assertEquals("Codex · Weekly", alert.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
    assertEquals(Notification.VISIBILITY_SECRET, alert.visibility)
    assertNull(alert.actions)
    val generic = render(reset - "provider" - "window" - "project" + ("eventId" to "8".repeat(64)))
    assertEquals(Notification.VISIBILITY_PRIVATE, generic.visibility)
    assertEquals(
      context.getString(R.string.ultra_usage_reset_message),
      generic.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
    )
    assertNull(UltraAlerts.prepare(context, reset))
    assertNull(UltraAlerts.prepare(context, payload("approval", "7") - "threadId"))
  }

  @Test
  fun foregroundSuppressionIsScopedToTheVisibleThreadAndSurvivesRetries() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val approval = payload("approval", "a")
    assertNull(UltraAlerts.prepare(context, approval))
    AgentNotifications.setThreadOnScreen("/threads/environment/other")
    assertNull(UltraAlerts.prepare(context, approval))
    assertTrue(UltraAlerts.prepare(context, payload("question", "b")) != null)
  }

  private fun threadAlert(kind: String, event: String, at: Long) = payload(kind, event) + mapOf(
    "runId" to event.repeat(64),
    "at" to at.toString(),
    "threadTitle" to "Garden plan"
  )

  @Test
  fun oneThreadKeepsOneAlertAndIgnoresPushesThatArriveLate() {
    val first = requireNotNull(UltraAlerts.prepare(context, threadAlert("completed", "1", 100)))
    val next = requireNotNull(UltraAlerts.prepare(context, threadAlert("failed", "2", 200)))
    assertEquals(first.notificationRequest.identifier, next.notificationRequest.identifier)
    assertNull(UltraAlerts.prepare(context, threadAlert("completed", "3", 150)))
    val other = threadAlert("completed", "4", 150) + ("threadId" to "other")
    assertFalse(
      requireNotNull(UltraAlerts.prepare(context, other)).notificationRequest.identifier ==
        next.notificationRequest.identifier
    )
  }

  @Test
  fun readingAThreadRemovesItsAlertButNotANewerOne() {
    val manager = context.getSystemService(NotificationManager::class.java)
    val clear = mapOf("kind" to "clear", "environmentId" to "environment", "threadId" to "thread")
    val data = threadAlert("completed", "1", 200)
    val request = requireNotNull(UltraAlerts.prepare(context, data))
    manager.notify(
      request.notificationRequest.identifier,
      0,
      UltraAlerts.render(context, request, data)
    )
    UltraAlerts.clear(context, clear + ("at" to "199"))
    assertEquals(1, manager.activeNotifications.size)
    UltraAlerts.clear(context, clear + ("at" to "200"))
    assertEquals(0, manager.activeNotifications.size)
    // The alert this read answered can still be in flight.
    assertNull(UltraAlerts.prepare(context, threadAlert("completed", "2", 200)))
    assertTrue(UltraAlerts.prepare(context, threadAlert("completed", "3", 201)) != null)
  }

  @Test
  fun onlyFinishedResultsNobodyIsWaitingOnAreSilent() {
    fun title(alert: Notification) = alert.extras.getString(Notification.EXTRA_TITLE)
    val done = render(threadAlert("completed", "1", 1))
    assertEquals("agent-results", done.channelId)
    assertEquals("${context.getString(R.string.ultra_state_done)} · Garden plan", title(done))
    assertEquals("Private detail", done.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString())
    assertEquals(Notification.VISIBILITY_SECRET, done.visibility)
    val asking = render(threadAlert("completed", "2", 2) + ("attention" to "1"))
    assertEquals("agent-alerts", asking.channelId)
    assertEquals("${context.getString(R.string.ultra_state_needs_you)} · Garden plan", title(asking))
    assertEquals("agent-alerts", render(threadAlert("failed", "3", 3)).channelId)
    assertEquals(
      "agent-alerts",
      render(threadAlert("completed", "4", 4) + ("outcome" to "passed")).channelId
    )
    val older = render(payload("completed", "5") + ("runId" to "5".repeat(64)))
    assertEquals("agent-alerts", older.channelId)
  }
}
