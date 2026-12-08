package com.example.aureonstudio.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.example.aureonstudio.data.IgAccountItem
import com.example.aureonstudio.data.IgBrandProfile
import com.example.aureonstudio.data.PixiiAccountItem
import com.example.aureonstudio.ui.main.AppUiState
import com.example.aureonstudio.ui.main.MainViewModel
import com.example.aureonstudio.ui.theme.*

private enum class SettingsModal { NONE, PIXII, INSTAGRAM, AUTODM, GDRIVE, CONNECTION }
private enum class PixiiFilter(val label: String) { AVAILABLE("Available"), USED("Used"), ALL("All") }

@Composable
fun SettingsTab(ui: AppUiState, vm: MainViewModel) {
    var activeModal by remember { mutableStateOf(SettingsModal.NONE) }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            SettingsMenuRow(
                title = "Pixii AI Accounts",
                subtitle = "${ui.overview.poolAvailable} available · ${ui.overview.poolUsed} used · ${ui.overview.poolTotal} total",
                badge = if (ui.overview.poolAvailable > 0) "${ui.overview.poolAvailable} Ready" else "Empty",
                highlighted = ui.overview.poolAvailable > 0,
                onClick = { activeModal = SettingsModal.PIXII },
            )
        }

        item {
            val igCount = ui.overview.igAccounts.size.coerceAtLeast(if (ui.overview.igConnected) 1 else 0)
            SettingsMenuRow(
                title = "Instagram Accounts",
                subtitle = ui.overview.igUsername?.let { "Default: @$it · $igCount connected" } ?: "No Instagram account linked",
                badge = if (ui.overview.igConnected) "$igCount Linked" else "Setup",
                highlighted = ui.overview.igConnected,
                onClick = { activeModal = SettingsModal.INSTAGRAM },
            )
        }

        item {
            val dm = ui.overview.cloud
            val pollSec = dm.intervalMs?.let { "${maxOf(1, it / 1000)}s" } ?: "3s"
            SettingsMenuRow(
                title = "24/7 Cloud Auto-DM",
                subtitle = if (dm.ok) "${if (dm.pollingEnabled) "Running ($pollSec poll)" else "Paused"} · ${dm.activeRules} rules · ${dm.logs.size} recent logs" else "Cloudflare Worker offline or unpaired",
                badge = if (dm.ok && dm.pollingEnabled) "24/7 ON" else "Idle",
                highlighted = dm.ok && dm.pollingEnabled,
                onClick = { activeModal = SettingsModal.AUTODM },
            )
        }

        item {
            val gd = ui.overview.gdrive
            SettingsMenuRow(
                title = "Google Drive Cloud Storage",
                subtitle = when {
                    gd.connected && gd.mode == "apps_script" -> "Auto-backing up Reels & Carousels via Apps Script"
                    gd.connected && gd.mode == "oauth" -> "Auto-backing up Reels & Carousels via Google OAuth"
                    else -> "Optional 15 GB permanent Google Drive backup (zero card)"
                },
                badge = if (gd.connected) "Drive ON" else "Setup",
                highlighted = gd.connected,
                onClick = { activeModal = SettingsModal.GDRIVE },
            )
        }

        item {
            SettingsMenuRow(
                title = "Connection & Pairing",
                subtitle = "Route: ${ui.overview.routeMode.label}",
                badge = if (ui.config.token.isNotBlank()) "Paired" else "Pair Studio",
                highlighted = ui.overview.canOperateStudio,
                onClick = { activeModal = SettingsModal.CONNECTION },
            )
        }

        item {
            val upd = ui.availableUpdate
            val hasNew = upd != null && upd.versionCode > ui.installedVersionCode
            SettingsMenuRow(
                title = "App Version & Updates",
                subtitle = if (hasNew) {
                    "New v${upd.versionName} ready — tap to check/install"
                } else {
                    "Installed v${ui.installedVersionName} (Build ${ui.installedVersionCode}) · Tap to check"
                },
                badge = if (hasNew) "Update v${upd.versionName}" else "v${ui.installedVersionName}",
                highlighted = hasNew,
                onClick = { vm.checkForUpdates(manual = true) },
            )
        }
    }

    when (activeModal) {
        SettingsModal.PIXII -> PixiiPoolModal(ui = ui, vm = vm, onDismiss = { activeModal = SettingsModal.NONE })
        SettingsModal.INSTAGRAM -> InstagramAccountsModal(ui = ui, vm = vm, onDismiss = { activeModal = SettingsModal.NONE })
        SettingsModal.AUTODM -> AutoDmModal(ui = ui, vm = vm, onDismiss = { activeModal = SettingsModal.NONE })
        SettingsModal.GDRIVE -> GDriveStorageModal(ui = ui, vm = vm, onDismiss = { activeModal = SettingsModal.NONE })
        SettingsModal.CONNECTION -> ConnectionModal(ui = ui, vm = vm, onDismiss = { activeModal = SettingsModal.NONE })
        SettingsModal.NONE -> {}
    }
}

