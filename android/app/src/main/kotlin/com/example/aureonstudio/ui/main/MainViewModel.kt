package com.example.aureonstudio.ui.main

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.example.aureonstudio.data.ChatMsg
import com.example.aureonstudio.data.CloudHealthSummary
import com.example.aureonstudio.data.ConfigStore
import com.example.aureonstudio.data.ConnConfig
import com.example.aureonstudio.data.LocalChatStore
import com.example.aureonstudio.data.LocalChatThread
import com.example.aureonstudio.data.RouteMode
import com.example.aureonstudio.data.RunItem
import com.example.aureonstudio.data.StudioClient
import com.example.aureonstudio.data.StudioOverview
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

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
) {
    val activeThread: LocalChatThread?
        get() = chatThreads.firstOrNull { it.id == activeThreadId } ?: chatThreads.firstOrNull()

    val activeMessages: List<ChatMsg>
        get() = activeThread?.messages ?: emptyList()
}

class MainViewModel(app: Application) : AndroidViewModel(app) {
    private val store = ConfigStore(app)
    private val chatStore = LocalChatStore(app)
    private val client = StudioClient()

    private var sseJob: Job? = null
    private var sseTargetUrl: String? = null

    private val _ui = MutableStateFlow(initState())
    val ui: StateFlow<AppUiState> = _ui.asStateFlow()

    private fun initState(): AppUiState {
        val threads = chatStore.loadThreads()
        return AppUiState(
            config = store.load(),
            chatThreads = threads,
            activeThreadId = threads.firstOrNull()?.id.orEmpty(),
        )
    }

    init {
        refresh()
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
        _ui.update { it.copy(config = next, notice = "Connection settings updated", error = null) }
        if (reconnect) refresh()
    }

    fun applyPairingJson(raw: String) {
        try {
            val next = store.parsePairingJson(raw)
            store.save(next)
            _ui.update { it.copy(config = next, notice = "Paired with PC Studio & 24/7 Cloud", error = null) }
            refresh()
        } catch (err: Exception) {
            _ui.update { it.copy(error = "Invalid Pairing JSON: ${err.message}") }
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
            if (!silent) _ui.update { it.copy(loading = true, error = null) }
            val cfg0 = store.load()
            if (cfg0.token.isBlank() && cfg0.customDirectUrl.isBlank() && cfg0.lanUrl.isBlank()) {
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
                var bridgeFallback: StudioOverview? = null

                if (cfg0.cloudUrl.isNotBlank() && cfg0.token.isNotBlank()) {
                    val probed = runCatching { client.fetchCloudStatus(cfg0) }.getOrNull()
                    if (probed != null) {
                        activeCfg = probed.cfg
                        if (activeCfg != cfg0) store.save(activeCfg)
                        cloudHealth = probed.cloudHealth
                        cloudOnline = probed.pcOnlineFromCloud
                        bridgeFallback = probed.fallbackSnapshot
                    }
                }

                val direct = client.findReachableDirectPcUrl(activeCfg)
                val overview = if (direct != null) {
                    val (pcUrl, mode) = direct
                    client.fetchDirectOverview(pcUrl, mode, activeCfg.token, cloudHealth)
                } else if (cloudOnline && bridgeFallback != null) {
                    bridgeFallback
                } else {
                    StudioOverview(
                        pcOnline = false,
                        routeMode = if (cloudHealth.ok) RouteMode.CLOUD_ONLY else RouteMode.DISCONNECTED,
                        cloud = cloudHealth,
                    )
                }

                ensureSseListener(overview.activePcUrl, activeCfg.token)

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
                        captionsByRun = mergedCaptions,
                    )
                }
            } catch (err: Exception) {
                if (!silent) {
                    _ui.update { it.copy(loading = false, error = err.message ?: "Refresh failed") }
                } else {
                    _ui.update { it.copy(loading = false) }
                }
            }
        }
    }

    // -------------------------------- Local Multi-Chat Management (Home Tab)

    fun createNewChat() {
        val fresh = LocalChatStore.newThread()
        _ui.update { state ->
            val cleaned = listOf(fresh) + state.chatThreads.filter { it.messages.isNotEmpty() || it.id != state.activeThreadId }
            chatStore.saveThreads(cleaned)
            state.copy(chatThreads = cleaned, activeThreadId = fresh.id, error = null)
        }
        viewModelScope.launch {
            client.resetServerChat(_ui.value.config, _ui.value.overview.activePcUrl)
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
                val reply = client.sendChat(s.config, s.overview.activePcUrl, clean)
                appendToThread(threadId, reply)
                _ui.update { it.copy(chatBusy = false) }
                refresh(silent = true)
            } catch (err: Exception) {
                val errMsg = ChatMsg(
                    id = "e_${System.currentTimeMillis()}",
                    role = "assistant",
                    text = "Request failed: ${err.message ?: "Check PC connection"}",
                    createdAt = "",
                )
                appendToThread(threadId, errMsg)
                _ui.update { it.copy(chatBusy = false, error = err.message ?: "Assistant error") }
            }
        }
    }

    // -------------------------------- Studio Generation

    fun generateAsins(rawInput: String, country: String, prompt: String, concurrency: Int) {
        val tokens = rawInput.split(Regex("[\\s,;]+")).map { it.trim().uppercase() }.filter { it.isNotBlank() }.distinct()
        if (tokens.isEmpty()) {
            _ui.update { it.copy(error = "Enter one or more Amazon ASINs (e.g. B0HS9XKTQT)") }
            return
        }
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Starting generation on PC…", error = null, notice = null) }
            try {
                val s = _ui.value
                val msg = client.startGenerate(s.config, s.overview.activePcUrl, tokens, country, prompt, concurrency)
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
                val res = client.addAccountsBulk(s.config, s.overview.activePcUrl, raw)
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
                client.pixiiAccountAction(s.config, s.overview.activePcUrl, operation, accountId)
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
                client.selectInstagramAccount(s.config, s.overview.activePcUrl, igUserId)
                _ui.update { it.copy(busyAction = null, notice = "Active Instagram: @$username") }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Switch failed") }
            }
        }
    }

    fun connectInstagramAccount(igToken: String, igUserIdHint: String) {
        val direct = _ui.value.overview.activePcUrl
        if (direct == null) {
            _ui.update { it.copy(error = "Direct Wi-Fi or Cloudflare Tunnel connection required to link new IG token.") }
            return
        }
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Connecting Instagram account…", error = null) }
            try {
                val msg = client.connectInstagramAccount(direct, _ui.value.config.token, igToken, igUserIdHint)
                _ui.update { it.copy(busyAction = null, notice = msg) }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Connect failed") }
            }
        }
    }

    fun removeInstagramAccount(igUserId: String, username: String) {
        val direct = _ui.value.overview.activePcUrl ?: return
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Removing @$username…", error = null) }
            try {
                client.removeInstagramAccount(direct, _ui.value.config.token, igUserId)
                _ui.update { it.copy(busyAction = null, notice = "Removed @$username") }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Remove failed") }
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

    override fun onCleared() {
        sseJob?.cancel()
        super.onCleared()
    }
}
