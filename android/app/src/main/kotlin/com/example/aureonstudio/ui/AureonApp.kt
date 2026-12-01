package com.example.aureonstudio.ui

import android.annotation.SuppressLint
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.example.aureonstudio.data.*
import com.example.aureonstudio.ui.main.AppUiState
import com.example.aureonstudio.ui.main.MainViewModel
import com.example.aureonstudio.ui.theme.*

enum class AppTab(val glyph: String, val label: String) {
    STUDIO("⚡", "Studio"),
    CHAT("✦", "Assistant"),
    POSTS("▦", "Posts"),
    AUTODM("💬", "Auto-DM"),
    CONNECT("⚙", "Connect"),
}

@Composable
fun AureonApp(vm: MainViewModel = viewModel()) {
    val ui by vm.ui.collectAsStateWithLifecycle()
    var tab by remember { mutableStateOf(if (ui.config.token.isBlank()) AppTab.CONNECT else AppTab.STUDIO) }

    if (ui.webViewOpen && ui.overview.activePcUrl != null) {
        StudioWebViewScreen(
            pcUrl = ui.overview.activePcUrl!!,
            token = ui.config.token,
            onClose = { vm.openWebView(false) },
        )
        return
    }

    Scaffold(
        containerColor = AureonBg,
        topBar = { TopStatusBar(ui = ui, onRefresh = { vm.refresh() }) },
        bottomBar = {
            NavigationBar(containerColor = AureonSurface, tonalElevation = 0.dp) {
                AppTab.entries.forEach { item ->
                    NavigationBarItem(
                        selected = tab == item,
                        onClick = { tab = item },
                        icon = { Text(item.glyph, fontSize = 18.sp) },
                        label = { Text(item.label, maxLines = 1, fontSize = 11.sp) },
                        colors = NavigationBarItemDefaults.colors(
                            selectedIconColor = AureonAccent,
                            selectedTextColor = AureonText,
                            indicatorColor = AureonAccentContainer,
                            unselectedIconColor = AureonMuted,
                            unselectedTextColor = AureonMuted,
                        ),
                    )
                }
            }
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(horizontal = 14.dp),
        ) {
            if (ui.busyAction != null) {
                LinearProgressIndicator(
                    modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                    color = AureonAccent,
                    trackColor = AureonSurface2,
                )
                Text(ui.busyAction!!, color = AureonMuted, fontSize = 12.sp, modifier = Modifier.padding(top = 4.dp))
            }

            if (ui.error != null) {
                BannerBox(text = ui.error!!, isError = true, onDismiss = { vm.clearBanners() })
            } else if (ui.notice != null) {
                BannerBox(text = ui.notice!!, isError = false, onDismiss = { vm.clearBanners() })
            }

            when (tab) {
                AppTab.STUDIO -> StudioTab(ui = ui, vm = vm)
                AppTab.CHAT -> AssistantTab(ui = ui, vm = vm)
                AppTab.POSTS -> PostsTab(ui = ui, vm = vm)
                AppTab.AUTODM -> AutoDmTab(ui = ui, vm = vm)
                AppTab.CONNECT -> ConnectTab(ui = ui, vm = vm)
            }
        }
    }
}

@Composable
private fun TopStatusBar(ui: AppUiState, onRefresh: () -> Unit) {
    val ov = ui.overview
    val routeColor = when (ov.routeMode) {
        RouteMode.DIRECT_LAN, RouteMode.DIRECT_TUNNEL -> AureonGreen
        RouteMode.CLOUD_BRIDGE -> AureonAmber
        RouteMode.CLOUD_ONLY -> AureonAccent
        RouteMode.DISCONNECTED -> AureonRed
    }
    Surface(color = AureonSurface, modifier = Modifier.fillMaxWidth().statusBarsPadding()) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text("Aureon Studio Mobile", fontWeight = FontWeight.SemiBold, fontSize = 16.sp, color = AureonText)
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 2.dp)) {
                    Box(modifier = Modifier.size(8.dp).clip(CircleShape).background(routeColor))
                    Spacer(Modifier.width(6.dp))
                    Text(
                        ov.routeMode.label,
                        color = routeColor,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    if (ov.cloud.ok) {
                        val sec = ov.cloud.intervalMs?.let { maxOf(1, it / 1000) }
                        Text(
                            " · ☁️ ${if (ov.cloud.pollingEnabled) "Auto-DM ${sec?.let { "${it}s" } ?: "ON"}" else "Paused"}",
                            color = AureonMuted,
                            fontSize = 12.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
            OutlinedButton(
                onClick = onRefresh,
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                border = BorderStroke(1.dp, AureonLine),
            ) {
                Text(if (ui.loading) "…" else "↻ Sync", fontSize = 12.sp, color = AureonText)
            }
        }
    }
}

@Composable
private fun BannerBox(text: String, isError: Boolean, onDismiss: () -> Unit) {
    val fg = if (isError) AureonRed else AureonGreen
    val bg = if (isError) AureonRed.copy(alpha = 0.14f) else AureonGreen.copy(alpha = 0.14f)
    Surface(
        color = bg,
        shape = RoundedCornerShape(10.dp),
        border = BorderStroke(1.dp, fg.copy(alpha = 0.4f)),
        modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp).clickable { onDismiss() },
    ) {
        Text(text, color = fg, fontSize = 12.5.sp, modifier = Modifier.padding(10.dp))
    }
}

