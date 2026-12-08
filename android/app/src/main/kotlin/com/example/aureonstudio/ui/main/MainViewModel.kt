package com.example.aureonstudio.ui.main

import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.example.aureonstudio.data.AppVersionInfo
import com.example.aureonstudio.data.ChatMsg
import com.example.aureonstudio.data.CloudHealthSummary
import com.example.aureonstudio.data.ConfigStore
import com.example.aureonstudio.data.ConnConfig
import com.example.aureonstudio.data.GDriveStatusInfo
import com.example.aureonstudio.data.LocalChatStore
import com.example.aureonstudio.data.LocalChatThread
import com.example.aureonstudio.data.MediaFileItem
import com.example.aureonstudio.data.OverviewCacheStore
import com.example.aureonstudio.data.RouteMode
import com.example.aureonstudio.data.RunItem
import com.example.aureonstudio.data.StudioClient
import com.example.aureonstudio.data.StudioOverview
import com.example.aureonstudio.data.UpdateDownloadState
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.File

data class AppUiState(
    val config: ConnConfig = ConnConfig(),
    val overview: StudioOverview = StudioOverview(),
    val chatThreads: List<LocalChatThread> = emptyList(),
    val activeThreadId: String = "",
    val loading: Boolean = false,
    val chatBusy: Boolean = false,
    val busyAction: String? = null,
    val notice: String? = null,
    val error: String? = null,
    val captionsByRun: Map<String, String> = emptyMap(),
    val installedVersionCode: Int = 6,
    val installedVersionName: String = "3.3",
    val availableUpdate: AppVersionInfo? = null,
    val updateDismissedForCode: Int? = null,
    val updateProgress: UpdateDownloadState = UpdateDownloadState(),
    val testingCloud: Boolean = false,
    val cloudTestOk: Boolean? = null,
    val cloudTestResult: String? = null,
) {
    val activeThread: LocalChatThread?
        get() = chatThreads.firstOrNull { it.id == activeThreadId } ?: chatThreads.firstOrNull()

    val activeMessages: List<ChatMsg>
        get() = activeThread?.messages ?: emptyList()
}

class MainViewModel(app: Application) : AndroidViewModel(app) {
    private val store = ConfigStore(app)
    private val chatStore = LocalChatStore(app)
    private val overviewCache = OverviewCacheStore(app)
    private val client = StudioClient()

