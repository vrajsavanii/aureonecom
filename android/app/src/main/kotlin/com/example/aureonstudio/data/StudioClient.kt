package com.example.aureonstudio.data

import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.Settings
import android.util.LruCache
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID

class ConfigStore(context: Context) {
    private val prefs = context.getSharedPreferences("aureon_studio_prefs", Context.MODE_PRIVATE)

    companion object {
        internal fun sanitizeToken(raw: String): String =
            raw.trim()
                .removePrefix("Bearer ")
                .removePrefix("bearer ")
                .trim()
                .trim('"', '\'')
                .trim()

        internal fun parsePairingConfig(raw: String, prev: ConnConfig): ConnConfig {
            val trimmed = raw.trim()
            if (!trimmed.startsWith("{")) {
                val tok = sanitizeToken(trimmed)
                require(tok.length >= 16 && !tok.contains(' ') && !tok.contains('\n')) {
                    "Paste Pairing JSON or a valid Access Key"
                }
                return prev.copy(token = tok)
            }
            val obj = JSONObject(trimmed)
            return prev.copy(
                cloudUrl = obj.optString("cloudUrl", prev.cloudUrl).trim().trimEnd('/').ifEmpty { ConnConfig.DEFAULT_CLOUD_URL },
                token = sanitizeToken(obj.optString("token", prev.token)),
                lanUrl = obj.optString("lanUrl", prev.lanUrl).trim().trimEnd('/'),
                tunnelUrl = obj.optString("tunnelUrl", prev.tunnelUrl).trim().trimEnd('/'),
            )
        }

        internal fun exportPairingJson(cfg: ConnConfig): String = JSONObject()
            .put("cloudUrl", cfg.cloudUrl.trim().trimEnd('/').ifEmpty { ConnConfig.DEFAULT_CLOUD_URL })
            .put("token", sanitizeToken(cfg.token))
            .toString()
    }

    fun load(): ConnConfig = ConnConfig(
        cloudUrl = prefs.getString("cloud_url", ConnConfig.DEFAULT_CLOUD_URL) ?: ConnConfig.DEFAULT_CLOUD_URL,
        token = sanitizeToken(prefs.getString("token", "") ?: ""),
        lanUrl = prefs.getString("lan_url", "") ?: "",
        tunnelUrl = prefs.getString("tunnel_url", "") ?: "",
        customDirectUrl = prefs.getString("custom_direct_url", "") ?: "",
    )

    fun save(cfg: ConnConfig) {
        prefs.edit()
            .putString("cloud_url", cfg.cloudUrl.trim().trimEnd('/').ifEmpty { ConnConfig.DEFAULT_CLOUD_URL })
            .putString("token", sanitizeToken(cfg.token))
            .putString("lan_url", cfg.lanUrl.trim().trimEnd('/'))
            .putString("tunnel_url", cfg.tunnelUrl.trim().trimEnd('/'))
            .putString("custom_direct_url", cfg.customDirectUrl.trim().trimEnd('/'))
            .apply()
    }

    fun parsePairingJson(raw: String): ConnConfig = parsePairingConfig(raw, load())
}

class OverviewCacheStore(context: Context) {
    private val file = File(context.filesDir, "aureon_overview_cache.json")

    fun saveRaw(jsonText: String) {
        runCatching { file.writeText(jsonText, Charsets.UTF_8) }
    }

    fun clear() {
        runCatching { if (file.exists()) file.delete() }
    }

    fun load(client: StudioClient): StudioOverview? {
        if (!file.exists()) return null
        return runCatching {
            val raw = file.readText(Charsets.UTF_8)
            if (raw.isBlank()) return null
            val j = JSONObject(raw)
            client.parseOverviewSnapshot(
                j = j,
                mode = RouteMode.CLOUD_STUDIO,
                activePcUrl = null,
                cloud = CloudHealthSummary(ok = true),
            ).copy(pcOnline = false, cloudStudioEnabled = true)
        }.getOrNull()
    }
}

class LocalChatStore(context: Context) {
    private val file = File(context.filesDir, "aureon_chat_threads.json")

    fun loadThreads(): List<LocalChatThread> {
        if (!file.exists()) return listOf(newThread())
        return runCatching {
            val arr = JSONArray(file.readText(Charsets.UTF_8))
            buildList {
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    val id = o.optString("id").ifBlank { continue }
                    val title = o.optString("title", "New chat")
                    val updatedAt = o.optLong("updatedAt", System.currentTimeMillis())
                    val msgs = StudioClient.parseChat(o.optJSONArray("messages"))
                    add(LocalChatThread(id = id, title = title, updatedAt = updatedAt, messages = msgs))
                }
            }.ifEmpty { listOf(newThread()) }
        }.getOrElse { listOf(newThread()) }
    }

    fun saveThreads(threads: List<LocalChatThread>) {
        runCatching {
            val arr = JSONArray()
            for (t in threads.take(50)) {
                val msgArr = JSONArray()
                for (m in t.messages.takeLast(80)) {
                    val actArr = JSONArray()
                    for (a in m.actions) {
                        actArr.put(
                            JSONObject()
                                .put("tool", a.tool)
                                .put("ok", a.ok)
                                .put("summary", a.summary),
                        )
                    }
                    msgArr.put(
                        JSONObject()
                            .put("id", m.id)
                            .put("role", m.role)
                            .put("text", m.text)
                            .put("createdAt", m.createdAt)
                            .put("actions", actArr),
                    )
                }
                arr.put(
                    JSONObject()
                        .put("id", t.id)
                        .put("title", t.title)
                        .put("updatedAt", t.updatedAt)
                        .put("messages", msgArr),
                )
            }
            file.writeText(arr.toString(), Charsets.UTF_8)
        }
    }

    companion object {
        fun newThread(title: String = "New chat"): LocalChatThread = LocalChatThread(
            id = "chat_${UUID.randomUUID()}",
            title = title,
            updatedAt = System.currentTimeMillis(),
            messages = emptyList(),
        )

        fun deriveTitle(firstPrompt: String): String {
            val clean = firstPrompt.replace(Regex("\\s+"), " ").trim()
            return if (clean.length <= 34) clean else "${clean.take(31).trimEnd()}…"
        }
    }
}

object MediaLoader {
    private val bitmapCache = object : LruCache<String, Bitmap>(32 * 1024) {
        override fun sizeOf(key: String, value: Bitmap): Int = (value.byteCount / 1024).coerceAtLeast(1)
    }

    fun cachedBitmap(key: String): Bitmap? = bitmapCache.get(key)

    suspend fun loadBitmap(
        pcUrl: String?,
        relUrl: String,
        token: String,
        proxyUrl: String? = null,
    ): Bitmap? = withContext(Dispatchers.IO) {
        val cleanRel = relUrl.trim()
        val isAbsolute = cleanRel.startsWith("http://") || cleanRel.startsWith("https://")
        if (!isAbsolute && pcUrl.isNullOrBlank() && proxyUrl.isNullOrBlank()) return@withContext null
        val candidates = buildList {
            if (cleanRel.isNotBlank() && (isAbsolute || !pcUrl.isNullOrBlank())) {
                add(StudioClient.resolveMediaUrl(pcUrl, cleanRel, token = null) to (!isAbsolute))
            }
            if (!proxyUrl.isNullOrBlank()) {
                add(proxyUrl.trim() to true)
            }
        }
        for ((targetUrl, _) in candidates) {
            bitmapCache.get(targetUrl)?.let { return@withContext it }
        }

        for ((targetUrl, sendAuth) in candidates) {
            val bmp = runCatching {
                val conn = (URL(targetUrl).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 6_000
                    readTimeout = 18_000
                    if (sendAuth && token.isNotBlank()) setRequestProperty("Authorization", "Bearer $token")
                }
                try {
                    if (conn.responseCode !in 200..299) return@runCatching null
                    val bytes = conn.inputStream.use { it.readBytes() }
                    val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
                    var sample = 1
                    while (opts.outWidth / sample > 1280 || opts.outHeight / sample > 1280) sample *= 2
                    val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sample }
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts)
                } finally {
                    conn.disconnect()
                }
            }.getOrNull()
            if (bmp != null) {
                bitmapCache.put(targetUrl, bmp)
                return@withContext bmp
            }
        }
        null
    }
}