@Composable
private fun StudioTab(ui: AppUiState, vm: MainViewModel) {
    var asinText by remember { mutableStateOf("") }
    var country by remember { mutableStateOf("IN") }
    var concurrency by remember { mutableStateOf(3) }
    var promptText by remember { mutableStateOf("") }
    var bulkAccText by remember { mutableStateOf("") }
    var showAccountsCard by remember { mutableStateOf(false) }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            CardBox {
                Text("Generate on PC Server", fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
                Text(
                    "Paste 1 ASIN or multiple (comma/newline) — runs Pixii & Hindi video automation on your PC.",
                    color = AureonMuted,
                    fontSize = 12.sp,
                )
                OutlinedTextField(
                    value = asinText,
                    onValueChange = { asinText = it },
                    label = { Text("ASIN(s)") },
                    placeholder = { Text("B0HS9XKTQT, B0HN1X7HLV") },
                    modifier = Modifier.fillMaxWidth(),
                    minLines = 2,
                )
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    listOf("IN", "US", "UK", "DE").forEach { code ->
                        FilterChip(
                            selected = country == code,
                            onClick = { country = code },
                            label = { Text(code) },
                        )
                    }
                    Spacer(Modifier.width(8.dp))
                    Text("Parallel:", color = AureonMuted, fontSize = 12.sp)
                    listOf(1, 3, 5).forEach { w ->
                        FilterChip(
                            selected = concurrency == w,
                            onClick = { concurrency = w },
                            label = { Text("$w") },
                        )
                    }
                }
                OutlinedTextField(
                    value = promptText,
                    onValueChange = { promptText = it },
                    label = { Text("Optional focus note") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Button(
                    onClick = { vm.generateAsins(asinText, country, promptText, concurrency) },
                    enabled = ui.overview.pcOnline && ui.busyAction == null,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(if (ui.overview.pcOnline) "⚡ Run Generation on PC" else "PC Offline — Turn on PC Studio")
                }
            }
        }

        item {
            CardBox {
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Column {
                        Text("PC Pool & Instagram", fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                        Text(
                            "Pixii pool: ${ui.overview.poolAvailable}/${ui.overview.poolTotal} fresh · IG: ${ui.overview.igUsername?.let { "@$it" } ?: "not connected"}",
                            color = AureonMuted,
                            fontSize = 12.sp,
                        )
                    }
                    TextButton(onClick = { showAccountsCard = !showAccountsCard }) {
                        Text(if (showAccountsCard) "Hide" else "+ Accounts")
                    }
                }
                if (showAccountsCard) {
                    OutlinedTextField(
                        value = bulkAccText,
                        onValueChange = { bulkAccText = it },
                        label = { Text("email:password (1 per line)") },
                        modifier = Modifier.fillMaxWidth(),
                        minLines = 3,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            onClick = {
                                if (bulkAccText.isNotBlank()) {
                                    vm.addAccountsBulk(bulkAccText)
                                    bulkAccText = ""
                                }
                            },
                            enabled = ui.overview.pcOnline,
                        ) { Text("Add to PC Pool") }
                        OutlinedButton(onClick = { vm.rotateAccount() }, enabled = ui.overview.activePcUrl != null) {
                            Text("Switch Next")
                        }
                    }
                }
            }
        }

        if (ui.overview.jobs.isNotEmpty()) {
            item { Text("Active & Recent PC Jobs", fontWeight = FontWeight.SemiBold, fontSize = 14.sp) }
            items(ui.overview.jobs.take(8)) { job ->
                val phaseColor = when (job.phase) {
                    "done" -> AureonGreen
                    "error" -> AureonRed
                    "running" -> AureonAccent
                    else -> AureonAmber
                }
                CardBox {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text(job.asin, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold, fontSize = 14.sp)
                        Text(job.phase.uppercase(), color = phaseColor, fontSize = 11.sp, fontWeight = FontWeight.Bold)
                    }
                    Text(job.note.ifBlank { "Queued…" }, color = AureonMuted, fontSize = 12.sp)
                    if (!job.accountLabel.isNullOrBlank() || job.fileCount > 0) {
                        Text(
                            listOfNotNull(job.accountLabel, if (job.fileCount > 0) "${job.fileCount} files" else null).joinToString(" · "),
                            color = AureonMuted,
                            fontSize = 11.5.sp,
                        )
                    }
                    if (!job.error.isNullOrBlank()) {
                        Text(job.error, color = AureonRed, fontSize = 12.sp)
                    }
                }
            }
        }

        if (ui.overview.serverLogs.isNotEmpty()) {
            item { Text("Live PC Console Logs", fontWeight = FontWeight.SemiBold, fontSize = 14.sp) }
            items(ui.overview.serverLogs.take(12)) { lg ->
                Text(
                    "[${lg.level}] ${lg.text}",
                    fontFamily = FontFamily.Monospace,
                    fontSize = 11.sp,
                    color = if (lg.level == "error") AureonRed else if (lg.level == "ok") AureonGreen else AureonMuted,
                )
            }
        }
    }
}