@Composable
private fun SettingsMenuRow(
    title: String,
    subtitle: String,
    badge: String,
    highlighted: Boolean,
    onClick: () -> Unit,
) {
    ProCard(onClick = onClick) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(title, color = AureonText, fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
                Text(subtitle, color = AureonMuted, fontSize = 12.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Spacer(Modifier.width(10.dp))
            StatusPill(text = badge, highlighted = highlighted)
            Spacer(Modifier.width(6.dp))
            Icon(AppIcons.ChevronRight, contentDescription = null, tint = AureonMuted, modifier = Modifier.size(18.dp))
        }
    }
}

@Composable
private fun PixiiPoolModal(ui: AppUiState, vm: MainViewModel, onDismiss: () -> Unit) {
    var filter by remember { mutableStateOf(PixiiFilter.AVAILABLE) }
    var inspectedAccount by remember { mutableStateOf<PixiiAccountItem?>(null) }
    var showBulkAdd by remember { mutableStateOf(false) }

    val availableList = remember(ui.overview.pixiiAccounts) {
        ui.overview.pixiiAccounts.filter { it.enabled && it.status != "used" && it.status != "exhausted" }
    }
    val usedList = remember(ui.overview.pixiiAccounts) {
        ui.overview.pixiiAccounts.filter { it.status == "used" || it.status == "exhausted" || !it.enabled }
    }
    val shown = when (filter) {
        PixiiFilter.AVAILABLE -> availableList
        PixiiFilter.USED -> usedList
        PixiiFilter.ALL -> ui.overview.pixiiAccounts
    }

    ModalShell(title = "Pixii AI Accounts", onDismiss = onDismiss) {
        // Filter pills
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            PixiiFilter.entries.forEach { f ->
                val count = when (f) {
                    PixiiFilter.AVAILABLE -> availableList.size
                    PixiiFilter.USED -> usedList.size
                    PixiiFilter.ALL -> ui.overview.pixiiAccounts.size
                }
                FilterChip(
                    selected = filter == f,
                    onClick = { filter = f },
                    label = { Text("${f.label} ($count)", fontSize = 12.sp) },
                    colors = FilterChipDefaults.filterChipColors(
                        selectedContainerColor = AureonSecondarySoft,
                        selectedLabelColor = AureonSecondary,
                    ),
                )
            }
        }

        // Structured list (tapping row opens focused Account Detail popup)
        if (shown.isEmpty()) {
            Surface(
                color = AureonBg,
                shape = RoundedCornerShape(12.dp),
                border = BorderStroke(1.dp, AureonLine),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    text = if (ui.overview.canOperateStudio) "No accounts in this view." else "Connect to Cloudflare or PC to load account pool.",
                    color = AureonMuted,
                    fontSize = 12.5.sp,
                    modifier = Modifier.padding(14.dp),
                )
            }
        } else {
            LazyColumn(
                modifier = Modifier.fillMaxWidth().heightIn(max = 310.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(shown, key = { it.id }) { acc ->
                    val ready = acc.enabled && acc.status != "used" && acc.status != "exhausted"
                    Surface(
                        color = AureonBg,
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, if (acc.isNext) AureonSecondary else AureonLine),
                        modifier = Modifier.fillMaxWidth().clickable { inspectedAccount = acc },
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = acc.email.ifBlank { acc.label },
                                    color = AureonText,
                                    fontWeight = FontWeight.Medium,
                                    fontSize = 13.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = "${acc.label} · ${acc.generations} run(s)${if (acc.isNext) " · Next up" else ""}",
                                    color = AureonMuted,
                                    fontSize = 11.sp,
                                )
                            }
                            Spacer(Modifier.width(8.dp))
                            StatusPill(
                                text = when {
                                    acc.status == "used" -> "Used"
                                    acc.status == "exhausted" -> "Limit"
                                    !acc.enabled -> "Off"
                                    acc.isNext -> "Next"
                                    ready -> "Ready"
                                    else -> acc.status
                                },
                                highlighted = acc.isNext || ready,
                            )
                            Icon(AppIcons.ChevronRight, contentDescription = null, tint = AureonMuted, modifier = Modifier.size(16.dp))
                        }
                    }
                }
            }
        }

        // Action bar
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(
                onClick = { showBulkAdd = true },
                enabled = ui.overview.canOperateStudio,
                colors = ButtonDefaults.buttonColors(containerColor = AureonPrimary, contentColor = Color.White),
                modifier = Modifier.weight(1f),
            ) { Text("+ Add Mails", fontSize = 12.5.sp) }

            OutlinedButton(
                onClick = { vm.pixiiAction("rotate", labelNotice = "Rotated to next Pixii account") },
                enabled = ui.overview.canOperateStudio,
                border = BorderStroke(1.dp, AureonLine),
            ) { Text("Rotate", color = AureonPrimary, fontSize = 12.5.sp) }

            if (usedList.isNotEmpty()) {
                OutlinedButton(
                    onClick = { vm.pixiiAction("remove_used", labelNotice = "Removed used Pixii accounts") },
                    enabled = ui.overview.canOperateStudio,
                    border = BorderStroke(1.dp, AureonLine),
                ) { Text("Clean Used", color = AureonPrimary, fontSize = 12.5.sp) }
            }
        }
    }

    inspectedAccount?.let { acc ->
        PixiiAccountDetailDialog(
            account = acc,
            onMarkReady = {
                vm.pixiiAction("mark_unused", acc.id, "Marked ${acc.label} as available")
                inspectedAccount = null
            },
            onMarkUsed = {
                vm.pixiiAction("mark_used", acc.id, "Marked ${acc.label} as used")
                inspectedAccount = null
            },
            onDelete = {
                vm.pixiiAction("delete", acc.id, "Removed ${acc.label}")
                inspectedAccount = null
            },
            onDismiss = { inspectedAccount = null },
        )
    }

    if (showBulkAdd) {
        BulkAddPixiiDialog(
            onSubmit = { raw ->
                vm.addAccountsBulk(raw)
                showBulkAdd = false
            },
            onDismiss = { showBulkAdd = false },
        )
    }
}