    private var sseJob: Job? = null
    private var sseTargetUrl: String? = null
    private var refreshInFlight = false
    private val connectivityManager = runCatching {
        app.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    }.getOrNull()
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            if (_ui.value.config.token.isNotBlank() || _ui.value.config.lanUrl.isNotBlank()) {
                refresh(silent = true)
                checkForUpdates(manual = false)
            }
        }
    }

    private val _ui = MutableStateFlow(initState())
    val ui: StateFlow<AppUiState> = _ui.asStateFlow()

    private fun initState(): AppUiState {
        val cfg = store.load()
        val threads = chatStore.loadThreads()
        val (vCode, vName) = StudioClient.getInstalledAppVersion(getApplication())
        val initialOverview = if (cfg.token.isNotBlank()) {
            overviewCache.load(client) ?: StudioOverview(
                pcOnline = false,
                cloudStudioEnabled = true,
                routeMode = RouteMode.CLOUD_STUDIO,
            )
        } else {
            StudioOverview()
        }
        return AppUiState(
            config = cfg,
            overview = initialOverview,
            chatThreads = threads,
            activeThreadId = threads.firstOrNull()?.id.orEmpty(),
            installedVersionCode = vCode,
            installedVersionName = vName,
        )
    }

    init {
        runCatching { connectivityManager?.registerDefaultNetworkCallback(networkCallback) }
        refresh()
        checkForUpdates(manual = false)
        viewModelScope.launch {
            while (true) {
                val hasActiveWork = _ui.value.overview.jobs.any { it.phase == "running" || it.phase == "queued" } ||
                    _ui.value.overview.publishJobs.any { it.phase == "running" || it.phase == "queued" }
                val interval = if (hasActiveWork) 1_600L else 5_500L
                delay(interval)
                if (_ui.value.config.token.isNotBlank() || _ui.value.config.lanUrl.isNotBlank()) {
                    refresh(silent = true)
                }
            }
        }
    }

    fun clearBanners() {
        _ui.update { it.copy(notice = null, error = null) }
    }

    fun saveConfig(next: ConnConfig, reconnect: Boolean = true) {
        store.save(next)
        val saved = store.load()
        if (saved.token.isBlank()) overviewCache.clear()
        _ui.update {
            it.copy(
                config = saved,
                notice = "Connection settings saved permanently",
                error = null,
                cloudTestResult = null,
                cloudTestOk = null,
            )
        }
        if (reconnect) refresh()
    }

    fun applyPairingJson(raw: String) {
        try {
            val next = store.parsePairingJson(raw)
            store.save(next)
            val saved = store.load()
            _ui.update {
                it.copy(
                    config = saved,
                    notice = "Paired permanently with 24/7 Cloud Studio",
                    error = null,
                    cloudTestResult = null,
                    cloudTestOk = null,
                )
            }
            refresh()
        } catch (err: Exception) {
            _ui.update { it.copy(error = "Invalid Pairing Config: ${err.message}") }
        }
    }

    fun copyPairingJson(cloudUrl: String, token: String) {
        val clean = ConfigStore.sanitizeToken(token)
        if (clean.isBlank()) {
            _ui.update { it.copy(cloudTestOk = false, cloudTestResult = "Enter or apply your Access Key first before copying.") }
            return
        }
        val json = ConfigStore.exportPairingJson(
            _ui.value.config.copy(cloudUrl = cloudUrl, token = clean),
        )
        runCatching {
            val cm = getApplication<Application>().getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(ClipData.newPlainText("Aureon Pairing", json))
        }
        _ui.update {
            it.copy(
                cloudTestOk = true,
                cloudTestResult = "Permanent Cloud Pairing Config copied — paste on any phone to connect 24/7.",
            )
        }
    }

    fun testCloudConnection(cloudUrl: String, token: String) {
        viewModelScope.launch {
            _ui.update { it.copy(testingCloud = true, cloudTestResult = "Testing Cloudflare Worker…", cloudTestOk = null) }
            val (ok, msg) = client.testCloudConnection(cloudUrl, token)
            _ui.update { it.copy(testingCloud = false, cloudTestOk = ok, cloudTestResult = msg) }
        }
    }

    private fun ensureSseListener(directUrl: String?, token: String) {
        if (directUrl == null || token.isBlank()) {
            sseJob?.cancel()
            sseJob = null
            sseTargetUrl = null
            return
        }
        if (sseTargetUrl == directUrl && sseJob?.isActive == true) return
        sseJob?.cancel()
        sseTargetUrl = directUrl
        sseJob = viewModelScope.launch {
            var lastRefreshMs = 0L
            while (isActive && _ui.value.overview.activePcUrl == directUrl) {
                client.observeSseEvents(
                    pcUrl = directUrl,
                    token = token,
                    shouldContinue = { isActive && _ui.value.overview.activePcUrl == directUrl },
                    onEvent = {
                        val now = System.currentTimeMillis()
                        if (now - lastRefreshMs >= 350L) {
                            lastRefreshMs = now
                            refresh(silent = true)
                        }
                    },
                )
                delay(2_000)
            }
        }
    }

    fun refresh(silent: Boolean = false) {
        viewModelScope.launch {
            if (silent && refreshInFlight) return@launch
            refreshInFlight = true
            if (!silent) _ui.update { it.copy(loading = true, error = null) }
            val cfg0 = store.load()
            if (cfg0.token.isBlank() && cfg0.customDirectUrl.isBlank() && cfg0.lanUrl.isBlank()) {
                refreshInFlight = false
                _ui.update {
                    it.copy(
                        loading = false,
                        overview = StudioOverview(routeMode = RouteMode.DISCONNECTED),
                    )
                }
                return@launch
            }

            try {
                var activeCfg = cfg0
                var cloudHealth = CloudHealthSummary()
                var cloudOnline = false
                var cloudStudioEnabled = false
                var bridgeFallback: StudioOverview? = null
                var cloudProbeErr: String? = null
                var cloudProbed = false

                if (cfg0.cloudUrl.isNotBlank() && cfg0.token.isNotBlank()) {
                    try {
                        val probed = client.fetchCloudStatus(cfg0)
                        cloudProbed = true
                        activeCfg = probed.cfg
                        if (activeCfg != cfg0) store.save(activeCfg)
                        cloudHealth = probed.cloudHealth
                        cloudOnline = probed.pcOnlineFromCloud
                        cloudStudioEnabled = probed.cloudStudioEnabled
                        bridgeFallback = probed.fallbackSnapshot
                    } catch (err: Exception) {
                        cloudProbeErr = err.message ?: "Cloudflare status request failed"
                    }
                }

                val skipStaleTunnel = cloudProbed && !cloudOnline && activeCfg.customDirectUrl.isBlank()
                val direct = client.findReachableDirectPcUrl(activeCfg, skipStaleTunnel = skipStaleTunnel)
                val isAuthErr = cloudProbeErr?.contains("401") == true
                val prev = _ui.value.overview
                val overview = if (direct != null) {
                    val (pcUrl, mode) = direct
                    client.fetchDirectOverview(pcUrl, mode, activeCfg.token, cloudHealth, cacheStore = overviewCache)
                } else if (cloudOnline && bridgeFallback != null) {
                    bridgeFallback
                } else if (cloudStudioEnabled && activeCfg.cloudUrl.isNotBlank() && activeCfg.token.isNotBlank()) {
                    try {
                        client.fetchCloudOverview(activeCfg, cloudHealth, cacheStore = overviewCache)
                    } catch (err: Exception) {
                        cloudProbeErr = err.message ?: "Cloudflare overview request failed"
                        if (prev.runs.isNotEmpty() || prev.pixiiAccounts.isNotEmpty() || prev.igAccounts.isNotEmpty()) {
                            prev.copy(pcOnline = false, activePcUrl = null, cloudStudioEnabled = true, routeMode = RouteMode.CLOUD_STUDIO)
                        } else {
                            StudioOverview(
                                pcOnline = false,
                                cloudStudioEnabled = true,
                                routeMode = RouteMode.CLOUD_STUDIO,
                                cloud = cloudHealth,
                            )
                        }
                    }
                } else if (!cloudProbed && cfg0.token.isNotBlank() && !isAuthErr) {
                    // Preserve paired Cloud state & cached Gallery/accounts across transient network/sleep blips.
                    val cached = overviewCache.load(client)
                    val kept = when {
                        prev.runs.isNotEmpty() || prev.pixiiAccounts.isNotEmpty() || prev.igAccounts.isNotEmpty() -> prev
                        cached != null -> cached
                        else -> StudioOverview()
                    }
                    kept.copy(pcOnline = false, activePcUrl = null, cloudStudioEnabled = true, routeMode = RouteMode.CLOUD_STUDIO)
                } else {
                    StudioOverview(
                        pcOnline = false,
                        routeMode = if (cloudHealth.ok) RouteMode.CLOUD_ONLY else RouteMode.DISCONNECTED,
                        cloud = cloudHealth,
                    )
                }

                ensureSseListener(overview.activePcUrl, activeCfg.token)

                val visibleErr = if (!silent && (!overview.canOperateStudio || cloudProbeErr != null) && cloudProbeErr != null) {
                    if (isAuthErr) {
                        "Cloudflare Access Key rejected (401) — check Settings -> Connection & Pairing."
                    } else if (!overview.canOperateStudio) {
                        "Cloudflare unreachable: $cloudProbeErr"
                    } else {
                        null
                    }
                } else {
                    null
                }

                _ui.update { state ->
                    val mergedCaptions = state.captionsByRun.toMutableMap()
                    for (r in overview.runs) {
                        if (!mergedCaptions.containsKey(r.runId) && !r.caption.isNullOrBlank()) {
                            mergedCaptions[r.runId] = r.caption
                        }
                    }
                    state.copy(
                        config = activeCfg,
                        overview = overview,
                        loading = false,
                        error = visibleErr ?: if (!silent) null else state.error,
                        captionsByRun = mergedCaptions,
                        availableUpdate = overview.latestAppVersion?.takeIf { it.versionCode > state.installedVersionCode }
                            ?: state.availableUpdate,
                    )
                }
            } catch (err: Exception) {
                if (!silent) {
                    _ui.update { it.copy(loading = false, error = err.message ?: "Refresh failed") }
                } else {
                    _ui.update { it.copy(loading = false) }
                }
            } finally {
                refreshInFlight = false
            }
        }
    }

    private fun isCloudDirect(ov: StudioOverview = _ui.value.overview): Boolean =
        !ov.pcOnline && ov.cloudStudioEnabled

    // -------------------------------- Local Multi-Chat Management (Home Tab)

    fun createNewChat() {
        val fresh = LocalChatStore.newThread()
        _ui.update { state ->
            val cleaned = listOf(fresh) + state.chatThreads.filter { it.messages.isNotEmpty() || it.id != state.activeThreadId }
            chatStore.saveThreads(cleaned)
            state.copy(chatThreads = cleaned, activeThreadId = fresh.id, error = null)
        }
        viewModelScope.launch {
            val s = _ui.value
            client.resetServerChat(s.config, s.overview.activePcUrl, cloudDirect = isCloudDirect(s.overview))
        }
    }

    fun selectChatThread(threadId: String) {
        _ui.update { state ->
            if (state.chatThreads.any { it.id == threadId }) state.copy(activeThreadId = threadId) else state
        }
    }

    fun deleteChatThread(threadId: String) {
        _ui.update { state ->
            val remaining = state.chatThreads.filterNot { it.id == threadId }.ifEmpty { listOf(LocalChatStore.newThread()) }
            val nextActive = if (state.activeThreadId == threadId) remaining.first().id else state.activeThreadId
            chatStore.saveThreads(remaining)
            state.copy(chatThreads = remaining, activeThreadId = nextActive)
        }
    }

    private fun appendToThread(threadId: String, msg: ChatMsg, firstUserTitle: String? = null) {
        _ui.update { state ->
            val updated = state.chatThreads.map { t ->
                if (t.id != threadId) t
                else t.copy(
                    title = if (t.messages.isEmpty() && firstUserTitle != null) LocalChatStore.deriveTitle(firstUserTitle) else t.title,
                    updatedAt = System.currentTimeMillis(),
                    messages = t.messages + msg,
                )
            }
            val sorted = updated.sortedByDescending { if (it.id == threadId) Long.MAX_VALUE else it.updatedAt }
            chatStore.saveThreads(sorted)
            state.copy(chatThreads = sorted)
        }
    }

    fun sendChatMessage(message: String) {
        val clean = message.trim()
        if (clean.isBlank()) return
        val threadId = _ui.value.activeThread?.id ?: LocalChatStore.newThread().also { fresh ->
            _ui.update { it.copy(chatThreads = listOf(fresh) + it.chatThreads, activeThreadId = fresh.id) }
        }.id

        val userMsg = ChatMsg(
            id = "u_${System.currentTimeMillis()}",
            role = "user",
            text = clean,
            createdAt = "",
        )
        appendToThread(threadId, userMsg, firstUserTitle = clean)

        viewModelScope.launch {
            _ui.update { it.copy(chatBusy = true, error = null, notice = null) }
            try {
                val s = _ui.value
                val reply = client.sendChat(s.config, s.overview.activePcUrl, clean, cloudDirect = isCloudDirect(s.overview))
                appendToThread(threadId, reply)
                _ui.update { it.copy(chatBusy = false) }
                refresh(silent = true)
            } catch (err: Exception) {
                val errMsg = ChatMsg(
                    id = "e_${System.currentTimeMillis()}",
                    role = "assistant",
                    text = "Request failed: ${err.message ?: "Check Studio connection"}",
                    createdAt = "",
                )
                appendToThread(threadId, errMsg)
                _ui.update { it.copy(chatBusy = false, error = err.message ?: "Assistant error") }
            }
        }
    }

    // -------------------------------- Studio Generation

    fun generateAsins(
        rawInput: String,
        country: String,
        prompt: String,
        concurrency: Int,
        targetIgUserId: String? = null,
        targetUsername: String? = null,
    ) {
        val tokens = rawInput.split(Regex("[\\s,;]+")).map { it.trim().uppercase() }.filter { it.isNotBlank() }.distinct()
        if (tokens.isEmpty()) {
            _ui.update { it.copy(error = "Enter one or more Amazon ASINs (e.g. B0HS9XKTQT)") }
            return
        }
        viewModelScope.launch {
            val s0 = _ui.value
            val cloudMode = isCloudDirect(s0.overview)
            _ui.update {
                it.copy(
                    busyAction = if (cloudMode) "Dispatching GitHub Cloud Runner…" else "Starting generation on PC…",
                    error = null,
                    notice = null,
                )
            }
            try {
                val msg = client.startGenerate(
                    s0.config,
                    s0.overview.activePcUrl,
                    tokens,
                    country,
                    prompt,
                    concurrency,
                    cloudDirect = cloudMode,
                    targetIgUserId = targetIgUserId,
                    targetUsername = targetUsername,
                )
                _ui.update { it.copy(busyAction = null, notice = msg) }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Failed to queue generation") }
            }
        }
    }

    // -------------------------------- Gallery 1-Button Auto-Caption & Publish

    fun updateCaptionForRun(runId: String, text: String) {
        _ui.update { it.copy(captionsByRun = it.captionsByRun + (runId to text)) }
    }

    fun publishFromGallery(
        run: RunItem,
        mode: String,
        targetIgUserId: String?,
        targetUsername: String?,
        musicPresetId: String,
        customCaption: String?,
    ) {
        viewModelScope.launch {
            val handle = targetUsername?.let { "@$it" } ?: "Instagram"
            _ui.update { it.copy(busyAction = "Writing caption & posting ${run.asin} ($mode) to $handle…", error = null) }
            try {
                val s = _ui.value
                val msg = client.publishOneButton(
                    cfg = s.config,
                    directUrl = s.overview.activePcUrl,
                    run = run,
                    mode = mode,
                    targetIgUserId = targetIgUserId,
                    targetUsername = targetUsername,
                    musicPresetId = musicPresetId,
                    customCaption = customCaption,
                    cloudDirect = isCloudDirect(s.overview),
                )
                _ui.update { it.copy(busyAction = null, notice = msg) }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Publish failed") }
            }
        }
    }

    // -------------------------------- Settings (Pixii Pool, Instagram Accounts, Auto-DM)

    fun addAccountsBulk(raw: String) {
        if (raw.isBlank()) return
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Adding Pixii accounts…", error = null) }
            try {
                val s = _ui.value
                val res = client.addAccountsBulk(s.config, s.overview.activePcUrl, raw, cloudDirect = isCloudDirect(s.overview))
                _ui.update { it.copy(busyAction = null, notice = res) }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Add accounts failed") }
            }
        }
    }

    fun pixiiAction(operation: String, accountId: String? = null, labelNotice: String) {
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = labelNotice, error = null) }
            try {
                val s = _ui.value
                client.pixiiAccountAction(s.config, s.overview.activePcUrl, operation, accountId, cloudDirect = isCloudDirect(s.overview))
                _ui.update { it.copy(busyAction = null, notice = labelNotice) }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Account action failed") }
            }
        }
    }

    fun selectInstagramAccount(igUserId: String, username: String) {
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Switching Instagram to @$username…", error = null) }
            try {
                val s = _ui.value
                client.selectInstagramAccount(s.config, s.overview.activePcUrl, igUserId, cloudDirect = isCloudDirect(s.overview))
                _ui.update { it.copy(busyAction = null, notice = "Active Instagram: @$username") }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Switch failed") }
            }
        }
    }

    fun saveIgBrandProfile(igUserId: String, username: String, profile: com.example.aureonstudio.data.IgBrandProfile) {
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Saving branding for @$username…", error = null) }
            try {
                val s = _ui.value
                client.saveIgBrandProfile(s.config, s.overview.activePcUrl, igUserId, profile, cloudDirect = isCloudDirect(s.overview))
                _ui.update { it.copy(busyAction = null, notice = "Saved branding & watermark for @$username") }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Could not save branding") }
            }
        }
    }

    fun assignRunToAccount(runId: String, igUserId: String, username: String) {
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Assigning product to @$username…", error = null) }
            try {
                val s = _ui.value
                client.assignRunAccount(s.config, s.overview.activePcUrl, runId, igUserId, username, cloudDirect = isCloudDirect(s.overview))
                _ui.update { it.copy(busyAction = null, notice = "Assigned run to @$username") }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Assign failed") }
            }
        }
    }

    fun connectInstagramAccount(igToken: String, igUserIdHint: String) {
        val s = _ui.value
        val directOrCloud = s.overview.activePcUrl
            ?: if (isCloudDirect(s.overview) && s.config.cloudUrl.isNotBlank()) s.config.cloudUrl.trimEnd('/') else null
        if (directOrCloud == null) {
            _ui.update { it.copy(error = "Connect via Wi-Fi, Tunnel, or Cloud Mode to link an IG account.") }
            return
        }
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Connecting Instagram account…", error = null) }
            try {
                val msg = client.connectInstagramAccount(directOrCloud, s.config.token, igToken, igUserIdHint)
                _ui.update { it.copy(busyAction = null, notice = msg) }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Connect failed") }
            }
        }
    }

    fun removeInstagramAccount(igUserId: String, username: String) {
        val s = _ui.value
        val directOrCloud = s.overview.activePcUrl
            ?: if (isCloudDirect(s.overview) && s.config.cloudUrl.isNotBlank()) s.config.cloudUrl.trimEnd('/') else null
        if (directOrCloud == null) return
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Removing @$username…", error = null) }
            try {
                client.removeInstagramAccount(directOrCloud, s.config.token, igUserId)
                _ui.update { it.copy(busyAction = null, notice = "Removed @$username") }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Remove failed") }
            }
        }
    }

    fun startInstagramLogin(provider: String = "auto", onOpenBrowser: (String) -> Unit) {
        val s = _ui.value
        if (s.config.token.isBlank()) {
            _ui.update { it.copy(error = "Pair Cloudflare Access Key in Settings -> Connection first.") }
            return
        }
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Opening ${if (provider == "facebook") "Meta" else "Instagram"} Login…", error = null) }
            try {
                val (authUrl, _) = client.startInstagramOAuth(s.config, provider)
                _ui.update { it.copy(busyAction = null) }
                onOpenBrowser(authUrl)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Could not start Instagram Login") }
            }
        }
    }

    fun saveInstagramAppCredentials(igAppId: String, igAppSecret: String, onSaved: () -> Unit = {}) {
        val s = _ui.value
        if (s.config.token.isBlank()) {
            _ui.update { it.copy(error = "Pair Cloudflare Access Key first.") }
            return
        }
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Saving Instagram App credentials…", error = null) }
            try {
                val updatedOAuth = client.saveInstagramOAuthAppCreds(s.config, igAppId, igAppSecret)
                _ui.update { st ->
                    st.copy(
                        busyAction = null,
                        notice = "Instagram App credentials saved — ready to sign in!",
                        overview = st.overview.copy(igOAuth = updatedOAuth),
                    )
                }
                onSaved()
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Failed to save Instagram App credentials") }
            }
        }
    }

    fun handleOAuthRedirect(uri: Uri?) {
        if (uri == null || uri.scheme != "aureonstudio") return
        if (uri.host == "gdrive-auth") {
            val ok = uri.getQueryParameter("ok") == "1"
            if (ok) {
                _ui.update { it.copy(notice = "Google Drive connected! New generations will auto-backup to Drive.", error = null) }
                refresh(silent = false)
            } else {
                val err = uri.getQueryParameter("error")?.takeIf { it.isNotBlank() } ?: "Google Drive login cancelled"
                _ui.update { it.copy(error = err) }
            }
            return
        }
        if (uri.host != "ig-auth") return
        val ok = uri.getQueryParameter("ok") == "1"
        if (ok) {
            val username = uri.getQueryParameter("username")?.takeIf { it.isNotBlank() } ?: "instagram"
            _ui.update { it.copy(notice = "Logged in with Instagram as @$username!", error = null) }
            viewModelScope.launch {
                val s = _ui.value
                val pcUrl = s.overview.activePcUrl
                if (pcUrl != null && s.config.token.isNotBlank()) {
                    client.syncCloudIgToPc(pcUrl, s.config.token)
                }
                refresh(silent = false)
            }
        } else {
            val err = uri.getQueryParameter("error")?.takeIf { it.isNotBlank() } ?: "Instagram login cancelled"
            _ui.update { it.copy(error = err) }
        }
    }

    fun copyTextToClipboard(label: String, text: String, noticeMsg: String) {
        runCatching {
            val cm = getApplication<Application>().getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(ClipData.newPlainText(label, text))
        }
        _ui.update { it.copy(notice = noticeMsg, error = null) }
    }

    fun downloadMediaItem(item: MediaFileItem, asin: String) {
        val s = _ui.value
        runCatching {
            client.enqueueDeviceDownload(getApplication(), s.config, s.overview.activePcUrl, item, asin)
        }.onSuccess {
            _ui.update { it.copy(notice = "Downloading ${item.label.ifBlank { asin }} to Downloads/Aureon Studio", error = null) }
        }.onFailure { err ->
            _ui.update { it.copy(error = "Download failed: ${err.message}") }
        }
    }

    fun downloadAllMedia(items: List<MediaFileItem>, asin: String) {
        if (items.isEmpty()) return
        val s = _ui.value
        runCatching {
            items.forEach { item ->
                client.enqueueDeviceDownload(getApplication(), s.config, s.overview.activePcUrl, item, asin)
            }
        }.onSuccess {
            _ui.update { it.copy(notice = "Downloading ${items.size} file(s) to Downloads/Aureon Studio", error = null) }
        }.onFailure { err ->
            _ui.update { it.copy(error = "Download failed: ${err.message}") }
        }
    }

    fun saveGDriveSettings(scriptUrl: String?, clientId: String?, clientSecret: String?, folderId: String?) {
        val s = _ui.value
        if (s.config.token.isBlank()) {
            _ui.update { it.copy(error = "Pair Cloudflare Access Key first.") }
            return
        }
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Saving Google Drive settings…", error = null) }
            try {
                val updated = client.saveGDriveConfig(s.config, scriptUrl, clientId, clientSecret, folderId, clear = false)
                _ui.update { st ->
                    st.copy(
                        busyAction = null,
                        notice = if (updated.connected) "Google Drive connected (${updated.mode})" else "Google Drive settings saved",
                        overview = st.overview.copy(gdrive = updated),
                    )
                }
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Failed to save Google Drive config") }
            }
        }
    }

    fun disconnectGDrive() {
        val s = _ui.value
        if (s.config.token.isBlank()) return
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Disconnecting Google Drive…", error = null) }
            try {
                val updated = client.saveGDriveConfig(s.config, clear = true)
                _ui.update { st ->
                    st.copy(
                        busyAction = null,
                        notice = "Disconnected Google Drive storage",
                        overview = st.overview.copy(gdrive = updated),
                    )
                }
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Failed to disconnect Google Drive") }
            }
        }
    }

    fun startGDriveLogin(onOpenBrowser: (String) -> Unit) {
        val s = _ui.value
        if (s.config.token.isBlank()) {
            _ui.update { it.copy(error = "Pair Cloudflare Access Key first.") }
            return
        }
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Opening Google Drive Login…", error = null) }
            try {
                val (authUrl, _) = client.startGDriveOAuth(s.config)
                _ui.update { it.copy(busyAction = null) }
                onOpenBrowser(authUrl)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Could not start Google Drive OAuth") }
            }
        }
    }

    fun runCloudAutoDm() {
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Scanning Reels comments on Cloudflare…", error = null) }
            try {
                val msg = client.runCloudAutoDmCheck(_ui.value.config)
                _ui.update { it.copy(busyAction = null, notice = msg) }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Auto-DM check failed") }
            }
        }
    }

    fun clearCloudHistory() {
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Clearing Auto-DM history…", error = null) }
            try {
                client.clearCloudAutoDmHistory(_ui.value.config)
                _ui.update { it.copy(busyAction = null, notice = "Auto-DM logs cleared") }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Failed to clear history") }
            }
        }
    }

    // -------------------------------- Live In-App App Updates

    fun checkForUpdates(manual: Boolean = false) {
        viewModelScope.launch {
            if (manual) {
                _ui.update { it.copy(busyAction = "Checking for app updates…", error = null) }
            }
            val s = _ui.value
            val latest = client.checkLatestAppVersion(
                cfg = s.config,
                directUrl = s.overview.activePcUrl,
                knownOverviewVersion = s.overview.latestAppVersion,
            )
            if (latest != null && latest.versionCode > s.installedVersionCode) {
                _ui.update {
                    it.copy(
                        busyAction = if (manual) null else it.busyAction,
                        availableUpdate = latest,
                        updateDismissedForCode = if (manual) null else it.updateDismissedForCode,
                    )
                }
            } else if (manual) {
                _ui.update {
                    it.copy(
                        busyAction = null,
                        notice = "You are on the latest version (v${s.installedVersionName})",
                    )
                }
            }
        }
    }

    fun dismissUpdatePopup() {
        _ui.update {
            it.copy(
                updateDismissedForCode = it.availableUpdate?.versionCode ?: it.updateDismissedForCode,
                updateProgress = it.updateProgress.copy(error = null),
            )
        }
    }

    fun startUpdateInstall() {
        val state = _ui.value
        val info = state.availableUpdate ?: return
        val existingPath = state.updateProgress.readyFilePath
        if (existingPath != null && File(existingPath).exists() && !state.updateProgress.downloading) {
            val launched = client.installDownloadedApk(getApplication(), File(existingPath))
            if (!launched) {
                _ui.update {
                    it.copy(
                        updateProgress = it.updateProgress.copy(
                            needsPermission = true,
                            error = "Enable 'Allow from this source' in Android Settings, then tap Install Update again.",
                        ),
                    )
                }
            } else {
                _ui.update { it.copy(updateProgress = it.updateProgress.copy(needsPermission = false, error = null)) }
            }
            return
        }

        if (state.updateProgress.downloading) return

        viewModelScope.launch {
            _ui.update {
                it.copy(
                    updateProgress = UpdateDownloadState(downloading = true, percent = 0),
                )
            }
            try {
                val apkFile = client.downloadApkUpdate(
                    context = getApplication(),
                    cfg = state.config,
                    directUrl = state.overview.activePcUrl,
                    info = info,
                ) { downloaded, total ->
                    val pct = if (total > 0L) ((downloaded * 100L) / total).toInt().coerceIn(0, 99) else 0
                    _ui.update { st ->
                        st.copy(
                            updateProgress = st.updateProgress.copy(
                                downloading = true,
                                percent = pct,
                                downloadedBytes = downloaded,
                                totalBytes = total,
                            ),
                        )
                    }
                }
                val launched = client.installDownloadedApk(getApplication(), apkFile)
                _ui.update { st ->
                    st.copy(
                        updateProgress = UpdateDownloadState(
                            downloading = false,
                            percent = 100,
                            downloadedBytes = apkFile.length(),
                            totalBytes = apkFile.length(),
                            readyFilePath = apkFile.absolutePath,
                            needsPermission = !launched,
                            error = if (!launched) "Enable 'Allow from this source' in Android Settings, then tap Install Update again." else null,
                        ),
                    )
                }
            } catch (err: Exception) {
                _ui.update { st ->
                    st.copy(
                        updateProgress = UpdateDownloadState(
                            downloading = false,
                            error = err.message ?: "Download failed",
                        ),
                    )
                }
            }
        }
    }

    override fun onCleared() {
        runCatching { connectivityManager?.unregisterNetworkCallback(networkCallback) }
        sseJob?.cancel()
        super.onCleared()
    }
}