data class CloudProbeResult(
    val cfg: ConnConfig,
    val pcOnlineFromCloud: Boolean,
    val cloudHealth: CloudHealthSummary,
    val fallbackSnapshot: StudioOverview?,
    val cloudStudioEnabled: Boolean = false,
    val hasGithubRunner: Boolean = false,
)

class StudioClient {

    companion object {
        const val GITHUB_VERSION_URL = "https://raw.githubusercontent.com/vrajsavanii/aureonecom/main/mobile-version.json"
        const val GITHUB_APK_URL = "https://github.com/vrajsavanii/aureonecom/raw/main/Aureon-Studio.apk"

        internal fun resolvePoolCounts(
            readyCount: Int?,
            total: Int?,
            usedCount: Int?,
            legacyAvailable: Int? = null,
            legacyTotal: Int? = null,
            legacyUsed: Int? = null,
        ): Triple<Int, Int, Int> = Triple(
            legacyAvailable ?: readyCount ?: 0,
            legacyTotal ?: total ?: 0,
            legacyUsed ?: usedCount ?: 0,
        )

        internal fun parseAppVersion(obj: JSONObject?, source: String): AppVersionInfo? {
            if (obj == null) return null
            val code = obj.optInt("versionCode", 0)
            if (code <= 0) return null
            return AppVersionInfo(
                versionCode = code,
                versionName = obj.optString("versionName", "$code.0").ifBlank { "$code.0" },
                notes = obj.optString("notes", "").takeIf { it != "null" }.orEmpty(),
                apkUrl = obj.optString("apkUrl", GITHUB_APK_URL).ifBlank { GITHUB_APK_URL },
                sizeBytes = obj.optLong("sizeBytes", 0L),
                source = source,
            )
        }

        fun getInstalledAppVersion(context: Context): Pair<Int, String> {
            return runCatching {
                @Suppress("DEPRECATION")
                val info = context.packageManager.getPackageInfo(context.packageName, 0)
                val code = PackageInfoCompat.getLongVersionCode(info).toInt()
                val name = info.versionName ?: "$code.0"
                code to name
            }.getOrDefault(1 to "1.0")
        }

        internal fun resolveMediaUrl(pcUrl: String?, relUrl: String, token: String?): String {
            val clean = relUrl.trim()
            if (clean.startsWith("http://") || clean.startsWith("https://")) return clean
            val base = (pcUrl ?: "").trim().trimEnd('/')
            val pathPart = if (clean.startsWith("/")) clean else "/$clean"
            if (token.isNullOrBlank()) return "$base$pathPart"
            val sep = if (pathPart.contains("?")) "&" else "?"
            return "$base$pathPart${sep}token=${Uri.encode(token.trim())}"
        }

        internal fun formatDurationMs(ms: Long): String {
            val totalSec = (ms / 1000L).coerceAtLeast(0L)
            val h = totalSec / 3600L
            val m = (totalSec % 3600L) / 60L
            val s = totalSec % 60L
            return if (h > 0) String.format("%dh %02dm", h, m) else String.format("%02d:%02d", m, s)
        }

        internal fun buildJobTimingLine(
            phase: String,
            elapsedMs: Long,
            estTotalMs: Long,
            estimateSamples: Int,
            hasStart: Boolean,
        ): String? = when {
            phase == "done" && elapsedMs > 0L -> "Completed in ${formatDurationMs(elapsedMs)}"
            phase == "error" && elapsedMs > 0L -> "Stopped at ${formatDurationMs(elapsedMs)}"
            (phase == "running" || phase == "queued") && hasStart -> {
                val remaining = (estTotalMs - elapsedMs).coerceAtLeast(0L)
                val basis = if (estimateSamples > 0) "Avg of $estimateSamples" else "Est."
                if (remaining > 0L) {
                    "Elapsed ${formatDurationMs(elapsedMs)} · ~${formatDurationMs(remaining)} left ($basis: ${formatDurationMs(estTotalMs)})"
                } else {
                    "Elapsed ${formatDurationMs(elapsedMs)} · Finishing ($basis: ${formatDurationMs(estTotalMs)})"
                }
            }
            else -> null
        }

        internal fun resolveShareOrDownloadUrl(item: MediaFileItem?): String? {
            if (item == null) return null
            return item.downloadUrl?.takeIf { it.isNotBlank() }
                ?: item.driveViewUrl?.takeIf { it.isNotBlank() }
                ?: item.proxyUrl?.takeIf { it.isNotBlank() }
                ?: item.url.takeIf { it.startsWith("http://") || it.startsWith("https://") }
        }

        internal fun parseChat(arr: JSONArray?): List<ChatMsg> {
            if (arr == null) return emptyList()
            return buildList {
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    val actArr = o.optJSONArray("actions")
                    val actions = buildList {
                        if (actArr != null) {
                            for (j in 0 until actArr.length()) {
                                val a = actArr.optJSONObject(j) ?: continue
                                add(
                                    ChatActionItem(
                                        tool = a.optString("tool", ""),
                                        ok = a.optBoolean("ok", true),
                                        summary = a.optString("summary", ""),
                                    ),
                                )
                            }
                        }
                    }
                    add(
                        ChatMsg(
                            id = o.optString("id", "$i"),
                            role = o.optString("role", "assistant"),
                            text = o.optString("text", ""),
                            createdAt = o.optString("createdAt", ""),
                            actions = actions,
                        ),
                    )
                }
            }
        }
    }

    private fun httpRequest(
        urlStr: String,
        method: String = "GET",
        token: String = "",
        jsonBody: JSONObject? = null,
        connectTimeoutMs: Int = 4_000,
        readTimeoutMs: Int = 25_000,
    ): JSONObject {
        var attempt = 0
        while (true) {
            try {
                return httpRequestOnce(urlStr, method, token, jsonBody, connectTimeoutMs, readTimeoutMs)
            } catch (err: IOException) {
                if (method == "GET" && attempt == 0) {
                    attempt++
                    Thread.sleep(160)
                    continue
                }
                throw err
            }
        }
    }

    private fun httpRequestOnce(
        urlStr: String,
        method: String,
        token: String,
        jsonBody: JSONObject?,
        connectTimeoutMs: Int,
        readTimeoutMs: Int,
    ): JSONObject {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            this.connectTimeout = connectTimeoutMs
            this.readTimeout = readTimeoutMs
            setRequestProperty("Accept", "application/json")
            if (token.isNotBlank()) {
                setRequestProperty("Authorization", "Bearer $token")
            }
            if (jsonBody != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }
        try {
            if (jsonBody != null) {
                OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(jsonBody.toString()) }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.let { BufferedReader(InputStreamReader(it, Charsets.UTF_8)).use { r -> r.readText() } } ?: ""
            if (code !in 200..299) {
                val jsonErr = runCatching { JSONObject(text).optString("error") }.getOrNull()?.takeIf { it.isNotBlank() && it != "null" }
                throw IllegalStateException(if (jsonErr != null) "HTTP $code: $jsonErr" else "HTTP $code from $urlStr")
            }
            return if (text.isBlank()) JSONObject() else JSONObject(text)
        } finally {
            conn.disconnect()
        }
    }

    suspend fun observeSseEvents(
        pcUrl: String,
        token: String,
        shouldContinue: () -> Boolean,
        onEvent: (String) -> Unit,
    ) = withContext(Dispatchers.IO) {
        val conn = (URL("${pcUrl.trimEnd('/')}/api/events").openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 4_000
            readTimeout = 35_000
            setRequestProperty("Accept", "text/event-stream")
            if (token.isNotBlank()) setRequestProperty("Authorization", "Bearer $token")
        }
        try {
            if (conn.responseCode !in 200..299) return@withContext
            BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                var currentEvent = ""
                while (shouldContinue()) {
                    val line = reader.readLine() ?: break
                    if (line.startsWith("event:")) {
                        currentEvent = line.removePrefix("event:").trim()
                    } else if (line.isBlank() && currentEvent.isNotEmpty()) {
                        if (currentEvent in setOf("state", "progress", "publishJobs", "results", "chat", "autodm")) {
                            onEvent(currentEvent)
                        }
                        currentEvent = ""
                    }
                }
            }
        } catch (_: Exception) {
        } finally {
            conn.disconnect()
        }
    }

    suspend fun fetchCloudStatus(cfg: ConnConfig): CloudProbeResult = withContext(Dispatchers.IO) {
        val base = cfg.cloudUrl.trim().trimEnd('/')
        if (base.isBlank() || cfg.token.isBlank()) {
            return@withContext CloudProbeResult(cfg, false, CloudHealthSummary(), null)
        }
        val json = httpRequest("$base/api/mobile/status", token = cfg.token, connectTimeoutMs = 5_000, readTimeoutMs = 10_000)
        val ep = json.optJSONObject("endpoint")
        val pcOnline = ep?.optBoolean("pcOnline", false) ?: false
        val discoveredTunnel = ep?.optString("tunnelUrl", "")?.takeIf { it.isNotBlank() && it != "null" } ?: cfg.tunnelUrl
        val discoveredLan = ep?.optString("lanUrl", "")?.takeIf { it.isNotBlank() && it != "null" } ?: cfg.lanUrl
        val nextCfg = cfg.copy(
            tunnelUrl = if (pcOnline && discoveredTunnel.isNotBlank()) discoveredTunnel else cfg.tunnelUrl,
            lanUrl = if (pcOnline && discoveredLan.isNotBlank()) discoveredLan else cfg.lanUrl,
        )

        val h = json.optJSONObject("health")
        val fp = h?.optJSONObject("fastPoller")
        val logsArr = json.optJSONArray("logs")
        val parsedLogs = buildList {
            if (logsArr != null) {
                for (i in 0 until logsArr.length()) {
                    val o = logsArr.optJSONObject(i) ?: continue
                    add(
                        AutoDmLogItem(
                            at = o.optString("at", ""),
                            username = o.optString("username", "user"),
                            commentText = o.optString("commentText", ""),
                            ok = o.optBoolean("ok", false),
                            replyText = o.optString("replyText").takeIf { it.isNotBlank() && it != "null" },
                            error = o.optString("error").takeIf { it.isNotBlank() && it != "null" },
                            commentReplyOk = if (o.has("commentReplyOk") && !o.isNull("commentReplyOk")) o.optBoolean("commentReplyOk") else null,
                            commentReplyText = o.optString("commentReplyText").takeIf { it.isNotBlank() && it != "null" },
                            source = o.optString("source").takeIf { it.isNotBlank() && it != "null" },
                        ),
                    )
                }
            }
        }.reversed()

        val summary = CloudHealthSummary(
            ok = h?.optBoolean("ok", false) ?: false,
            pollingEnabled = h?.optBoolean("pollingEnabled", false) ?: false,
            activeRules = h?.optInt("activeRules", 0) ?: 0,
            totalRules = h?.optInt("totalRules", 0) ?: 0,
            intervalMs = if (fp != null && fp.has("intervalMs") && !fp.isNull("intervalMs")) fp.optInt("intervalMs") else null,
            usagePct = if (fp != null && fp.has("usagePct") && !fp.isNull("usagePct")) fp.optInt("usagePct") else null,
            lastPollAt = h?.optString("lastPollAt")?.takeIf { it.isNotBlank() && it != "null" },
            lastError = h?.optString("lastError")?.takeIf { it.isNotBlank() && it != "null" },
            logs = parsedLogs,
        )

        val cloudVer = parseAppVersion(ep?.optJSONObject("appVersion"), source = "Cloudflare")
        val cloudStudioEnabled = json.optBoolean("cloudStudioEnabled", false)
        val hasGithubRunner = json.optBoolean("hasGithubRunner", false)
        val snapObj = ep?.optJSONObject("snapshot")
        val fallback = if (pcOnline && snapObj != null) {
            val poolObj = snapObj.optJSONObject("pool")
            val igObj = snapObj.optJSONObject("ig")
            val igAccObj = snapObj.optJSONObject("igAccounts")
            StudioOverview(
                pcOnline = true,
                cloudStudioEnabled = cloudStudioEnabled,
                hasGithubRunner = hasGithubRunner,
                routeMode = RouteMode.CLOUD_BRIDGE,
                igUsername = ep.optString("igUsername").takeIf { it.isNotBlank() && it != "null" },
                igUserId = igObj?.optString("igUserId")?.takeIf { it.isNotBlank() && it != "null" },
                igConnected = ep.optString("igUsername").isNotBlank() && ep.optString("igUsername") != "null",
                igAccounts = parseIgAccounts(igAccObj?.optJSONArray("accounts")),
                poolAvailable = ep.optInt("poolAvailable", 0),
                poolTotal = ep.optInt("poolTotal", 0),
                poolUsed = poolObj?.optInt("usedCount", 0) ?: 0,
                pixiiAccounts = parsePixiiAccounts(poolObj?.optJSONArray("accounts")),
                jobs = parseJobs(snapObj.optJSONArray("jobs")),
                publishJobs = parsePublishJobs(snapObj.optJSONArray("publishJobs")),
                runs = parseRuns(snapObj.optJSONArray("recentRuns")),
                serverChat = parseChat(snapObj.optJSONArray("chat")),
                serverLogs = parseServerLogs(snapObj.optJSONArray("logs")),
                cloud = summary,
                timingStats = parseTimingStats(snapObj.optJSONObject("timingStats")),
                latestAppVersion = cloudVer,
            )
        } else {
            null
        }

        CloudProbeResult(nextCfg, pcOnline, summary, fallback, cloudStudioEnabled, hasGithubRunner)
    }

    suspend fun findReachableDirectPcUrl(cfg: ConnConfig, skipStaleTunnel: Boolean = false): Pair<String, RouteMode>? =
        withContext(Dispatchers.IO) {
            val candidates = listOfNotNull(
                cfg.customDirectUrl.takeIf { it.isNotBlank() }?.let { it to RouteMode.DIRECT_TUNNEL },
                cfg.lanUrl.takeIf { it.isNotBlank() }?.let { it to RouteMode.DIRECT_LAN },
                if (!skipStaleTunnel) cfg.tunnelUrl.takeIf { it.isNotBlank() }?.let { it to RouteMode.DIRECT_TUNNEL } else null,
            ).distinctBy { it.first }
            if (candidates.isEmpty()) return@withContext null

            val results = coroutineScope {
                candidates.map { (candidate, mode) ->
                    async {
                        val timeout = if (mode == RouteMode.DIRECT_LAN) 950 else 2_000
                        val ok = runCatching {
                            val res = httpRequest(
                                "$candidate/api/mobile/info",
                                token = cfg.token,
                                connectTimeoutMs = timeout,
                                readTimeoutMs = timeout,
                            )
                            res.optBoolean("pcOnline", false)
                        }.getOrDefault(false)
                        if (ok) candidate to mode else null
                    }
                }.awaitAll()
            }
            results.firstOrNull { it != null }
        }

    suspend fun testCloudConnection(cloudUrl: String, rawToken: String): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        val base = cloudUrl.trim().trimEnd('/').ifEmpty { ConnConfig.DEFAULT_CLOUD_URL }
        val cleanToken = ConfigStore.sanitizeToken(rawToken)
        val started = System.currentTimeMillis()
        try {
            val health = httpRequest("$base/health", connectTimeoutMs = 5_000, readTimeoutMs = 8_000)
            if (!health.optBoolean("ok", false)) {
                return@withContext false to "Cloudflare responded without ok=true at $base/health"
            }
            if (cleanToken.isBlank()) {
                val ms = System.currentTimeMillis() - started
                return@withContext false to "Cloudflare reachable (${ms}ms), now paste your Access Key to authorize."
            }
            val ov = httpRequest("$base/api/mobile/overview", token = cleanToken, connectTimeoutMs = 5_000, readTimeoutMs = 10_000)
            val ms = System.currentTimeMillis() - started
            val runsCount = ov.optJSONArray("runs")?.length() ?: 0
            val igUser = ov.optJSONObject("ig")?.optString("username")?.takeIf { it.isNotBlank() && it != "null" }
            val ready = ov.optJSONObject("pool")?.optInt("readyCount", 0) ?: 0
            val pcOn = ov.optBoolean("pcOnline", false)
            val runner = ov.optBoolean("hasGithubRunner", false)
            val modeLabel = if (pcOn) "Cloud Bridge (PC Online)" else "Cloud Mode · No PC"
            val summary = buildString {
                append("Connected ($ms ms) · $modeLabel")
                append(" · $runsCount Gallery item(s) · $ready Pixii ready")
                if (igUser != null) append(" · @$igUser")
                if (!runner) append(" (Add GITHUB_TOKEN to Worker for No-PC ASIN gen)")
            }
            true to summary
        } catch (err: Exception) {
            val msg = err.message ?: err.javaClass.simpleName
            val hint = if (msg.contains("401")) " — Invalid Access Key (check CLOUDFLARE_WORKER_ADMIN_KEY)" else ""
            false to "Cloudflare connection failed: $msg$hint"
        }
    }

    private fun parseOverviewJson(
        j: JSONObject,
        mode: RouteMode,
        activePcUrl: String?,
        cloud: CloudHealthSummary,
    ): StudioOverview {
        val snap = j.optJSONObject("snapshot")
        val poolObj = j.optJSONObject("pool")
        val poolCounts = poolObj?.optJSONObject("counts")
        val (poolAvailable, poolTotal, poolUsed) = resolvePoolCounts(
            readyCount = if (poolObj != null && poolObj.has("readyCount")) poolObj.optInt("readyCount", 0) else null,
            total = if (poolObj != null && poolObj.has("total")) poolObj.optInt("total", 0) else null,
            usedCount = if (poolObj != null && poolObj.has("usedCount")) poolObj.optInt("usedCount", 0) else null,
            legacyAvailable = if (poolCounts != null && poolCounts.has("available")) poolCounts.optInt("available", 0) else null,
            legacyTotal = if (poolCounts != null && poolCounts.has("total")) poolCounts.optInt("total", 0) else null,
            legacyUsed = if (poolCounts != null && poolCounts.has("used")) poolCounts.optInt("used", 0) else null,
        )
        val ig = j.optJSONObject("ig")
        val igAccObj = j.optJSONObject("igAccounts")
        val igOAuthObj = j.optJSONObject("igOAuth")
        val gdriveObj = j.optJSONObject("gdrive")
        val timingObj = j.optJSONObject("timingStats") ?: snap?.optJSONObject("timingStats")
        val chatObj = j.optJSONObject("chat")
        val pcOnline = if (activePcUrl != null) true else j.optBoolean("pcOnline", false)
        return StudioOverview(
            pcOnline = pcOnline,
            cloudStudioEnabled = j.optBoolean("cloudStudioEnabled", false),
            hasGithubRunner = j.optBoolean("hasGithubRunner", false),
            routeMode = mode,
            activePcUrl = activePcUrl,
            igUsername = ig?.optString("username")?.takeIf { it.isNotBlank() && it != "null" },
            igUserId = ig?.optString("igUserId")?.takeIf { it.isNotBlank() && it != "null" },
            igConnected = ig?.optBoolean("connected", false) ?: false,
            igAccounts = parseIgAccounts(igAccObj?.optJSONArray("accounts")),
            igOAuth = IgOAuthAvailability(
                instagramReady = igOAuthObj?.optBoolean("instagramReady", false) ?: false,
                facebookReady = igOAuthObj?.optBoolean("facebookReady", false) ?: false,
                redirectUri = igOAuthObj?.optString("redirectUri")?.takeIf { it.isNotBlank() && it != "null" }
                    ?: "${ConnConfig.DEFAULT_CLOUD_URL}/auth/instagram/callback",
            ),
            gdrive = parseGDriveStatus(gdriveObj, cfgBase = ConnConfig.DEFAULT_CLOUD_URL),
            timingStats = parseTimingStats(timingObj),
            poolAvailable = poolAvailable,
            poolTotal = poolTotal,
            poolUsed = poolUsed,
            pixiiAccounts = parsePixiiAccounts(poolObj?.optJSONArray("accounts")),
            maxConcurrency = snap?.optInt("concurrency", 0)?.takeIf { it > 0 } ?: snap?.optInt("maxConcurrency", 5) ?: 5,
            jobs = parseJobs(snap?.optJSONArray("jobs")),
            publishJobs = parsePublishJobs(snap?.optJSONArray("publishJobs")),
            runs = parseRuns(j.optJSONArray("runs")),
            serverChat = parseChat(chatObj?.optJSONArray("messages")),
            chatBusy = chatObj?.optBoolean("busy", false) ?: false,
            serverLogs = parseServerLogs(j.optJSONArray("logs")),
            cloud = cloud,
            latestAppVersion = parseAppVersion(j.optJSONObject("appVersion"), source = mode.label),
        )
    }

    internal fun parseOverviewSnapshot(
        j: JSONObject,
        mode: RouteMode,
        activePcUrl: String?,
        cloud: CloudHealthSummary,
    ): StudioOverview = parseOverviewJson(j, mode, activePcUrl, cloud)

    suspend fun fetchDirectOverview(
        pcUrl: String,
        mode: RouteMode,
        token: String,
        cloud: CloudHealthSummary,
        cacheStore: OverviewCacheStore? = null,
    ): StudioOverview = withContext(Dispatchers.IO) {
        val j = httpRequest("$pcUrl/api/mobile/overview", token = token, connectTimeoutMs = 3_000, readTimeoutMs = 10_000)
        cacheStore?.saveRaw(j.toString())
        parseOverviewJson(j, mode, pcUrl, cloud)
    }

    suspend fun fetchCloudOverview(
        cfg: ConnConfig,
        cloud: CloudHealthSummary,
        cacheStore: OverviewCacheStore? = null,
    ): StudioOverview = withContext(Dispatchers.IO) {
        val base = cfg.cloudUrl.trim().trimEnd('/')
        val j = httpRequest("$base/api/mobile/overview", token = cfg.token, connectTimeoutMs = 5_000, readTimeoutMs = 12_000)
        cacheStore?.saveRaw(j.toString())
        parseOverviewJson(j, RouteMode.CLOUD_STUDIO, null, cloud)
    }

    suspend fun callBridge(cfg: ConnConfig, action: String, payload: JSONObject = JSONObject(), waitTimeoutMs: Long = 55_000L): JSONObject =
        withContext(Dispatchers.IO) {
            val base = cfg.cloudUrl.trim().trimEnd('/')
            val reqBody = JSONObject().put("action", action).put("payload", payload)
            val created = httpRequest("$base/api/bridge/request", method = "POST", token = cfg.token, jsonBody = reqBody)
            val jobId = created.optJSONObject("job")?.optString("id") ?: throw IllegalStateException("Bridge failed to create job")
            val deadline = System.currentTimeMillis() + waitTimeoutMs
            while (System.currentTimeMillis() < deadline) {
                delay(1_100)
                val poll = httpRequest("$base/api/bridge/job?id=$jobId", token = cfg.token, connectTimeoutMs = 4_000, readTimeoutMs = 6_000)
                val job = poll.optJSONObject("job") ?: continue
                when (job.optString("status")) {
                    "done" -> return@withContext job.optJSONObject("result") ?: JSONObject()
                    "error" -> throw IllegalStateException(job.optString("error").ifBlank { "Bridge task failed" })
                }
            }
            throw IllegalStateException("PC timed out via Cloudflare Bridge ($action) — ensure Studio is running.")
        }

    private fun directOrCloudBase(cfg: ConnConfig, directUrl: String?, cloudDirect: Boolean): String? =
        directUrl ?: if (cloudDirect && cfg.cloudUrl.isNotBlank()) cfg.cloudUrl.trim().trimEnd('/') else null

    suspend fun sendChat(cfg: ConnConfig, directUrl: String?, message: String, cloudDirect: Boolean = false): ChatMsg =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("message", message)
            val base = directOrCloudBase(cfg, directUrl, cloudDirect)
            val res = if (base != null) {
                httpRequest("$base/api/chat", method = "POST", token = cfg.token, jsonBody = body, readTimeoutMs = 90_000)
            } else {
                callBridge(cfg, "chat", body, waitTimeoutMs = 90_000L)
            }
            val replyObj = res.optJSONObject("reply")
            if (replyObj != null) {
                parseChat(JSONArray().put(replyObj)).firstOrNull()
                    ?: ChatMsg("r_${System.currentTimeMillis()}", "assistant", "Done.", "")
            } else {
                ChatMsg("r_${System.currentTimeMillis()}", "assistant", "Done.", "")
            }
        }

    suspend fun resetServerChat(cfg: ConnConfig, directUrl: String?, cloudDirect: Boolean = false) = withContext(Dispatchers.IO) {
        runCatching {
            val base = directOrCloudBase(cfg, directUrl, cloudDirect)
            if (base != null) {
                httpRequest("$base/api/chat/reset", method = "POST", token = cfg.token, jsonBody = JSONObject())
            } else if (cfg.token.isNotBlank() && cfg.cloudUrl.isNotBlank()) {
                callBridge(cfg, "chat_reset", JSONObject(), waitTimeoutMs = 15_000L)
            }
        }
    }

    suspend fun startGenerate(
        cfg: ConnConfig,
        directUrl: String?,
        asins: List<String>,
        country: String,
        prompt: String,
        concurrency: Int,
        cloudDirect: Boolean = false,
        targetIgUserId: String? = null,
        targetUsername: String? = null,
    ): String = withContext(Dispatchers.IO) {
        val body = JSONObject()
            .put("asins", JSONArray(asins))
            .put("country", country)
            .put("prompt", prompt)
            .put("concurrency", concurrency)
            .put("autoVerify", true)
        if (!targetIgUserId.isNullOrBlank()) body.put("targetIgUserId", targetIgUserId)
        if (!targetUsername.isNullOrBlank()) body.put("targetUsername", targetUsername)
        val res = when {
            directUrl != null -> {
                httpRequest("$directUrl/api/run", method = "POST", token = cfg.token, jsonBody = body, readTimeoutMs = 20_000)
            }
            cloudDirect -> {
                val base = cfg.cloudUrl.trim().trimEnd('/')
                httpRequest("$base/api/cloud/generate", method = "POST", token = cfg.token, jsonBody = body, readTimeoutMs = 25_000)
            }
            else -> {
                callBridge(cfg, "generate", body)
            }
        }
        val enq = res.optJSONArray("enqueued")?.length() ?: asins.size
        val targetSuffix = targetUsername?.takeIf { it.isNotBlank() }?.let { " for @$it" }.orEmpty()
        if (directUrl == null && cloudDirect) {
            "Dispatched $enq ASIN(s)$targetSuffix to GitHub Cloud Runner (${asins.joinToString(", ")})"
        } else {
            "Started $enq generation job(s)$targetSuffix (${asins.joinToString(", ")})"
        }
    }

    suspend fun publishOneButton(
        cfg: ConnConfig,
        directUrl: String?,
        run: RunItem,
        mode: String,
        targetIgUserId: String?,
        targetUsername: String?,
        musicPresetId: String,
        customCaption: String?,
        cloudDirect: Boolean = false,
    ): String = withContext(Dispatchers.IO) {
        val files = if (mode == "reel") run.reelFiles.take(1) else run.carouselFiles.take(10)
        if (files.isEmpty()) throw IllegalStateException("No ${if (mode == "reel") "video reels" else "carousel images"} found in ${run.runId}")
        val cleanCaption = customCaption?.trim().orEmpty()
        val body = JSONObject()
            .put("runId", run.runId)
            .put("asin", run.asin)
            .put("mode", mode)
            .put("files", JSONArray(files))
            .put("caption", cleanCaption)
            .put("autoCaption", cleanCaption.isBlank())
            .put("wait", false)
        if (!targetIgUserId.isNullOrBlank()) body.put("igUserId", targetIgUserId)
        if (!targetUsername.isNullOrBlank()) body.put("targetAccount", targetUsername)
        if (mode == "carousel" && musicPresetId != "none") {
            body.put("music", JSONObject().put("source", "preset").put("presetId", musicPresetId).put("delivery", "slideshow_reel"))
        }
        val base = directOrCloudBase(cfg, directUrl, cloudDirect)
        val res = if (base != null) {
            httpRequest("$base/api/instagram/publish", method = "POST", token = cfg.token, jsonBody = body, readTimeoutMs = 30_000)
        } else {
            callBridge(cfg, "publish", body)
        }
        val accLabel = targetUsername?.let { " to @$it" }.orEmpty()
        res.optJSONObject("job")?.optString("stage")?.ifBlank { null } ?: "Queued ${run.asin} ($mode)$accLabel"
    }

    suspend fun addAccountsBulk(cfg: ConnConfig, directUrl: String?, lines: String, cloudDirect: Boolean = false): String =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("bulk", lines)
            val base = directOrCloudBase(cfg, directUrl, cloudDirect)
            val res = if (base != null) {
                httpRequest("$base/api/accounts", method = "POST", token = cfg.token, jsonBody = body)
            } else {
                callBridge(cfg, "accounts_bulk", JSONObject().put("text", lines))
            }
            val added = if (res.has("added")) res.optInt("added", 0) else -1
            if (added >= 0) "Added $added Pixii account(s)" else "Updated Pixii account pool"
        }

    suspend fun pixiiAccountAction(
        cfg: ConnConfig,
        directUrl: String?,
        operation: String,
        accountId: String? = null,
        cloudDirect: Boolean = false,
    ) = withContext(Dispatchers.IO) {
        val base = directOrCloudBase(cfg, directUrl, cloudDirect)
        if (base != null) {
            when (operation) {
                "rotate" -> httpRequest("$base/api/accounts/rotate", method = "POST", token = cfg.token, jsonBody = JSONObject())
                "remove_used" -> httpRequest("$base/api/accounts/delete-used", method = "POST", token = cfg.token, jsonBody = JSONObject().put("confirm", true))
                "delete" -> httpRequest("$base/api/accounts/delete", method = "POST", token = cfg.token, jsonBody = JSONObject().put("id", accountId))
                "mark_unused" -> httpRequest(
                    "$base/api/accounts/update",
                    method = "POST",
                    token = cfg.token,
                    jsonBody = JSONObject().put("id", accountId).put("status", "ready").put("enabled", true).put("lastError", JSONObject.NULL),
                )
                "mark_used" -> httpRequest(
                    "$base/api/accounts/update",
                    method = "POST",
                    token = cfg.token,
                    jsonBody = JSONObject().put("id", accountId).put("status", "used"),
                )
            }
        } else {
            when (operation) {
                "rotate" -> callBridge(cfg, "accounts_rotate")
                else -> callBridge(cfg, "accounts_action", JSONObject().put("operation", operation).put("id", accountId ?: ""))
            }
        }
    }

    suspend fun selectInstagramAccount(cfg: ConnConfig, directUrl: String?, igUserId: String, cloudDirect: Boolean = false) =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("igUserId", igUserId)
            val base = directOrCloudBase(cfg, directUrl, cloudDirect)
            if (base != null) {
                httpRequest("$base/api/instagram/accounts/select", method = "POST", token = cfg.token, jsonBody = body)
            } else {
                callBridge(cfg, "ig_select", body)
            }
        }

    suspend fun saveIgBrandProfile(
        cfg: ConnConfig,
        directUrl: String?,
        igUserId: String,
        profile: IgBrandProfile,
        cloudDirect: Boolean = false,
    ) = withContext(Dispatchers.IO) {
        val body = JSONObject()
            .put("igUserId", igUserId)
            .put("brandName", profile.brandName.trim())
            .put("niche", profile.niche.trim())
            .put("visualStyle", profile.visualStyle.trim())
            .put("watermarkText", profile.watermarkText.trim())
            .put("watermarkEnabled", profile.watermarkEnabled)
            .put("watermarkPosition", profile.watermarkPosition)
            .put("videoBrandNote", profile.videoBrandNote.trim())
            .put("hashtags", profile.hashtags.trim())
        val base = directOrCloudBase(cfg, directUrl, cloudDirect)
        if (base != null) {
            httpRequest("$base/api/instagram/accounts/branding", method = "POST", token = cfg.token, jsonBody = body)
        } else {
            callBridge(cfg, "ig_branding", body)
        }
    }

    suspend fun assignRunAccount(
        cfg: ConnConfig,
        directUrl: String?,
        runId: String,
        igUserId: String,
        targetUsername: String,
        cloudDirect: Boolean = false,
    ) = withContext(Dispatchers.IO) {
        val body = JSONObject()
            .put("runId", runId)
            .put("igUserId", igUserId)
            .put("targetAccount", targetUsername)
        val base = directOrCloudBase(cfg, directUrl, cloudDirect)
        if (base != null) {
            httpRequest("$base/api/runs/assign", method = "POST", token = cfg.token, jsonBody = body)
        } else {
            callBridge(cfg, "assign_run", body)
        }
    }

    suspend fun connectInstagramAccount(directUrl: String, token: String, igToken: String, igUserIdHint: String = ""): String =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("token", igToken.trim())
            if (igUserIdHint.isNotBlank()) body.put("igUserId", igUserIdHint.trim())
            val res = httpRequest("$directUrl/api/instagram/connect", method = "POST", token = token, jsonBody = body, readTimeoutMs = 30_000)
            val user = res.optString("username").takeIf { it.isNotBlank() && it != "null" }
            if (user != null) "Connected @$user" else "Instagram account connected"
        }

    suspend fun removeInstagramAccount(directUrl: String, token: String, igUserId: String) = withContext(Dispatchers.IO) {
        httpRequest("$directUrl/api/instagram/disconnect", method = "POST", token = token, jsonBody = JSONObject().put("igUserId", igUserId))
    }

    suspend fun startInstagramOAuth(cfg: ConnConfig, provider: String): Pair<String, String> = withContext(Dispatchers.IO) {
        val base = cfg.cloudUrl.trim().trimEnd('/').ifEmpty { ConnConfig.DEFAULT_CLOUD_URL }
        val res = httpRequest(
            "$base/api/instagram/oauth/start",
            method = "POST",
            token = cfg.token,
            jsonBody = JSONObject().put("provider", provider).put("returnUri", "aureonstudio://ig-auth"),
            readTimeoutMs = 15_000,
        )
        val authUrl = res.optString("authorizeUrl", "").trim()
        val redirectUri = res.optString("redirectUri", "$base/auth/instagram/callback").trim()
        if (authUrl.isBlank()) throw IllegalStateException("Cloudflare did not return an authorization URL")
        authUrl to redirectUri
    }

    suspend fun saveInstagramOAuthAppCreds(
        cfg: ConnConfig,
        igAppId: String,
        igAppSecret: String,
    ): IgOAuthAvailability = withContext(Dispatchers.IO) {
        val base = cfg.cloudUrl.trim().trimEnd('/').ifEmpty { ConnConfig.DEFAULT_CLOUD_URL }
        val body = JSONObject()
        if (igAppId.isNotBlank()) body.put("igAppId", igAppId.trim())
        if (igAppSecret.isNotBlank()) body.put("igAppSecret", igAppSecret.trim())
        val res = httpRequest(
            "$base/api/instagram/oauth/config",
            method = "POST",
            token = cfg.token,
            jsonBody = body,
            readTimeoutMs = 15_000,
        )
        val obj = res.optJSONObject("igOAuth")
        IgOAuthAvailability(
            instagramReady = obj?.optBoolean("instagramReady", false) ?: false,
            facebookReady = obj?.optBoolean("facebookReady", false) ?: false,
            redirectUri = obj?.optString("redirectUri")?.takeIf { it.isNotBlank() && it != "null" }
                ?: "$base/auth/instagram/callback",
        )
    }

    suspend fun syncCloudIgToPc(pcUrl: String, token: String) = withContext(Dispatchers.IO) {
        runCatching {
            httpRequest("${pcUrl.trimEnd('/')}/api/instagram/sync-from-cloud", method = "POST", token = token, jsonBody = JSONObject())
        }
    }

    suspend fun saveGDriveConfig(
        cfg: ConnConfig,
        scriptUrl: String? = null,
        clientId: String? = null,
        clientSecret: String? = null,
        folderId: String? = null,
        clear: Boolean = false,
    ): GDriveStatusInfo = withContext(Dispatchers.IO) {
        val base = cfg.cloudUrl.trim().trimEnd('/').ifEmpty { ConnConfig.DEFAULT_CLOUD_URL }
        val body = JSONObject()
        if (clear) {
            body.put("clear", true)
        } else {
            if (scriptUrl != null) body.put("scriptUrl", scriptUrl.trim())
            if (clientId != null) body.put("clientId", clientId.trim())
            if (clientSecret != null) body.put("clientSecret", clientSecret.trim())
            if (folderId != null) body.put("folderId", folderId.trim())
        }
        val res = httpRequest("$base/api/gdrive/config", method = "POST", token = cfg.token, jsonBody = body, readTimeoutMs = 15_000)
        parseGDriveStatus(res.optJSONObject("gdrive"), base)
    }

    suspend fun startGDriveOAuth(cfg: ConnConfig): Pair<String, String> = withContext(Dispatchers.IO) {
        val base = cfg.cloudUrl.trim().trimEnd('/').ifEmpty { ConnConfig.DEFAULT_CLOUD_URL }
        val res = httpRequest(
            "$base/api/gdrive/oauth/start",
            method = "POST",
            token = cfg.token,
            jsonBody = JSONObject().put("returnUri", "aureonstudio://gdrive-auth"),
            readTimeoutMs = 15_000,
        )
        val authUrl = res.optString("authorizeUrl", "").trim()
        val redirectUri = res.optString("redirectUri", "$base/auth/gdrive/callback").trim()
        if (authUrl.isBlank()) throw IllegalStateException("Cloudflare did not return a Google Drive authorization URL")
        authUrl to redirectUri
    }

    fun enqueueDeviceDownload(
        context: Context,
        cfg: ConnConfig,
        pcUrl: String?,
        item: MediaFileItem,
        asin: String,
    ) {
        val targetUrl = item.downloadUrl?.takeIf { it.isNotBlank() }
            ?: item.proxyUrl?.takeIf { it.isNotBlank() }
            ?: resolveMediaUrl(pcUrl, item.url, cfg.token)
        val cleanAsin = asin.replace(Regex("[^A-Za-z0-9_-]"), "").ifBlank { "media" }
        val baseName = item.label.ifBlank { item.name.substringAfterLast('/') }.replace(Regex("[^A-Za-z0-9._-]"), "_")
        val destName = "${cleanAsin}_$baseName"
        val dm = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
        val req = DownloadManager.Request(Uri.parse(targetUrl)).apply {
            setTitle("Aureon Studio · $baseName")
            setDescription("Saving $asin media")
            setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "Aureon Studio/$destName")
            if (cfg.token.isNotBlank() && (targetUrl.startsWith(cfg.cloudUrl.trimEnd('/')) || (!pcUrl.isNullOrBlank() && targetUrl.startsWith(pcUrl.trimEnd('/'))))) {
                addRequestHeader("Authorization", "Bearer ${cfg.token.trim()}")
            }
        }
        dm.enqueue(req)
    }

    private fun parseTimingStats(o: JSONObject?): TimingStatsSummary {
        if (o == null) return TimingStatsSummary()
        return TimingStatsSummary(
            sampleCount = o.optInt("sampleCount", 0),
            avgDurationMs = if (o.has("avgDurationMs") && !o.isNull("avgDurationMs")) o.optLong("avgDurationMs") else null,
            cloudSampleCount = o.optInt("cloudSampleCount", 0),
            cloudAvgMs = if (o.has("cloudAvgMs") && !o.isNull("cloudAvgMs")) o.optLong("cloudAvgMs") else null,
            pcSampleCount = o.optInt("pcSampleCount", 0),
            pcAvgMs = if (o.has("pcAvgMs") && !o.isNull("pcAvgMs")) o.optLong("pcAvgMs") else null,
            baselineCloudMs = o.optLong("baselineCloudMs", 300_000L).takeIf { it > 0 } ?: 300_000L,
            baselinePcMs = o.optLong("baselinePcMs", 240_000L).takeIf { it > 0 } ?: 240_000L,
        )
    }

    private fun parseGDriveStatus(o: JSONObject?, cfgBase: String): GDriveStatusInfo {
        if (o == null) return GDriveStatusInfo(redirectUri = "${cfgBase.trimEnd('/')}/auth/gdrive/callback")
        return GDriveStatusInfo(
            connected = o.optBoolean("connected", false),
            mode = o.optString("mode", "none"),
            hasScriptUrl = o.optBoolean("hasScriptUrl", false),
            oauthReady = o.optBoolean("oauthReady", false),
            oauthConnected = o.optBoolean("oauthConnected", false),
            folderId = o.optString("folderId").takeIf { it.isNotBlank() && it != "null" },
            redirectUri = o.optString("redirectUri").takeIf { it.isNotBlank() && it != "null" }
                ?: "${cfgBase.trimEnd('/')}/auth/gdrive/callback",
        )
    }

    suspend fun runCloudAutoDmCheck(cfg: ConnConfig): String = withContext(Dispatchers.IO) {
        val res = httpRequest("${cfg.cloudUrl.trimEnd('/')}/api/run", method = "POST", token = cfg.token, jsonBody = JSONObject())
        val r = res.optJSONObject("report")
        "Checked ${r?.optInt("checkedRules", 0) ?: 0} rules · ${r?.optInt("checkedComments", 0) ?: 0} comments · ${r?.optInt("sent", 0) ?: 0} DM(s) sent"
    }

    suspend fun clearCloudAutoDmHistory(cfg: ConnConfig) = withContext(Dispatchers.IO) {
        httpRequest("${cfg.cloudUrl.trimEnd('/')}/api/history/clear", method = "POST", token = cfg.token, jsonBody = JSONObject())
    }

    suspend fun checkLatestAppVersion(
        cfg: ConnConfig,
        directUrl: String?,
        knownOverviewVersion: AppVersionInfo?,
    ): AppVersionInfo? = withContext(Dispatchers.IO) {
        val candidates = mutableListOf<AppVersionInfo>()
        if (knownOverviewVersion != null) candidates.add(knownOverviewVersion)

        if (directUrl != null) {
            runCatching {
                val j = httpRequest("$directUrl/api/mobile/version", token = cfg.token, connectTimeoutMs = 3_000, readTimeoutMs = 5_000)
                parseAppVersion(j, source = "PC Studio")?.let { info ->
                    val resolvedUrl = if (j.optBoolean("apkAvailable", false)) "$directUrl/api/mobile/apk" else info.apkUrl
                    candidates.add(info.copy(apkUrl = resolvedUrl))
                }
            }
        }

        if (cfg.cloudUrl.isNotBlank() && cfg.token.isNotBlank()) {
            runCatching {
                val j = httpRequest("${cfg.cloudUrl.trimEnd('/')}/api/mobile/version", token = cfg.token, connectTimeoutMs = 4_000, readTimeoutMs = 6_000)
                parseAppVersion(j, source = "Cloudflare")?.let { candidates.add(it) }
            }
        }

        runCatching {
            val j = httpRequest(GITHUB_VERSION_URL, connectTimeoutMs = 5_000, readTimeoutMs = 7_000)
            parseAppVersion(j, source = "GitHub")?.let { candidates.add(it) }
        }

        candidates.maxByOrNull { it.versionCode }
    }

    suspend fun downloadApkUpdate(
        context: Context,
        cfg: ConnConfig,
        directUrl: String?,
        info: AppVersionInfo,
        onProgress: (downloadedBytes: Long, totalBytes: Long) -> Unit,
    ): File = withContext(Dispatchers.IO) {
        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        val tmpFile = File(dir, "Aureon-Studio-update.tmp")
        val targetFile = File(dir, "Aureon-Studio-update.apk")

        val urls = buildList {
            if (directUrl != null) add("$directUrl/api/mobile/apk" to true)
            if (info.apkUrl.isNotBlank()) add(info.apkUrl to (directUrl != null && info.apkUrl.startsWith(directUrl)))
            add(GITHUB_APK_URL to false)
        }.distinctBy { it.first }

        var lastError: Exception? = null
        for ((downloadUrl, useBearer) in urls) {
            try {
                val conn = (URL(downloadUrl).openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    instanceFollowRedirects = true
                    connectTimeout = 8_000
                    readTimeout = 45_000
                    if (useBearer && cfg.token.isNotBlank()) {
                        setRequestProperty("Authorization", "Bearer ${cfg.token}")
                    }
                }
                try {
                    val code = conn.responseCode
                    if (code !in 200..299) throw IllegalStateException("HTTP $code downloading update")
                    val total = conn.contentLengthLong.takeIf { it > 0L } ?: info.sizeBytes
                    var downloaded = 0L
                    val buf = ByteArray(16 * 1024)
                    conn.inputStream.use { input ->
                        FileOutputStream(tmpFile).use { output ->
                            while (true) {
                                val n = input.read(buf)
                                if (n <= 0) break
                                output.write(buf, 0, n)
                                downloaded += n
                                onProgress(downloaded, total)
                            }
                        }
                    }
                    // Verify APK is a valid ZIP container ("PK") rather than an HTML error response
                    val magic = tmpFile.inputStream().use { s -> ByteArray(2).also { s.read(it) } }
                    if (tmpFile.length() < 100_000L || magic[0] != 0x50.toByte() || magic[1] != 0x4B.toByte()) {
                        tmpFile.delete()
                        throw IllegalStateException("Downloaded file is not a valid APK package")
                    }
                    if (targetFile.exists()) targetFile.delete()
                    if (!tmpFile.renameTo(targetFile)) {
                        tmpFile.copyTo(targetFile, overwrite = true)
                        tmpFile.delete()
                    }
                    return@withContext targetFile
                } finally {
                    conn.disconnect()
                }
            } catch (e: Exception) {
                lastError = e
                tmpFile.delete()
            }
        }
        throw (lastError ?: IllegalStateException("Could not download APK update"))
    }

    fun installDownloadedApk(context: Context, apkFile: File): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.packageManager.canRequestPackageInstalls()) {
            val permIntent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                data = Uri.parse("package:${context.packageName}")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(permIntent)
            return false
        }
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apkFile)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
        return true
    }

    private fun parseJobs(arr: JSONArray?): List<JobItem> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val stepsArr = o.optJSONArray("steps")
                val parsedSteps = buildList {
                    if (stepsArr != null) {
                        for (s in 0 until stepsArr.length()) {
                            val st = stepsArr.optJSONObject(s) ?: continue
                            add(
                                JobStepItem(
                                    id = st.optString("id", "step_$s"),
                                    label = st.optString("label", "Working"),
                                    state = st.optString("state", "pending"),
                                ),
                            )
                        }
                    }
                }
                add(
                    JobItem(
                        id = o.optString("id", ""),
                        asin = o.optString("asin", o.optString("item", "")),
                        phase = o.optString("phase", ""),
                        note = o.optString("note", ""),
                        fileCount = o.optInt("fileCount", 0),
                        accountLabel = o.optString("accountLabel").takeIf { it.isNotBlank() && it != "null" },
                        targetIgUserId = o.optString("targetIgUserId").takeIf { it.isNotBlank() && it != "null" },
                        targetUsername = o.optString("targetUsername").takeIf { it.isNotBlank() && it != "null" },
                        brandName = o.optString("brandName").takeIf { it.isNotBlank() && it != "null" },
                        error = o.optString("error").takeIf { it.isNotBlank() && it != "null" },
                        steps = parsedSteps,
                        startedAt = o.optString("startedAt").takeIf { it.isNotBlank() && it != "null" },
                        finishedAt = o.optString("finishedAt").takeIf { it.isNotBlank() && it != "null" },
                        runId = o.optString("runId").takeIf { it.isNotBlank() && it != "null" },
                        verified = if (o.has("verified") && !o.isNull("verified")) o.optBoolean("verified") else null,
                        ghRunUrl = o.optString("ghRunUrl").takeIf { it.isNotBlank() && it != "null" },
                        durationMs = if (o.has("durationMs") && !o.isNull("durationMs")) o.optLong("durationMs") else null,
                        estimatedTotalMs = if (o.has("estimatedTotalMs") && !o.isNull("estimatedTotalMs")) o.optLong("estimatedTotalMs") else null,
                        estimateSource = o.optString("estimateSource", "baseline").ifBlank { "baseline" },
                        estimateSamples = o.optInt("estimateSamples", 0),
                    ),
                )
            }
        }.reversed()
    }

    private fun parsePublishJobs(arr: JSONArray?): List<PublishJobItem> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                add(
                    PublishJobItem(
                        id = o.optString("id", ""),
                        runId = o.optString("runId", ""),
                        asin = o.optString("asin", ""),
                        mode = o.optString("mode", "carousel"),
                        phase = o.optString("phase", ""),
                        stage = o.optString("stage", ""),
                        username = o.optString("username").takeIf { it.isNotBlank() && it != "null" },
                        igUserId = o.optString("igUserId").takeIf { it.isNotBlank() && it != "null" },
                        permalink = o.optString("permalink").takeIf { it.isNotBlank() && it != "null" },
                        error = o.optString("error").takeIf { it.isNotBlank() && it != "null" },
                    ),
                )
            }
        }.reversed()
    }

    private fun parsePixiiAccounts(arr: JSONArray?): List<PixiiAccountItem> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                add(
                    PixiiAccountItem(
                        id = o.optString("id", ""),
                        label = o.optString("label", o.optString("email", "Account")),
                        email = o.optString("email", ""),
                        enabled = o.optBoolean("enabled", true),
                        status = o.optString("status", "ready"),
                        generations = o.optInt("generations", 0),
                        lastUsedAt = o.optString("lastUsedAt").takeIf { it.isNotBlank() && it != "null" },
                        lastError = o.optString("lastError").takeIf { it.isNotBlank() && it != "null" },
                        sessionExists = o.optBoolean("sessionExists", false),
                        isNext = o.optBoolean("isNext", false),
                    ),
                )
            }
        }
    }

    private fun parseIgAccounts(arr: JSONArray?): List<IgAccountItem> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val id = o.optString("igUserId", "")
                if (id.isBlank()) continue
                val username = o.optString("username", "instagram")
                val bp = o.optJSONObject("brandProfile")
                val profile = if (bp != null) {
                    IgBrandProfile(
                        brandName = bp.optString("brandName", username),
                        niche = bp.optString("niche", ""),
                        visualStyle = bp.optString("visualStyle", ""),
                        watermarkText = bp.optString("watermarkText", "@$username"),
                        watermarkEnabled = bp.optBoolean("watermarkEnabled", true),
                        watermarkPosition = bp.optString("watermarkPosition", "bottom-right").ifBlank { "bottom-right" },
                        videoBrandNote = bp.optString("videoBrandNote", ""),
                        hashtags = bp.optString("hashtags", ""),
                    )
                } else {
                    IgBrandProfile(brandName = username, watermarkText = "@$username")
                }
                add(
                    IgAccountItem(
                        igUserId = id,
                        username = username,
                        loginType = o.optString("loginType", "instagram"),
                        active = o.optBoolean("active", false),
                        brandProfile = profile,
                    ),
                )
            }
        }
    }

    private fun parseMediaItems(arr: JSONArray?, runId: String): List<MediaFileItem> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val name = o.optString("name", "").ifBlank { continue }
                val url = o.optString("url", "").ifBlank {
                    "/api/media?p=${Uri.encode("$runId/$name")}"
                }
                add(
                    MediaFileItem(
                        name = name,
                        label = o.optString("label", name),
                        url = url,
                        size = o.optLong("size", 0L),
                        kind = o.optString("kind", ""),
                        proxyUrl = o.optString("proxyUrl").takeIf { it.isNotBlank() && it != "null" },
                        downloadUrl = o.optString("downloadUrl").takeIf { it.isNotBlank() && it != "null" },
                        driveUrl = o.optString("driveUrl").takeIf { it.isNotBlank() && it != "null" },
                        driveViewUrl = o.optString("driveViewUrl").takeIf { it.isNotBlank() && it != "null" },
                    ),
                )
            }
        }
    }

    private fun parseRuns(arr: JSONArray?): List<RunItem> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val runId = o.optString("id", o.optString("runId", ""))
                val cItems = parseMediaItems(o.optJSONArray("carousels"), runId)
                val rItems = parseMediaItems(o.optJSONArray("reels"), runId)
                val pubArr = o.optJSONArray("published")
                var carPub = false
                var reelPub = false
                var lastPermalink: String? = null
                var lastCap: String? = null
                val pubEntries = buildList {
                    if (pubArr != null) {
                        for (j in 0 until pubArr.length()) {
                            val p = pubArr.optJSONObject(j) ?: continue
                            val mode = p.optString("mode")
                            if (mode == "carousel") carPub = true
                            if (mode == "reel") reelPub = true
                            val link = p.optString("permalink").takeIf { it.isNotBlank() && it != "null" }
                            if (link != null) lastPermalink = link
                            val cap = p.optString("caption").takeIf { it.isNotBlank() && it != "null" }
                            if (cap != null) lastCap = cap
                            val uname = p.optString("username", "").trim().removePrefix("@")
                            if (uname.isNotBlank() && uname != "null") {
                                add(
                                    PublishedPostItem(
                                        mode = mode.ifBlank { "carousel" },
                                        username = uname,
                                        igUserId = p.optString("igUserId").takeIf { it.isNotBlank() && it != "null" },
                                        permalink = link,
                                        publishedAt = p.optString("publishedAt").takeIf { it.isNotBlank() && it != "null" },
                                    ),
                                )
                            }
                        }
                    }
                }
                add(
                    RunItem(
                        asin = o.optString("asin", ""),
                        runId = runId,
                        product = o.optString("item").takeIf { it.isNotBlank() && it != "null" },
                        createdAt = o.optString("savedAt", o.optString("generationId", "")),
                        imageCount = cItems.size,
                        reelCount = rItems.size,
                        carouselItems = cItems,
                        reelItems = rItems,
                        caption = lastCap,
                        carouselPublished = carPub,
                        reelPublished = reelPub,
                        permalink = lastPermalink,
                        targetIgUserId = o.optString("targetIgUserId").takeIf { it.isNotBlank() && it != "null" },
                        targetUsername = o.optString("targetUsername").takeIf { it.isNotBlank() && it != "null" }?.removePrefix("@"),
                        brandName = o.optString("brandName").takeIf { it.isNotBlank() && it != "null" },
                        watermarkApplied = o.optBoolean("watermarkApplied", false),
                        watermarkedFor = o.optString("watermarkedFor").takeIf { it.isNotBlank() && it != "null" },
                        publishedEntries = pubEntries,
                    ),
                )
            }
        }
    }

    private fun parseServerLogs(arr: JSONArray?): List<ServerLogItem> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                add(
                    ServerLogItem(
                        level = o.optString("level", "info"),
                        text = o.optString("text", ""),
                        at = o.optString("at", ""),
                    ),
                )
            }
        }.reversed()
    }
}
