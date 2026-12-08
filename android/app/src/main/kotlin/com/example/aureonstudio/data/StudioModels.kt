package com.example.aureonstudio.data

enum class RouteMode(val label: String) {
    DIRECT_LAN("Wi-Fi Direct"),
    DIRECT_TUNNEL("Cloudflare Tunnel"),
    CLOUD_BRIDGE("Cloudflare Bridge"),
    CLOUD_STUDIO("Cloud Mode · No PC"),
    CLOUD_ONLY("PC Offline · Cloud Only"),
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

data class JobStepItem(
    val id: String,
    val label: String,
    val state: String, // "pending", "active", "done", "skipped"
)

data class JobItem(
    val id: String,
    val asin: String,
    val phase: String, // "queued", "running", "done", "error"
    val note: String,
    val fileCount: Int,
    val accountLabel: String?,
    val targetIgUserId: String? = null,
    val targetUsername: String? = null,
    val brandName: String? = null,
    val error: String?,
    val steps: List<JobStepItem> = emptyList(),
    val startedAt: String? = null,
    val finishedAt: String? = null,
    val runId: String? = null,
    val verified: Boolean? = null,
    val ghRunUrl: String? = null,
    val durationMs: Long? = null,
    val estimatedTotalMs: Long? = null,
    val estimateSource: String = "baseline",
    val estimateSamples: Int = 0,
)

data class PublishJobItem(
    val id: String,
    val runId: String,
    val asin: String,
    val mode: String,
    val phase: String,
    val stage: String,
    val username: String?,
    val igUserId: String?,
    val permalink: String?,
    val error: String?,
)

data class MediaFileItem(
    val name: String,
    val label: String,
    val url: String,
    val size: Long,
    val kind: String,
    val proxyUrl: String? = null,
    val downloadUrl: String? = null,
    val driveUrl: String? = null,
    val driveViewUrl: String? = null,
)

data class PublishedPostItem(
    val mode: String,
    val username: String,
    val igUserId: String? = null,
    val permalink: String? = null,
    val publishedAt: String? = null,
)

data class RunItem(
    val asin: String,
    val runId: String,
    val product: String?,
    val createdAt: String,
    val imageCount: Int,
    val reelCount: Int,
    val carouselItems: List<MediaFileItem> = emptyList(),
    val reelItems: List<MediaFileItem> = emptyList(),
    val caption: String?,
    val carouselPublished: Boolean,
    val reelPublished: Boolean,
    val permalink: String?,
    val targetIgUserId: String? = null,
    val targetUsername: String? = null,
    val brandName: String? = null,
    val watermarkApplied: Boolean = false,
    val watermarkedFor: String? = null,
    val publishedEntries: List<PublishedPostItem> = emptyList(),
) {
    val carouselFiles: List<String> get() = carouselItems.map { it.name }
    val reelFiles: List<String> get() = reelItems.map { it.name }
    val assignedIgUserId: String?
        get() = publishedEntries.firstOrNull { !it.igUserId.isNullOrBlank() }?.igUserId
            ?: targetIgUserId?.takeIf { it.isNotBlank() }
    val assignedUsername: String?
        get() = publishedEntries.firstOrNull { it.username.isNotBlank() }?.username
            ?: targetUsername?.takeIf { it.isNotBlank() }
}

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

data class LocalChatThread(
    val id: String,
    val title: String,
    val updatedAt: Long,
    val messages: List<ChatMsg>,
)

data class PixiiAccountItem(
    val id: String,
    val label: String,
    val email: String,
    val enabled: Boolean,
    val status: String,
    val generations: Int,
    val lastUsedAt: String?,
    val lastError: String?,
    val sessionExists: Boolean,
    val isNext: Boolean,
)

data class IgBrandProfile(
    val brandName: String = "",
    val niche: String = "",
    val visualStyle: String = "",
    val watermarkText: String = "",
    val watermarkEnabled: Boolean = true,
    val watermarkPosition: String = "bottom-right",
    val videoBrandNote: String = "",
    val hashtags: String = "",
)

data class IgAccountItem(
    val igUserId: String,
    val username: String,
    val loginType: String,
    val active: Boolean,
    val brandProfile: IgBrandProfile? = null,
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

data class AppVersionInfo(
    val versionCode: Int,
    val versionName: String,
    val notes: String,
    val apkUrl: String,
    val sizeBytes: Long = 0L,
    val source: String = "",
)

data class UpdateDownloadState(
    val downloading: Boolean = false,
    val percent: Int = 0,
    val downloadedBytes: Long = 0L,
    val totalBytes: Long = 0L,
    val readyFilePath: String? = null,
    val needsPermission: Boolean = false,
    val error: String? = null,
)

data class IgOAuthAvailability(
    val instagramReady: Boolean = false,
    val facebookReady: Boolean = false,
    val redirectUri: String = "${ConnConfig.DEFAULT_CLOUD_URL}/auth/instagram/callback",
)

data class TimingStatsSummary(
    val sampleCount: Int = 0,
    val avgDurationMs: Long? = null,
    val cloudSampleCount: Int = 0,
    val cloudAvgMs: Long? = null,
    val pcSampleCount: Int = 0,
    val pcAvgMs: Long? = null,
    val baselineCloudMs: Long = 300_000L,
    val baselinePcMs: Long = 240_000L,
)

data class GDriveStatusInfo(
    val connected: Boolean = false,
    val mode: String = "none",
    val hasScriptUrl: Boolean = false,
    val oauthReady: Boolean = false,
    val oauthConnected: Boolean = false,
    val folderId: String? = null,
    val redirectUri: String = "${ConnConfig.DEFAULT_CLOUD_URL}/auth/gdrive/callback",
)

data class StudioOverview(
    val pcOnline: Boolean = false,
    val cloudStudioEnabled: Boolean = false,
    val hasGithubRunner: Boolean = false,
    val routeMode: RouteMode = RouteMode.DISCONNECTED,
    val activePcUrl: String? = null,
    val igUsername: String? = null,
    val igUserId: String? = null,
    val igConnected: Boolean = false,
    val igAccounts: List<IgAccountItem> = emptyList(),
    val igOAuth: IgOAuthAvailability = IgOAuthAvailability(),
    val gdrive: GDriveStatusInfo = GDriveStatusInfo(),
    val timingStats: TimingStatsSummary = TimingStatsSummary(),
    val poolAvailable: Int = 0,
    val poolTotal: Int = 0,
    val poolUsed: Int = 0,
    val pixiiAccounts: List<PixiiAccountItem> = emptyList(),
    val maxConcurrency: Int = 5,
    val jobs: List<JobItem> = emptyList(),
    val publishJobs: List<PublishJobItem> = emptyList(),
    val runs: List<RunItem> = emptyList(),
    val serverChat: List<ChatMsg> = emptyList(),
    val chatBusy: Boolean = false,
    val serverLogs: List<ServerLogItem> = emptyList(),
    val cloud: CloudHealthSummary = CloudHealthSummary(),
    val latestAppVersion: AppVersionInfo? = null,
) {
    val canOperateStudio: Boolean
        get() = pcOnline || cloudStudioEnabled
}
