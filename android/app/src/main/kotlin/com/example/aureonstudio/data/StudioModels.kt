package com.example.aureonstudio.data

enum class RouteMode(val label: String) {
    DIRECT_LAN("PC Direct (Wi-Fi)"),
    DIRECT_TUNNEL("PC Tunnel (Cloudflare)"),
    CLOUD_BRIDGE("Cloudflare Bridge"),
    CLOUD_ONLY("PC Offline (24/7 Cloud)"),
    DISCONNECTED("Not Paired"),
}

data class ConnConfig(
    val cloudUrl: String = DEFAULT_CLOUD_URL,
    val token: String = "",
    val lanUrl: String = "",
    val tunnelUrl: String = "",
    val customDirectUrl: String = "",
) {
    companion object {
        const val DEFAULT_CLOUD_URL = "https://aureon-autodm.aureonecom.workers.dev"
    }
}

data class JobItem(
    val id: String,
    val asin: String,
    val phase: String,
    val note: String,
    val fileCount: Int,
    val accountLabel: String?,
    val error: String?,
)

data class RunItem(
    val asin: String,
    val runId: String,
    val product: String?,
    val createdAt: String,
    val imageCount: Int,
    val reelCount: Int,
    val carouselFiles: List<String> = emptyList(),
    val reelFiles: List<String> = emptyList(),
    val caption: String?,
    val carouselPublished: Boolean,
    val reelPublished: Boolean,
    val permalink: String?,
)

data class ChatActionItem(
    val tool: String,
    val ok: Boolean,
    val summary: String,
)

data class ChatMsg(
    val id: String,
    val role: String,
    val text: String,
    val createdAt: String,
    val actions: List<ChatActionItem> = emptyList(),
)

data class AutoDmLogItem(
    val at: String,
    val username: String,
    val commentText: String,
    val ok: Boolean,
    val replyText: String?,
    val error: String?,
    val commentReplyOk: Boolean?,
    val commentReplyText: String?,
    val source: String?,
)

data class ServerLogItem(
    val level: String,
    val text: String,
    val at: String,
)

data class CloudHealthSummary(
    val ok: Boolean = false,
    val pollingEnabled: Boolean = false,
    val activeRules: Int = 0,
    val totalRules: Int = 0,
    val intervalMs: Int? = null,
    val usagePct: Int? = null,
    val lastPollAt: String? = null,
    val lastError: String? = null,
    val logs: List<AutoDmLogItem> = emptyList(),
)

data class StudioOverview(
    val pcOnline: Boolean = false,
    val routeMode: RouteMode = RouteMode.DISCONNECTED,
    val activePcUrl: String? = null,
    val igUsername: String? = null,
    val igConnected: Boolean = false,
    val poolAvailable: Int = 0,
    val poolTotal: Int = 0,
    val poolUsed: Int = 0,
    val maxConcurrency: Int = 5,
    val jobs: List<JobItem> = emptyList(),
    val runs: List<RunItem> = emptyList(),
    val chat: List<ChatMsg> = emptyList(),
    val chatBusy: Boolean = false,
    val serverLogs: List<ServerLogItem> = emptyList(),
    val cloud: CloudHealthSummary = CloudHealthSummary(),
)