@Composable
private fun AssistantTab(ui: AppUiState, vm: MainViewModel) {
    var input by remember { mutableStateOf("") }
    val starters = listOf(
        "Status & pool" to "Show current Pixii pool accounts, active runs, and generated ASINs",
        "Generate + Post" to "Generate B0HSJPVDPQ and post carousel on Instagram",
        "Post Carousel" to "Post B0HS84CF1R carousel on Instagram",
    )

    Column(modifier = Modifier.fillMaxSize().padding(vertical = 8.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            starters.forEach { (title, cmd) ->
                AssistChip(
                    onClick = { input = cmd },
                    label = { Text(title, fontSize = 12.sp) },
                )
            }
        }
        Spacer(Modifier.height(6.dp))

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (ui.overview.chat.isEmpty()) {
                item {
                    CardBox {
                        Text("Studio Assistant (Runs on PC)", fontWeight = FontWeight.SemiBold)
                        Text(
                            "Send any command — e.g. 'generate B0HS9XKTQT', 'post B0... carousel on Instagram', or paste Pixii email:password lines.",
                            color = AureonMuted,
                            fontSize = 12.5.sp,
                        )
                    }
                }
            } else {
                items(ui.overview.chat) { msg ->
                    val isUser = msg.role == "user"
                    Surface(
                        color = if (isUser) AureonAccentContainer else AureonSurface,
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, if (isUser) AureonAccent.copy(alpha = 0.5f) else AureonLine),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(modifier = Modifier.padding(11.dp)) {
                            Text(if (isUser) "You" else "✦ Assistant", color = AureonMuted, fontSize = 11.sp)
                            Spacer(Modifier.height(3.dp))
                            Text(msg.text, color = AureonText, fontSize = 13.5.sp)
                            if (msg.actions.isNotEmpty()) {
                                Spacer(Modifier.height(6.dp))
                                msg.actions.forEach { act ->
                                    Text(
                                        "${if (act.ok) "✓" else "✕"} ${act.summary}",
                                        color = if (act.ok) AureonGreen else AureonRed,
                                        fontSize = 11.5.sp,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        if (ui.chatBusy) {
            Text("✦ Assistant is executing on PC…", color = AureonAccent, fontSize = 12.sp, modifier = Modifier.padding(vertical = 4.dp))
        }

        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            OutlinedTextField(
                value = input,
                onValueChange = { input = it },
                placeholder = { Text("Ask Assistant to generate or post…") },
                modifier = Modifier.weight(1f),
                maxLines = 4,
            )
            Button(
                onClick = {
                    val msg = input
                    input = ""
                    vm.sendChatMessage(msg)
                },
                enabled = ui.overview.pcOnline && !ui.chatBusy && input.isNotBlank(),
            ) { Text("Send") }
        }
    }
}

@Composable
private fun PostsTab(ui: AppUiState, vm: MainViewModel) {
    var selectedMusic by remember { mutableStateOf("warm_lofi") }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (ui.overview.activePcUrl != null) {
            item {
                CardBox {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text("Full Desktop Studio UI", fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                            Text("Preview images/reels, audio mixer, and Amazon Scrapes directly from PC.", color = AureonMuted, fontSize = 12.sp)
                        }
                        Button(onClick = { vm.openWebView(true) }) { Text("Open Web UI") }
                    }
                }
            }
        }

        item {
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Carousel music:", color = AureonMuted, fontSize = 12.sp)
                listOf("warm_lofi" to "Warm Lo-Fi", "chill_acoustic" to "Acoustic", "soft_piano" to "Piano", "none" to "Silent").forEach { (id, lbl) ->
                    FilterChip(
                        selected = selectedMusic == id,
                        onClick = { selectedMusic = id },
                        label = { Text(lbl, fontSize = 12.sp) },
                    )
                }
            }
        }

        if (ui.overview.runs.isEmpty()) {
            item {
                CardBox {
                    Text("No generated runs on PC yet", fontWeight = FontWeight.Medium)
                    Text("Generate an ASIN from the Studio or Assistant tab first.", color = AureonMuted, fontSize = 12.5.sp)
                }
            }
        } else {
            items(ui.overview.runs) { run ->
                val captionVal = ui.captionsByRun[run.runId].orEmpty()
                CardBox {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text(run.asin, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold, fontSize = 15.sp)
                        Text(
                            "${run.imageCount} imgs · ${run.reelCount} reels",
                            color = AureonMuted,
                            fontSize = 12.sp,
                        )
                    }
                    if (!run.product.isNullOrBlank()) {
                        Text(run.product, color = AureonMuted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    if (run.carouselPublished || run.reelPublished) {
                        Text(
                            listOfNotNull(
                                if (run.carouselPublished) "Carousel posted" else null,
                                if (run.reelPublished) "Reel posted" else null,
                                run.permalink,
                            ).joinToString(" · "),
                            color = AureonGreen,
                            fontSize = 11.5.sp,
                        )
                    }

                    OutlinedTextField(
                        value = captionVal,
                        onValueChange = { vm.updateCaptionForRun(run.runId, it) },
                        label = { Text("Instagram Caption") },
                        placeholder = { Text("Tap Draft Caption to auto-write DM-link copy…") },
                        modifier = Modifier.fillMaxWidth(),
                        minLines = 2,
                        maxLines = 5,
                    )

                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedButton(
                            onClick = { vm.draftCaptionForRun(run, if (run.imageCount > 0) "carousel" else "reel") },
                            enabled = ui.overview.activePcUrl != null,
                        ) { Text("✦ Write Caption") }
                        if (run.imageCount > 0) {
                            Button(
                                onClick = { vm.publishRunToInstagram(run, "carousel", selectedMusic) },
                                enabled = ui.overview.pcOnline,
                            ) { Text("Post Carousel") }
                        }
                        if (run.reelCount > 0) {
                            Button(
                                onClick = { vm.publishRunToInstagram(run, "reel", "none") },
                                enabled = ui.overview.pcOnline,
                            ) { Text("Post Reel") }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun AutoDmTab(ui: AppUiState, vm: MainViewModel) {
    val cloud = ui.overview.cloud
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            CardBox {
                Text("24/7 Cloudflare Engine (Works With PC Off)", fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
                Text(
                    if (cloud.ok) {
                        val intSec = cloud.intervalMs?.let { "${maxOf(1, it / 1000)}s fast poll" } ?: "Active"
                        val usage = cloud.usagePct?.let { " · Meta quota $it%" } ?: ""
                        "Status: ${if (cloud.pollingEnabled) "ON ($intSec)$usage" else "Paused"} · ${cloud.activeRules}/${cloud.totalRules} Reel rules active"
                    } else {
                        "Configure Cloud Worker URL & Access Token in Connect tab."
                    },
                    color = if (cloud.ok && cloud.pollingEnabled) AureonGreen else AureonMuted,
                    fontSize = 12.5.sp,
                )
                if (!cloud.lastError.isNullOrBlank()) {
                    Text("Last error: ${cloud.lastError}", color = AureonRed, fontSize = 12.sp)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(
                        onClick = { vm.runCloudAutoDm() },
                        enabled = ui.config.token.isNotBlank() && ui.busyAction == null,
                    ) { Text("⚡ Check Comments Now") }
                    OutlinedButton(
                        onClick = { vm.clearCloudHistory() },
                        enabled = ui.config.token.isNotBlank() && ui.busyAction == null,
                    ) { Text("Clear History") }
                }
            }
        }

        item { Text("Recent 24/7 DM & Reply Activity (${cloud.logs.size})", fontWeight = FontWeight.SemiBold, fontSize = 14.sp) }
        if (cloud.logs.isEmpty()) {
            item {
                CardBox {
                    Text("No recent Auto-DM activity yet.", color = AureonMuted, fontSize = 12.5.sp)
                }
            }
        } else {
            items(cloud.logs) { entry ->
                CardBox {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("@${entry.username}", fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                        Text(
                            if (entry.ok) "SENT${entry.source?.let { " ($it)" } ?: ""}" else "FAILED",
                            color = if (entry.ok) AureonGreen else AureonRed,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Bold,
                        )
                    }
                    Text("\"${entry.commentText}\"", color = AureonMuted, fontSize = 12.sp)
                    Text(entry.replyText ?: entry.error ?: "", fontSize = 12.sp)
                    if (!entry.commentReplyText.isNullOrBlank()) {
                        Text(
                            "Reply: ${entry.commentReplyText}",
                            color = if (entry.commentReplyOk == true) AureonGreen else AureonAmber,
                            fontSize = 11.5.sp,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ConnectTab(ui: AppUiState, vm: MainViewModel) {
    var pairingInput by remember { mutableStateOf("") }
    var cloudUrl by remember(ui.config.cloudUrl) { mutableStateOf(ui.config.cloudUrl) }
    var token by remember(ui.config.token) { mutableStateOf(ui.config.token) }
    var customDirectUrl by remember(ui.config.customDirectUrl) { mutableStateOf(ui.config.customDirectUrl) }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            CardBox {
                Text("1-Tap Pair From Desktop Studio", fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
                Text(
                    "On your PC Studio -> click ⚙ Settings -> 'Copy pairing config', paste it below, and tap Pair.",
                    color = AureonMuted,
                    fontSize = 12.sp,
                )
                OutlinedTextField(
                    value = pairingInput,
                    onValueChange = { pairingInput = it },
                    label = { Text("Pairing JSON") },
                    placeholder = { Text("{\"cloudUrl\":\"...\",\"token\":\"...\"}") },
                    modifier = Modifier.fillMaxWidth(),
                    minLines = 2,
                )
                Button(
                    onClick = {
                        vm.applyPairingJson(pairingInput)
                        pairingInput = ""
                    },
                    enabled = pairingInput.isNotBlank(),
                    modifier = Modifier.fillMaxWidth(),
                ) { Text("Apply Pairing Config") }
            }
        }

        item {
            CardBox {
                Text("Manual Connection Settings", fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
                OutlinedTextField(
                    value = cloudUrl,
                    onValueChange = { cloudUrl = it },
                    label = { Text("Cloudflare Worker URL") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = token,
                    onValueChange = { token = it },
                    label = { Text("Access Key (ADMIN_API_KEY / MOBILE_ACCESS_TOKEN)") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = customDirectUrl,
                    onValueChange = { customDirectUrl = it },
                    label = { Text("Optional Direct PC Override URL (e.g. http://192.168.1.14:4173)") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(
                    "Auto-discovered from Cloudflare: Wi-Fi=${ui.config.lanUrl.ifBlank { "none" }} · Tunnel=${ui.config.tunnelUrl.ifBlank { "none" }}",
                    color = AureonMuted,
                    fontSize = 11.5.sp,
                )
                Button(
                    onClick = {
                        vm.saveConfig(
                            ui.config.copy(
                                cloudUrl = cloudUrl,
                                token = token,
                                customDirectUrl = customDirectUrl,
                            ),
                        )
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) { Text("Save & Connect") }
            }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun StudioWebViewScreen(pcUrl: String, token: String, onClose: () -> Unit) {
    val authUrl = remember(pcUrl, token) {
        val base = pcUrl.trimEnd('/')
        if (token.isBlank()) base else "$base/?token=${Uri.encode(token.trim())}"
    }
    Column(modifier = Modifier.fillMaxSize().background(AureonBg).systemBarsPadding()) {
        Row(
            modifier = Modifier.fillMaxWidth().background(AureonSurface).padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text("PC Studio Web UI", fontWeight = FontWeight.SemiBold, color = AureonText)
            OutlinedButton(onClick = onClose) { Text("← Back to Mobile") }
        }
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { ctx ->
                WebView(ctx).apply {
                    CookieManager.getInstance().setAcceptCookie(true)
                    settings.javaScriptEnabled = true
                    settings.domStorageEnabled = true
                    settings.cacheMode = WebSettings.LOAD_DEFAULT
                    webViewClient = WebViewClient()
                    loadUrl(authUrl)
                }
            },
        )
    }
}

@Composable
private fun CardBox(content: @Composable ColumnScope.() -> Unit) {
    Surface(
        color = AureonSurface,
        shape = RoundedCornerShape(14.dp),
        border = BorderStroke(1.dp, AureonLine),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            content = content,
        )
    }
}