@Composable
private fun PixiiAccountDetailDialog(
    account: PixiiAccountItem,
    onMarkReady: () -> Unit,
    onMarkUsed: () -> Unit,
    onDelete: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = AureonSurface,
        titleContentColor = AureonText,
        textContentColor = AureonText,
        title = { Text(account.label, fontWeight = FontWeight.SemiBold, fontSize = 16.sp) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Email: ${account.email.ifBlank { "—" }}", fontSize = 13.sp, color = AureonText)
                Text("Status: ${account.status} · Generations: ${account.generations}", fontSize = 13.sp, color = AureonMuted)
                Text("Saved Browser Session: ${if (account.sessionExists) "Yes" else "Pending first login"}", fontSize = 12.5.sp, color = AureonMuted)
                if (!account.lastError.isNullOrBlank()) {
                    Surface(color = AureonPrimarySoft, shape = RoundedCornerShape(8.dp)) {
                        Text("Last error: ${account.lastError}", color = AureonPrimary, fontSize = 12.sp, modifier = Modifier.padding(8.dp))
                    }
                }
                Row(modifier = Modifier.fillMaxWidth().padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = onMarkReady, modifier = Modifier.weight(1f)) {
                        Text("Set Ready", fontSize = 12.sp, color = AureonSecondary)
                    }
                    OutlinedButton(onClick = onMarkUsed, modifier = Modifier.weight(1f)) {
                        Text("Set Used", fontSize = 12.sp, color = AureonPrimary)
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDelete) { Text("Remove", color = AureonPrimary, fontWeight = FontWeight.SemiBold) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Close", color = AureonMuted) }
        },
    )
}

@Composable
private fun BulkAddPixiiDialog(onSubmit: (String) -> Unit, onDismiss: () -> Unit) {
    var raw by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = AureonSurface,
        title = { Text("Add Pixii Accounts", fontWeight = FontWeight.SemiBold, fontSize = 16.sp, color = AureonText) },
        text = {
            OutlinedTextField(
                value = raw,
                onValueChange = { raw = it },
                label = { Text("email:password (one per line)") },
                modifier = Modifier.fillMaxWidth(),
                minLines = 4,
            )
        },
        confirmButton = {
            Button(
                onClick = { onSubmit(raw) },
                enabled = raw.isNotBlank(),
                colors = ButtonDefaults.buttonColors(containerColor = AureonPrimary, contentColor = Color.White),
            ) { Text("Save") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel", color = AureonMuted) }
        },
    )
}

