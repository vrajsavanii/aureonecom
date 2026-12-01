package com.example.aureonstudio.ui.main

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.example.aureonstudio.data.CloudHealthSummary
import com.example.aureonstudio.data.ConfigStore
import com.example.aureonstudio.data.ConnConfig
import com.example.aureonstudio.data.RouteMode
import com.example.aureonstudio.data.RunItem
import com.example.aureonstudio.data.StudioClient
import com.example.aureonstudio.data.StudioOverview
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class AppUiState(
    val config: ConnConfig = ConnConfig(),
    val overview: StudioOverview = StudioOverview(),
    val loading: Boolean = false,
    val chatBusy: Boolean = false,
    val busyAction: String? = null,
    val notice: String? = null,
    val error: String? = null,
    val webViewOpen: Boolean = false,
    val captionsByRun: Map<String, String> = emptyMap(),
)

class MainViewModel(app: Application) : AndroidViewModel(app) {
    private val store = ConfigStore(app)
    private val client = StudioClient()

    private val _ui = MutableStateFlow(AppUiState(config = store.load()))
    val ui: StateFlow<AppUiState> = _ui.asStateFlow()

    init {
        refresh()
        viewModelScope.launch {
            while (true) {
                delay(5_000)
                if (!_ui.value.webViewOpen && _ui.value.config.token.isNotBlank()) {
                    refresh(silent = true)
                }
            }
        }
    }

    fun clearBanners() {
        _ui.update { it.copy(notice = null, error = null) }
    }

    fun openWebView(open: Boolean) {
        _ui.update { it.copy(webViewOpen = open) }
    }

    fun saveConfig(next: ConnConfig, reconnect: Boolean = true) {
        store.save(next)
        _ui.update { it.copy(config = next, notice = "Connection settings saved", error = null) }
        if (reconnect) refresh()
    }

    fun applyPairingJson(raw: String) {
        try {
            val next = store.parsePairingJson(raw)
            store.save(next)
            _ui.update { it.copy(config = next, notice = "Paired with PC Studio & 24/7 Cloudflare", error = null) }
            refresh()
        } catch (err: Exception) {
            _ui.update { it.copy(error = "Invalid Pairing JSON: ${err.message}") }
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

    fun sendChatMessage(message: String) {
        val clean = message.trim()
        if (clean.isBlank()) return
        viewModelScope.launch {
            _ui.update { it.copy(chatBusy = true, error = null, notice = null) }
            try {
                val s = _ui.value
                client.sendChat(s.config, s.overview.activePcUrl, clean)
                _ui.update { it.copy(chatBusy = false) }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(chatBusy = false, error = err.message ?: "Assistant request failed") }
            }
        }
    }

    fun draftCaptionForRun(run: RunItem, mode: String) {
        val direct = _ui.value.overview.activePcUrl
        if (direct == null) {
            _ui.update { it.copy(error = "Connect directly to your PC (Wi-Fi or Cloudflare Tunnel) to draft captions, or ask Assistant tab.") }
            return
        }
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Writing DM-link caption for ${run.asin}…", error = null) }
            try {
                val count = if (mode == "reel") 1 else maxOf(1, run.imageCount)
                val cap = client.draftCaption(direct, _ui.value.config.token, run.asin, run.runId, mode, count)
                _ui.update { state ->
                    state.copy(
                        busyAction = null,
                        captionsByRun = state.captionsByRun + (run.runId to cap),
                        notice = "Caption ready for ${run.asin}",
                    )
                }
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Caption error") }
            }
        }
    }

    fun updateCaptionForRun(runId: String, text: String) {
        _ui.update { it.copy(captionsByRun = it.captionsByRun + (runId to text)) }
    }

    fun publishRunToInstagram(run: RunItem, mode: String, musicPresetId: String) {
        val caption = _ui.value.captionsByRun[run.runId]?.trim().orEmpty()
        if (caption.isBlank()) {
            _ui.update { it.copy(error = "Tap 'Write caption' for ${run.asin} before posting.") }
            return
        }
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Queuing ${run.asin} ($mode) on PC → Instagram…", error = null) }
            try {
                val s = _ui.value
                val res = client.publishPost(s.config, s.overview.activePcUrl, run, mode, caption, musicPresetId)
                _ui.update { it.copy(busyAction = null, notice = res) }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Publish failed") }
            }
        }
    }

    fun addAccountsBulk(raw: String) {
        val direct = _ui.value.overview.activePcUrl
        if (direct == null) {
            sendChatMessage("add these pixii accounts:\n$raw")
            return
        }
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Adding Pixii accounts to PC…", error = null) }
            try {
                val res = client.addAccountsBulk(direct, _ui.value.config.token, raw)
                _ui.update { it.copy(busyAction = null, notice = res) }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message ?: "Add accounts failed") }
            }
        }
    }

    fun rotateAccount() {
        val direct = _ui.value.overview.activePcUrl ?: return
        viewModelScope.launch {
            try {
                client.rotateAccount(direct, _ui.value.config.token)
                _ui.update { it.copy(notice = "Switched to next Pixii account on PC") }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(error = err.message) }
            }
        }
    }

    fun runCloudAutoDm() {
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Triggering 24/7 Cloudflare comment scan…", error = null) }
            try {
                val msg = client.runCloudAutoDmCheck(_ui.value.config)
                _ui.update { it.copy(busyAction = null, notice = msg) }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message) }
            }
        }
    }

    fun clearCloudHistory() {
        viewModelScope.launch {
            _ui.update { it.copy(busyAction = "Clearing 24/7 Auto-DM logs…", error = null) }
            try {
                client.clearCloudAutoDmHistory(_ui.value.config)
                _ui.update { it.copy(busyAction = null, notice = "Cleared 24/7 Cloudflare Auto-DM history") }
                refresh(silent = true)
            } catch (err: Exception) {
                _ui.update { it.copy(busyAction = null, error = err.message) }
            }
        }
    }
}
