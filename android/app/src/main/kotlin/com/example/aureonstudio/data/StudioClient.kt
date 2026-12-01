package com.example.aureonstudio.data

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL

class ConfigStore(context: Context) {
    private val prefs = context.getSharedPreferences("aureon_studio_prefs", Context.MODE_PRIVATE)

    fun load(): ConnConfig = ConnConfig(
        cloudUrl = prefs.getString("cloud_url", ConnConfig.DEFAULT_CLOUD_URL) ?: ConnConfig.DEFAULT_CLOUD_URL,
        token = prefs.getString("token", "") ?: "",
        lanUrl = prefs.getString("lan_url", "") ?: "",
        tunnelUrl = prefs.getString("tunnel_url", "") ?: "",
        customDirectUrl = prefs.getString("custom_direct_url", "") ?: "",
    )

    fun save(cfg: ConnConfig) {
        prefs.edit()
            .putString("cloud_url", cfg.cloudUrl.trim().trimEnd('/').ifEmpty { ConnConfig.DEFAULT_CLOUD_URL })
            .putString("token", cfg.token.trim())
            .putString("lan_url", cfg.lanUrl.trim().trimEnd('/'))
            .putString("tunnel_url", cfg.tunnelUrl.trim().trimEnd('/'))
            .putString("custom_direct_url", cfg.customDirectUrl.trim().trimEnd('/'))
            .apply()
    }

    fun parsePairingJson(raw: String): ConnConfig {
        val obj = JSONObject(raw.trim())
        val prev = load()
        return prev.copy(
            cloudUrl = obj.optString("cloudUrl", prev.cloudUrl).trim().trimEnd('/').ifEmpty { ConnConfig.DEFAULT_CLOUD_URL },
            token = obj.optString("token", prev.token).trim(),
            lanUrl = obj.optString("lanUrl", prev.lanUrl).trim().trimEnd('/'),
            tunnelUrl = obj.optString("tunnelUrl", prev.tunnelUrl).trim().trimEnd('/'),
        )
    }
}

data class CloudProbeResult(
    val cfg: ConnConfig,
    val pcOnlineFromCloud: Boolean,
    val cloudHealth: CloudHealthSummary,
    val fallbackSnapshot: StudioOverview?,
)

class StudioClient {

    companion object {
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
    }

    private fun httpRequest(
        urlStr: String,
        method: String = "GET",
        token: String = "",
        jsonBody: JSONObject? = null,
        connectTimeoutMs: Int = 4_000,
        readTimeoutMs: Int = 25_000,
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
                val errMsg = runCatching { JSONObject(text).optString("error") }.getOrNull()?.ifBlank { null }
                    ?: "HTTP $code from $urlStr"
                throw IllegalStateException(errMsg)
            }
            return if (text.isBlank()) JSONObject() else JSONObject(text)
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

        val snapObj = ep?.optJSONObject("snapshot")
        val fallback = if (pcOnline && snapObj != null) {
            StudioOverview(
                pcOnline = true,
                routeMode = RouteMode.CLOUD_BRIDGE,
                igUsername = ep.optString("igUsername").takeIf { it.isNotBlank() && it != "null" },
                igConnected = ep.optString("igUsername").isNotBlank() && ep.optString("igUsername") != "null",
                poolAvailable = ep.optInt("poolAvailable", 0),
                poolTotal = ep.optInt("poolTotal", 0),
                jobs = parseJobs(snapObj.optJSONArray("jobs")),
                runs = parseRuns(snapObj.optJSONArray("recentRuns")),
                chat = parseChat(snapObj.optJSONArray("chat")),
                serverLogs = parseServerLogs(snapObj.optJSONArray("logs")),
                cloud = summary,
            )
        } else {
            null
        }

