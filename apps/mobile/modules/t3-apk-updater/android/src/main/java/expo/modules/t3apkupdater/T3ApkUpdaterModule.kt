package expo.modules.t3apkupdater

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.content.FileProvider
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.Executors

private const val MAX_REDIRECTS = 10
private const val CONNECT_TIMEOUT_MS = 20_000
private const val READ_TIMEOUT_MS = 60_000
private const val PROGRESS_INTERVAL_MS = 120L

class T3ApkUpdaterModule : Module() {
  private val downloadExecutor = Executors.newSingleThreadExecutor()

  override fun definition() = ModuleDefinition {
    Name("T3ApkUpdater")

    Events("onDownloadProgress")

    Function("canRequestPackageInstalls") {
      val context = appContext.reactContext ?: return@Function false
      Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
        context.packageManager.canRequestPackageInstalls()
    }

    Function("openUnknownSourcesSettings") {
      val context = appContext.reactContext ?: return@Function false
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return@Function true
      try {
        val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
          data = Uri.parse("package:${context.packageName}")
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
        true
      } catch (_: ActivityNotFoundException) {
        false
      }
    }

    AsyncFunction("downloadApk") { url: String, expectedSha256: String?, promise: Promise ->
      val context = appContext.reactContext
      if (context == null) {
        promise.reject("E_NO_CONTEXT", "Android context is unavailable.", null)
        return@AsyncFunction
      }
      downloadExecutor.execute {
        val updatesDir = File(context.cacheDir, "t3-updates").apply { mkdirs() }
        val partFile = File(updatesDir, "update.apk.part")
        val finalFile = File(updatesDir, "update.apk")
        var connection: HttpURLConnection? = null
        try {
          connection = openFollowingRedirects(url)
          val statusCode = connection.responseCode
          if (statusCode !in 200..299) {
            throw IOException("Download failed with HTTP $statusCode.")
          }
          val totalBytes = connection.contentLengthLong
          val digest = MessageDigest.getInstance("SHA-256")
          var downloadedBytes = 0L
          var lastEmitMs = 0L

          connection.inputStream.use { input ->
            FileOutputStream(partFile).use { output ->
              val buffer = ByteArray(64 * 1024)
              while (true) {
                val read = input.read(buffer)
                if (read <= 0) break
                output.write(buffer, 0, read)
                digest.update(buffer, 0, read)
                downloadedBytes += read
                val now = SystemClock.elapsedRealtime()
                if (now - lastEmitMs >= PROGRESS_INTERVAL_MS) {
                  lastEmitMs = now
                  emitProgress(downloadedBytes, totalBytes)
                }
              }
              output.fd.sync()
            }
          }
          emitProgress(downloadedBytes, if (totalBytes > 0) totalBytes else downloadedBytes)

          val normalizedExpected = expectedSha256?.trim()?.lowercase().orEmpty()
          if (normalizedExpected.isNotEmpty()) {
            val actualSha256 = digest.digest().joinToString("") { "%02x".format(it) }
            if (actualSha256 != normalizedExpected) {
              partFile.delete()
              throw IOException("Downloaded APK checksum mismatch.")
            }
          }

          if (finalFile.exists()) finalFile.delete()
          if (!partFile.renameTo(finalFile)) {
            throw IOException("Could not finalize downloaded APK.")
          }
          promise.resolve(finalFile.absolutePath)
        } catch (error: Exception) {
          partFile.delete()
          promise.reject("E_DOWNLOAD_FAILED", error.message ?: "APK download failed.", error)
        } finally {
          connection?.disconnect()
        }
      }
    }

    Function("installApk") { filePath: String ->
      val context = appContext.reactContext ?: return@Function false
      val apkFile = File(filePath)
      if (!apkFile.exists()) return@Function false
      val uri = FileProvider.getUriForFile(
        context,
        "${context.packageName}.t3apkupdater.fileprovider",
        apkFile,
      )
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, "application/vnd.android.package-archive")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      context.startActivity(intent)
      true
    }
  }

  private fun emitProgress(downloadedBytes: Long, totalBytes: Long) {
    val progress =
      if (totalBytes > 0L) (downloadedBytes.toDouble() / totalBytes.toDouble()).coerceIn(0.0, 1.0)
      else -1.0
    sendEvent(
      "onDownloadProgress",
      mapOf(
        "downloadedBytes" to downloadedBytes.toDouble(),
        "totalBytes" to totalBytes.toDouble(),
        "progress" to progress,
      ),
    )
  }

  private fun openFollowingRedirects(initialUrl: String): HttpURLConnection {
    var currentUrl = initialUrl
    repeat(MAX_REDIRECTS) {
      val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
        instanceFollowRedirects = false
        connectTimeout = CONNECT_TIMEOUT_MS
        readTimeout = READ_TIMEOUT_MS
        requestMethod = "GET"
        setRequestProperty("Accept", "application/octet-stream")
      }
      val code = conn.responseCode
      if (code in setOf(301, 302, 303, 307, 308)) {
        val location = conn.getHeaderField("Location")
        conn.disconnect()
        if (location.isNullOrBlank()) {
          throw IOException("Redirect without Location header (HTTP $code).")
        }
        currentUrl = URL(URL(currentUrl), location).toString()
      } else {
        return conn
      }
    }
    throw IOException("Too many redirects while downloading APK.")
  }
}