@Composable
private fun InstagramAccountsModal(ui: AppUiState, vm: MainViewModel, onDismiss: () -> Unit) {
    var showAddToken by remember { mutableStateOf(false) }
    var showSetupIgOAuth by remember { mutableStateOf(false) }
    var editingBrandAccount by remember { mutableStateOf<IgAccountItem?>(null) }
    val uriHandler = LocalUriHandler.current
    val oauth = ui.overview.igOAuth

    ModalShell(title = "Instagram Accounts", onDismiss = onDismiss) {
        val list: List<IgAccountItem> = if (ui.overview.igAccounts.isNotEmpty()) {
            ui.overview.igAccounts
        } else if (ui.overview.igConnected && !ui.overview.igUsername.isNullOrBlank()) {
            listOf(IgAccountItem(ui.overview.igUserId.orEmpty(), ui.overview.igUsername, "instagram", true))
        } else {
            emptyList()
        }

        val canDirectOrCloudIg = ui.overview.activePcUrl != null || (!ui.overview.pcOnline && ui.overview.cloudStudioEnabled)
        val cloudPaired = ui.config.token.isNotBlank() && ui.config.cloudUrl.isNotBlank()
        if (list.isEmpty()) {
            Text("No Instagram accounts connected yet.", color = AureonMuted, fontSize = 13.sp)
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                list.forEach { acc ->
                    val bp = acc.brandProfile ?: IgBrandProfile(brandName = acc.username, watermarkText = "@${acc.username}")
                    val wmNote = if (bp.watermarkEnabled) bp.watermarkText.ifBlank { "@${acc.username}" } else "Watermark OFF"
                    Surface(
                        color = if (acc.active) AureonSecondarySoft else AureonBg,
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, if (acc.active) AureonSecondary else AureonLine),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(enabled = ui.overview.canOperateStudio && !acc.active && acc.igUserId.isNotBlank()) {
                                vm.selectInstagramAccount(acc.igUserId, acc.username)
                            },
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text("@${acc.username}", color = AureonText, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                                Text(
                                    "${acc.loginType} · ${if (acc.active) "Default" else "Tap to default"} · $wmNote",
                                    color = AureonMuted,
                                    fontSize = 11.5.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (bp.niche.isNotBlank()) {
                                    Text(bp.niche, color = AureonSecondary, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                            }
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                if (ui.overview.canOperateStudio && acc.igUserId.isNotBlank()) {
                                    OutlinedButton(
                                        onClick = { editingBrandAccount = acc },
                                        border = BorderStroke(1.dp, AureonSecondary),
                                        contentPadding = PaddingValues(horizontal = 9.dp, vertical = 2.dp),
                                        modifier = Modifier.height(30.dp),
                                    ) { Text("Brand", fontSize = 11.sp, color = AureonSecondary) }
                                }
                                if (acc.active) StatusPill(text = "Active", highlighted = true)
                                if (canDirectOrCloudIg && acc.igUserId.isNotBlank()) {
                                    IconButton(
                                        onClick = { vm.removeInstagramAccount(acc.igUserId, acc.username) },
                                        modifier = Modifier.size(32.dp),
                                    ) {
                                        Icon(AppIcons.Trash, contentDescription = "Remove", tint = AureonMuted, modifier = Modifier.size(16.dp))
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        HorizontalDivider(color = AureonLine)

        Button(
            onClick = {
                if (oauth.instagramReady) {
                    vm.startInstagramLogin("instagram") { url -> runCatching { uriHandler.openUri(url) } }
                } else {
                    showSetupIgOAuth = true
                }
            },
            enabled = cloudPaired && ui.busyAction == null,
            colors = ButtonDefaults.buttonColors(containerColor = AureonSecondary, contentColor = Color.White),
            modifier = Modifier.fillMaxWidth().height(44.dp),
        ) {
            Text(
                if (oauth.instagramReady) "Login with Instagram" else "Login with Instagram (1-Time Setup)",
                fontWeight = FontWeight.SemiBold,
                fontSize = 13.5.sp,
            )
        }

        OutlinedButton(
            onClick = {
                vm.startInstagramLogin("facebook") { url -> runCatching { uriHandler.openUri(url) } }
            },
            enabled = cloudPaired && ui.busyAction == null,
            border = BorderStroke(1.dp, AureonPrimary),
            modifier = Modifier.fillMaxWidth().height(42.dp),
        ) {
            Text("Continue with Facebook (Linked IG Page)", color = AureonPrimary, fontSize = 13.sp)
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            TextButton(onClick = { showSetupIgOAuth = true }) {
                Text("IG App ID Setup", color = AureonMuted, fontSize = 12.sp)
            }
            TextButton(
                onClick = { showAddToken = true },
                enabled = canDirectOrCloudIg,
            ) {
                Text("Paste Token Manually", color = AureonMuted, fontSize = 12.sp)
            }
        }
    }

    editingBrandAccount?.let { acc ->
        IgBrandProfileDialog(
            account = acc,
            onSave = { prof ->
                vm.saveIgBrandProfile(acc.igUserId, acc.username, prof)
                editingBrandAccount = null
            },
            onDismiss = { editingBrandAccount = null },
        )
    }

    if (showSetupIgOAuth) {
        var igAppIdInput by remember { mutableStateOf("") }
        var igAppSecretInput by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { showSetupIgOAuth = false },
            containerColor = AureonSurface,
            title = { Text("Instagram Login Setup", fontWeight = FontWeight.SemiBold, fontSize = 16.sp, color = AureonText) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "From Meta App Dashboard -> Instagram -> API setup with Instagram login, paste your Instagram App ID & Secret, and whitelist this Redirect URI:",
                        color = AureonMuted,
                        fontSize = 12.sp,
                    )
                    Surface(
                        color = AureonBg,
                        shape = RoundedCornerShape(8.dp),
                        border = BorderStroke(1.dp, AureonLine),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = oauth.redirectUri,
                            color = AureonSecondary,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                            modifier = Modifier.padding(8.dp),
                        )
                    }
                    OutlinedTextField(
                        value = igAppIdInput,
                        onValueChange = { igAppIdInput = it },
                        label = { Text("Instagram App ID") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = igAppSecretInput,
                        onValueChange = { igAppSecretInput = it },
                        label = { Text("Instagram App Secret") },
                        visualTransformation = PasswordVisualTransformation(),
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        vm.saveInstagramAppCredentials(igAppIdInput, igAppSecretInput) {
                            showSetupIgOAuth = false
                            vm.startInstagramLogin("instagram") { url -> runCatching { uriHandler.openUri(url) } }
                        }
                    },
                    enabled = igAppIdInput.isNotBlank() && igAppSecretInput.isNotBlank(),
                    colors = ButtonDefaults.buttonColors(containerColor = AureonSecondary, contentColor = Color.White),
                ) { Text("Save & Login") }
            },
            dismissButton = {
                TextButton(onClick = { showSetupIgOAuth = false }) { Text("Cancel", color = AureonMuted) }
            },
        )
    }

    if (showAddToken) {
        var tokenInput by remember { mutableStateOf("") }
        var idHint by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { showAddToken = false },
            containerColor = AureonSurface,
            title = { Text("Connect Instagram Account", fontWeight = FontWeight.SemiBold, fontSize = 16.sp, color = AureonText) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = tokenInput,
                        onValueChange = { tokenInput = it },
                        label = { Text("Meta / Instagram Access Token") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = idHint,
                        onValueChange = { idHint = it },
                        label = { Text("Optional IG User ID") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        vm.connectInstagramAccount(tokenInput, idHint)
                        showAddToken = false
                    },
                    enabled = tokenInput.isNotBlank(),
                    colors = ButtonDefaults.buttonColors(containerColor = AureonPrimary, contentColor = Color.White),
                ) { Text("Connect") }
            },
            dismissButton = {
                TextButton(onClick = { showAddToken = false }) { Text("Cancel", color = AureonMuted) }
            },
        )
    }
}

@Composable
private fun IgBrandProfileDialog(
    account: IgAccountItem,
    onSave: (IgBrandProfile) -> Unit,
    onDismiss: () -> Unit,
) {
    val init = account.brandProfile ?: IgBrandProfile(
        brandName = account.username,
        watermarkText = "@${account.username}",
    )
    var brandName by remember(account.igUserId) { mutableStateOf(init.brandName.ifBlank { account.username }) }
    var niche by remember(account.igUserId) { mutableStateOf(init.niche) }
    var visualStyle by remember(account.igUserId) { mutableStateOf(init.visualStyle) }
    var videoBrandNote by remember(account.igUserId) { mutableStateOf(init.videoBrandNote) }
    var hashtags by remember(account.igUserId) { mutableStateOf(init.hashtags) }
    var watermarkEnabled by remember(account.igUserId) { mutableStateOf(init.watermarkEnabled) }
    var watermarkText by remember(account.igUserId) { mutableStateOf(init.watermarkText.ifBlank { "@${account.username}" }) }
    var watermarkPosition by remember(account.igUserId) { mutableStateOf(init.watermarkPosition.ifBlank { "bottom-right" }) }

    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = AureonSurface,
        title = {
            Text(
                text = "Branding · @${account.username}",
                fontWeight = FontWeight.SemiBold,
                fontSize = 16.sp,
                color = AureonText,
            )
        },
        text = {
            Column(
                modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    "Applied automatically to Pixii AI Carousel/Reel prompts, media watermarks, captions, and hashtags when generating for @${account.username}.",
                    color = AureonMuted,
                    fontSize = 11.5.sp,
                )
                OutlinedTextField(
                    value = brandName,
                    onValueChange = { brandName = it },
                    label = { Text("Brand Display Name") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = niche,
                    onValueChange = { niche = it },
                    label = { Text("Page Niche / Audience") },
                    placeholder = { Text("e.g. Smart Home & Tech Gadgets") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = visualStyle,
                    onValueChange = { visualStyle = it },
                    label = { Text("Pixii Visual Style (Carousels)") },
                    placeholder = { Text("e.g. Clean studio white, crisp cobalt accents") },
                    minLines = 2,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = videoBrandNote,
                    onValueChange = { videoBrandNote = it },
                    label = { Text("10s Reel Video Style Note") },
                    placeholder = { Text("e.g. Energetic creator voiceover") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = hashtags,
                    onValueChange = { hashtags = it },
                    label = { Text("Page Brand Hashtags") },
                    placeholder = { Text("#${account.username.lowercase()} #amazonfinds") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                HorizontalDivider(color = AureonLine)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("Carousel & Reel Watermark", color = AureonText, fontWeight = FontWeight.Medium, fontSize = 13.sp)
                        Text("Stamps @handle pill onto generated posts & reels", color = AureonMuted, fontSize = 11.sp)
                    }
                    Switch(
                        checked = watermarkEnabled,
                        onCheckedChange = { watermarkEnabled = it },
                        colors = SwitchDefaults.colors(checkedThumbColor = Color.White, checkedTrackColor = AureonSecondary),
                    )
                }
                if (watermarkEnabled) {
                    OutlinedTextField(
                        value = watermarkText,
                        onValueChange = { watermarkText = it },
                        label = { Text("Watermark Label") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        listOf("bottom-right", "bottom-left", "top-right", "top-left").forEach { pos ->
                            FilterChip(
                                selected = watermarkPosition == pos,
                                onClick = { watermarkPosition = pos },
                                label = { Text(pos, fontSize = 11.sp) },
                                colors = FilterChipDefaults.filterChipColors(
                                    selectedContainerColor = AureonSecondarySoft,
                                    selectedLabelColor = AureonSecondary,
                                ),
                            )
                        }
                    }
                }
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    onSave(
                        IgBrandProfile(
                            brandName = brandName.ifBlank { account.username },
                            niche = niche,
                            visualStyle = visualStyle,
                            watermarkText = watermarkText.ifBlank { "@${account.username}" },
                            watermarkEnabled = watermarkEnabled,
                            watermarkPosition = watermarkPosition,
                            videoBrandNote = videoBrandNote,
                            hashtags = hashtags,
                        ),
                    )
                },
                colors = ButtonDefaults.buttonColors(containerColor = AureonPrimary, contentColor = Color.White),
            ) { Text("Save Branding") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel", color = AureonMuted) }
        },
    )
}

@Composable
private fun AutoDmModal(ui: AppUiState, vm: MainViewModel, onDismiss: () -> Unit) {
    val cloud = ui.overview.cloud
    ModalShell(title = "24/7 Cloud Auto-DM", onDismiss = onDismiss) {
        Text(
            text = if (cloud.ok) {
                val sec = cloud.intervalMs?.let { "${maxOf(1, it / 1000)}s fast poll" } ?: "Active"
                val quota = cloud.usagePct?.let { " · Meta quota $it%" } ?: ""
                "Status: ${if (cloud.pollingEnabled) "ON ($sec)$quota" else "Paused"} · ${cloud.activeRules}/${cloud.totalRules} Reels"
            } else {
                "Pair with your Cloudflare Worker in Connection settings."
            },
            color = if (cloud.ok && cloud.pollingEnabled) AureonSecondary else AureonMuted,
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
        )

        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(
                onClick = { vm.runCloudAutoDm() },
                enabled = ui.config.token.isNotBlank() && ui.busyAction == null,
                colors = ButtonDefaults.buttonColors(containerColor = AureonPrimary, contentColor = Color.White),
                modifier = Modifier.weight(1f),
            ) { Text("Run Scan Now", fontSize = 12.5.sp) }

            OutlinedButton(
                onClick = { vm.clearCloudHistory() },
                enabled = ui.config.token.isNotBlank() && ui.busyAction == null,
                border = BorderStroke(1.dp, AureonLine),
            ) { Text("Clear Logs", color = AureonPrimary, fontSize = 12.5.sp) }
        }

        HorizontalDivider(color = AureonLine)

        if (cloud.logs.isEmpty()) {
            Text("No recent DM & reply logs yet.", color = AureonMuted, fontSize = 12.5.sp)
        } else {
            LazyColumn(
                modifier = Modifier.fillMaxWidth().heightIn(max = 260.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(cloud.logs) { log ->
                    Surface(
                        color = AureonBg,
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, AureonLine),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Text("@${log.username}", fontWeight = FontWeight.SemiBold, fontSize = 12.5.sp, color = AureonText)
                                StatusPill(text = if (log.ok) "Sent" else "Failed", highlighted = log.ok)
                            }
                            Text("\"${log.commentText}\"", color = AureonMuted, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ConnectionModal(ui: AppUiState, vm: MainViewModel, onDismiss: () -> Unit) {
    var pairingInput by remember { mutableStateOf("") }
    var cloudUrl by remember(ui.config.cloudUrl) { mutableStateOf(ui.config.cloudUrl) }
    var token by remember(ui.config.token) { mutableStateOf(ui.config.token) }
    var customDirectUrl by remember(ui.config.customDirectUrl) { mutableStateOf(ui.config.customDirectUrl) }

    ModalShell(title = "Connection & Pairing", onDismiss = onDismiss) {
        Text(
            "Paired permanently to 24/7 Cloudflare. Paste Pairing JSON or your Access Key once — saved across app updates, Wi-Fi/5G changes, and PC shutdowns:",
            color = AureonMuted,
            fontSize = 12.sp,
        )
        OutlinedTextField(
            value = pairingInput,
            onValueChange = { pairingInput = it },
            label = { Text("1-Tap Pairing JSON or Access Key") },
            modifier = Modifier.fillMaxWidth(),
            minLines = 2,
        )
        Button(
            onClick = {
                vm.applyPairingJson(pairingInput)
                pairingInput = ""
                onDismiss()
            },
            enabled = pairingInput.isNotBlank(),
            colors = ButtonDefaults.buttonColors(containerColor = AureonSecondary, contentColor = Color.White),
            modifier = Modifier.fillMaxWidth(),
        ) { Text("Apply Pairing Config") }

        HorizontalDivider(color = AureonLine)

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
            label = { Text("Access Key") },
            visualTransformation = PasswordVisualTransformation(),
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = customDirectUrl,
            onValueChange = { customDirectUrl = it },
            label = { Text("Optional Direct URL Override") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Text(
            "Discovered: Wi-Fi=${ui.config.lanUrl.ifBlank { "none" }} · Tunnel=${ui.config.tunnelUrl.ifBlank { "none" }}",
            color = AureonMuted,
            fontFamily = FontFamily.Monospace,
            fontSize = 10.5.sp,
        )
        ui.cloudTestResult?.let { resultText ->
            val ok = ui.cloudTestOk
            Surface(
                color = if (ok == true) AureonSecondarySoft else AureonBg,
                shape = RoundedCornerShape(10.dp),
                border = BorderStroke(1.dp, if (ok == true) AureonSecondary else if (ok == false) AureonPrimary else AureonLine),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    text = resultText,
                    color = if (ok == true) AureonSecondary else AureonText,
                    fontSize = 12.sp,
                    modifier = Modifier.padding(10.dp),
                )
            }
        }
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(
                onClick = { vm.testCloudConnection(cloudUrl, token) },
                enabled = !ui.testingCloud && cloudUrl.isNotBlank(),
                border = BorderStroke(1.dp, AureonSecondary),
                modifier = Modifier.weight(1f),
            ) {
                Text(
                    if (ui.testingCloud) "Testing…" else "Test Cloud",
                    color = AureonSecondary,
                    fontSize = 13.sp,
                )
            }
            Button(
                onClick = {
                    vm.saveConfig(ui.config.copy(cloudUrl = cloudUrl, token = token, customDirectUrl = customDirectUrl))
                    onDismiss()
                },
                colors = ButtonDefaults.buttonColors(containerColor = AureonPrimary, contentColor = Color.White),
                modifier = Modifier.weight(1f),
            ) { Text("Save & Connect", fontSize = 13.sp) }
        }
        if (token.isNotBlank()) {
            OutlinedButton(
                onClick = { vm.copyPairingJson(cloudUrl, token) },
                border = BorderStroke(1.dp, AureonLine),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text("Copy Permanent Pairing Config", color = AureonPrimary, fontSize = 12.5.sp)
            }
        }
    }
}

private val APPS_SCRIPT_DRIVE_SNIPPET = """
function doPost(e) {
  var body = JSON.parse(e.postData.contents || "{}");
  var root = body.folderId ? DriveApp.getFolderById(body.folderId) : DriveApp.getRootFolder();
  var parts = String(body.folderPath || "Aureon Studio").split("/").filter(Boolean);
  var cur = root;
  for (var i = 0; i < parts.length; i++) {
    var it = cur.getFoldersByName(parts[i]);
    cur = it.hasNext() ? it.next() : cur.createFolder(parts[i]);
  }
  var bytes = Utilities.base64Decode(body.base64);
  var blob = Utilities.newBlob(bytes, body.mimeType || "application/octet-stream", body.fileName || "media");
  var file = cur.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return ContentService.createTextOutput(JSON.stringify({ ok: true, fileId: file.getId() }))
    .setMimeType(ContentService.MimeType.JSON);
}
""".trimIndent()

@Composable
private fun GDriveStorageModal(ui: AppUiState, vm: MainViewModel, onDismiss: () -> Unit) {
    val gd = ui.overview.gdrive
    val uriHandler = LocalUriHandler.current
    var scriptUrl by remember { mutableStateOf("") }
    var folderId by remember { mutableStateOf(gd.folderId.orEmpty()) }
    var showOAuthFields by remember { mutableStateOf(false) }
    var clientId by remember { mutableStateOf("") }
    var clientSecret by remember { mutableStateOf("") }

    ModalShell(title = "Google Drive Cloud Storage", onDismiss = onDismiss) {
        Text(
            "Back up every generated Carousel & Reel to your personal 15 GB Google Drive automatically (no credit card needed). Gallery previews & downloads also work 24/7 via Cloudflare Edge Proxy.",
            color = AureonMuted,
            fontSize = 12.5.sp,
        )

        StatusPill(
            text = when {
                gd.connected && gd.mode == "apps_script" -> "Connected · Google Apps Script"
                gd.connected && gd.mode == "oauth" -> "Connected · Google Drive OAuth"
                else -> "Not Configured (Using 24/7 Catbox + Edge Proxy)"
            },
            highlighted = gd.connected,
        )

        OutlinedTextField(
            value = scriptUrl,
            onValueChange = { scriptUrl = it },
            label = { Text("Apps Script Web App URL (https://script.google.com/.../exec)") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = folderId,
            onValueChange = { folderId = it },
            label = { Text("Optional Google Drive Folder ID") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )

        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(
                onClick = {
                    vm.copyTextToClipboard(
                        "Aureon Drive Script",
                        APPS_SCRIPT_DRIVE_SNIPPET,
                        "Copied 14-line Google Apps Script — paste in script.google.com -> Deploy as Web App (Anyone).",
                    )
                },
                border = BorderStroke(1.dp, AureonLine),
                modifier = Modifier.weight(1f),
            ) { Text("Copy Drive Script", fontSize = 12.sp, color = AureonPrimary) }
            Button(
                onClick = { vm.saveGDriveSettings(scriptUrl.ifBlank { null }, null, null, folderId) },
                enabled = (scriptUrl.isNotBlank() || folderId != gd.folderId.orEmpty()) && ui.busyAction == null,
                colors = ButtonDefaults.buttonColors(containerColor = AureonPrimary, contentColor = Color.White),
                modifier = Modifier.weight(1f),
            ) { Text("Save Drive URL", fontSize = 12.5.sp) }
        }

        HorizontalDivider(color = AureonLine)

        TextButton(onClick = { showOAuthFields = !showOAuthFields }) {
            Text(
                if (showOAuthFields) "Hide Google OAuth Client Setup" else "Or connect via Google Cloud OAuth Client ID",
                color = AureonSecondary,
                fontSize = 12.sp,
            )
        }

        if (showOAuthFields || gd.oauthReady) {
            Text("Redirect URI: ${gd.redirectUri}", color = AureonMuted, fontFamily = FontFamily.Monospace, fontSize = 10.5.sp)
            if (showOAuthFields) {
                OutlinedTextField(
                    value = clientId,
                    onValueChange = { clientId = it },
                    label = { Text("Google OAuth Client ID") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = clientSecret,
                    onValueChange = { clientSecret = it },
                    label = { Text("Google OAuth Client Secret") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Button(
                    onClick = { vm.saveGDriveSettings(null, clientId, clientSecret, folderId) },
                    enabled = clientId.isNotBlank() && clientSecret.isNotBlank() && ui.busyAction == null,
                    colors = ButtonDefaults.buttonColors(containerColor = AureonPrimary, contentColor = Color.White),
                    modifier = Modifier.fillMaxWidth(),
                ) { Text("Save OAuth Client", fontSize = 12.5.sp) }
            }
            if (gd.oauthReady) {
                Button(
                    onClick = { vm.startGDriveLogin { url -> runCatching { uriHandler.openUri(url) } } },
                    enabled = ui.busyAction == null,
                    colors = ButtonDefaults.buttonColors(containerColor = AureonSecondary, contentColor = Color.White),
                    modifier = Modifier.fillMaxWidth(),
                ) { Text("Sign in with Google Drive", fontSize = 13.sp) }
            }
        }

        if (gd.connected) {
            OutlinedButton(
                onClick = { vm.disconnectGDrive() },
                border = BorderStroke(1.dp, AureonLine),
                modifier = Modifier.fillMaxWidth(),
            ) { Text("Disconnect Google Drive", fontSize = 12.5.sp, color = AureonMuted) }
        }
    }
}

@Composable
private fun ModalShell(
    title: String,
    onDismiss: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            color = AureonSurface,
            shape = RoundedCornerShape(20.dp),
            border = BorderStroke(1.dp, AureonLine),
            modifier = Modifier
                .fillMaxWidth(0.92f)
                .widthIn(max = 500.dp)
                .heightIn(max = 680.dp),
        ) {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(title, color = AureonText, fontWeight = FontWeight.SemiBold, fontSize = 16.5.sp)
                    IconButton(onClick = onDismiss, modifier = Modifier.size(32.dp)) {
                        Icon(AppIcons.Close, contentDescription = "Close", tint = AureonPrimary, modifier = Modifier.size(18.dp))
                    }
                }
                HorizontalDivider(color = AureonLine)
                Column(
                    modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                    content = content,
                )
            }
        }
    }
}