        CloudProbeResult(nextCfg, pcOnline, summary, fallback)
    }

    suspend fun findReachableDirectPcUrl(cfg: ConnConfig): Pair<String, RouteMode>? = withContext(Dispatchers.IO) {
        val candidates = listOfNotNull(
            cfg.customDirectUrl.takeIf { it.isNotBlank() }?.let { it to RouteMode.DIRECT_TUNNEL },
            cfg.lanUrl.takeIf { it.isNotBlank() }?.let { it to RouteMode.DIRECT_LAN },
            cfg.tunnelUrl.takeIf { it.isNotBlank() }?.let { it to RouteMode.DIRECT_TUNNEL },
        ).distinctBy { it.first }

        for ((candidate, mode) in candidates) {
            val timeout = if (mode == RouteMode.DIRECT_LAN) 1_400 else 2_800
            val ok = runCatching {
                val res = httpRequest("$candidate/api/mobile/info", token = cfg.token, connectTimeoutMs = timeout, readTimeoutMs = timeout)
                res.optBoolean("pcOnline", false)
            }.getOrDefault(false)
            if (ok) return@withContext candidate to mode
        }
        null
    }

    suspend fun fetchDirectOverview(pcUrl: String, mode: RouteMode, token: String, cloud: CloudHealthSummary): StudioOverview =
        withContext(Dispatchers.IO) {
            val j = httpRequest("$pcUrl/api/mobile/overview", token = token, connectTimeoutMs = 3_000, readTimeoutMs = 10_000)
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
            val chatObj = j.optJSONObject("chat")
            StudioOverview(
                pcOnline = true,
                routeMode = mode,
                activePcUrl = pcUrl,
                igUsername = ig?.optString("username")?.takeIf { it.isNotBlank() && it != "null" },
                igConnected = ig?.optBoolean("connected", false) ?: false,
                poolAvailable = poolAvailable,
                poolTotal = poolTotal,
                poolUsed = poolUsed,
                maxConcurrency = snap?.optInt("maxConcurrency", 5) ?: 5,
                jobs = parseJobs(snap?.optJSONArray("jobs")),
                runs = parseRuns(j.optJSONArray("runs")),
                chat = parseChat(chatObj?.optJSONArray("messages")),
                chatBusy = chatObj?.optBoolean("busy", false) ?: false,
                serverLogs = parseServerLogs(j.optJSONArray("logs")),
                cloud = cloud,
            )
        }

    suspend fun callBridge(cfg: ConnConfig, action: String, payload: JSONObject = JSONObject(), waitTimeoutMs: Long = 45_000L): JSONObject =
        withContext(Dispatchers.IO) {
            val base = cfg.cloudUrl.trim().trimEnd('/')
            val reqBody = JSONObject().put("action", action).put("payload", payload)
            val created = httpRequest("$base/api/bridge/request", method = "POST", token = cfg.token, jsonBody = reqBody)
            val jobId = created.optJSONObject("job")?.optString("id") ?: throw IllegalStateException("Bridge failed to create job")
            val deadline = System.currentTimeMillis() + waitTimeoutMs
            while (System.currentTimeMillis() < deadline) {
                delay(1_200)
                val poll = httpRequest("$base/api/bridge/job?id=$jobId", token = cfg.token, connectTimeoutMs = 4_000, readTimeoutMs = 6_000)
                val job = poll.optJSONObject("job") ?: continue
                when (job.optString("status")) {
                    "done" -> return@withContext job.optJSONObject("result") ?: JSONObject()
                    "error" -> throw IllegalStateException(job.optString("error").ifBlank { "Bridge task failed" })
                }
            }
            throw IllegalStateException("PC server timed out via Cloudflare Bridge ($action) — ensure Studio is running on PC.")
        }

    suspend fun sendChat(cfg: ConnConfig, directUrl: String?, message: String): String = withContext(Dispatchers.IO) {
        val body = JSONObject().put("message", message)
        val res = if (directUrl != null) {
            httpRequest("$directUrl/api/chat", method = "POST", token = cfg.token, jsonBody = body, readTimeoutMs = 60_000)
        } else {
            callBridge(cfg, "chat", body, waitTimeoutMs = 60_000L)
        }
        res.optJSONObject("reply")?.optString("text")?.ifBlank { null } ?: "Done."
    }

    suspend fun startGenerate(
        cfg: ConnConfig,
        directUrl: String?,
        asins: List<String>,
        country: String,
        prompt: String,
        concurrency: Int,
    ): String = withContext(Dispatchers.IO) {
        val body = JSONObject()
            .put("asins", JSONArray(asins))
            .put("country", country)
            .put("prompt", prompt)
            .put("concurrency", concurrency)
            .put("autoVerify", true)
        val res = if (directUrl != null) {
            httpRequest("$directUrl/api/run", method = "POST", token = cfg.token, jsonBody = body, readTimeoutMs = 20_000)
        } else {
            callBridge(cfg, "generate", body)
        }
        val enq = res.optJSONArray("enqueued")?.length() ?: asins.size
        "Queued $enq ASIN(s) on your PC (${asins.joinToString(", ")})"
    }

    suspend fun draftCaption(directUrl: String, token: String, asin: String, runId: String, mode: String, count: Int): String =
        withContext(Dispatchers.IO) {
            val body = JSONObject()
                .put("asin", asin)
                .put("runId", runId)
                .put("mode", mode)
                .put("count", count)
                .put("useApify", true)
            val res = httpRequest("$directUrl/api/caption", method = "POST", token = token, jsonBody = body, readTimeoutMs = 30_000)
            res.optString("text", "")
        }

    suspend fun publishPost(
        cfg: ConnConfig,
        directUrl: String?,
        run: RunItem,
        mode: String,
        caption: String,
        musicPresetId: String,
    ): String = withContext(Dispatchers.IO) {
        val files = if (mode == "reel") run.reelFiles.take(1) else run.carouselFiles.take(10)
        if (files.isEmpty()) throw IllegalStateException("No ${if (mode == "reel") "video reels" else "carousel images"} found in ${run.runId}")
        val body = JSONObject()
            .put("runId", run.runId)
            .put("asin", run.asin)
            .put("mode", mode)
            .put("files", JSONArray(files))
            .put("caption", caption)
            .put("wait", false)
        if (mode == "carousel" && musicPresetId != "none") {
            body.put("music", JSONObject().put("source", "preset").put("presetId", musicPresetId).put("delivery", "slideshow_reel"))
        }
        val res = if (directUrl != null) {
            httpRequest("$directUrl/api/instagram/publish", method = "POST", token = cfg.token, jsonBody = body, readTimeoutMs = 30_000)
        } else {
            callBridge(cfg, "publish", body)
        }
        res.optJSONObject("job")?.optString("stage")?.ifBlank { null } ?: "Queued for Instagram publishing on PC"
    }

    suspend fun addAccountsBulk(directUrl: String, token: String, lines: String): String = withContext(Dispatchers.IO) {
        val res = httpRequest(
            "$directUrl/api/accounts/bulk",
            method = "POST",
            token = token,
            jsonBody = JSONObject().put("text", lines),
        )
        "Added ${res.optInt("added", 0)} account(s)"
    }

    suspend fun rotateAccount(directUrl: String, token: String) = withContext(Dispatchers.IO) {
        httpRequest("$directUrl/api/accounts/rotate", method = "POST", token = token, jsonBody = JSONObject())
    }

    suspend fun runCloudAutoDmCheck(cfg: ConnConfig): String = withContext(Dispatchers.IO) {
        val res = httpRequest("${cfg.cloudUrl.trimEnd('/')}/api/run", method = "POST", token = cfg.token, jsonBody = JSONObject())
        val r = res.optJSONObject("report")
        "Checked ${r?.optInt("checkedRules", 0) ?: 0} rules · ${r?.optInt("checkedComments", 0) ?: 0} comments · ${r?.optInt("sent", 0) ?: 0} DM(s) sent"
    }

    suspend fun clearCloudAutoDmHistory(cfg: ConnConfig) = withContext(Dispatchers.IO) {
        httpRequest("${cfg.cloudUrl.trimEnd('/')}/api/history/clear", method = "POST", token = cfg.token, jsonBody = JSONObject())
    }

    private fun parseJobs(arr: JSONArray?): List<JobItem> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                add(
                    JobItem(
                        id = o.optString("id", ""),
                        asin = o.optString("asin", o.optString("item", "")),
                        phase = o.optString("phase", ""),
                        note = o.optString("note", ""),
                        fileCount = o.optInt("fileCount", 0),
                        accountLabel = o.optString("accountLabel").takeIf { it.isNotBlank() && it != "null" },
                        error = o.optString("error").takeIf { it.isNotBlank() && it != "null" },
                    ),
                )
            }
        }.reversed()
    }

    private fun parseRuns(arr: JSONArray?): List<RunItem> {
        if (arr == null) return emptyList()
        return buildList {
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val carousels = o.optJSONArray("carousels")
                val reels = o.optJSONArray("reels")
                val cFiles = buildList {
                    if (carousels != null) {
                        for (j in 0 until carousels.length()) {
                            val name = carousels.optJSONObject(j)?.optString("name").orEmpty()
                            if (name.isNotBlank()) add(name)
                        }
                    }
                }
                val rFiles = buildList {
                    if (reels != null) {
                        for (j in 0 until reels.length()) {
                            val name = reels.optJSONObject(j)?.optString("name").orEmpty()
                            if (name.isNotBlank()) add(name)
                        }
                    }
                }
                val pubArr = o.optJSONArray("published")
                var carPub = false
                var reelPub = false
                var lastPermalink: String? = null
                var lastCap: String? = null
                if (pubArr != null) {
                    for (j in 0 until pubArr.length()) {
                        val p = pubArr.optJSONObject(j) ?: continue
                        if (p.optString("mode") == "carousel") carPub = true
                        if (p.optString("mode") == "reel") reelPub = true
                        val link = p.optString("permalink").takeIf { it.isNotBlank() && it != "null" }
                        if (link != null) lastPermalink = link
                        val cap = p.optString("caption").takeIf { it.isNotBlank() && it != "null" }
                        if (cap != null) lastCap = cap
                    }
                }
                add(
                    RunItem(
                        asin = o.optString("asin", ""),
                        runId = o.optString("id", o.optString("runId", "")),
                        product = o.optString("item").takeIf { it.isNotBlank() && it != "null" },
                        createdAt = o.optString("savedAt", o.optString("generationId", "")),
                        imageCount = cFiles.size,
                        reelCount = rFiles.size,
                        carouselFiles = cFiles,
                        reelFiles = rFiles,
                        caption = lastCap,
                        carouselPublished = carPub,
                        reelPublished = reelPub,
                        permalink = lastPermalink,
                    ),
                )
            }
        }
    }

    private fun parseChat(arr: JSONArray?): List<ChatMsg> {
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
