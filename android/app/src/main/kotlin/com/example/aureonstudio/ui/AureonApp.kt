package com.example.aureonstudio.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.example.aureonstudio.data.AppVersionInfo
import com.example.aureonstudio.data.RouteMode
import com.example.aureonstudio.ui.main.AppUiState
import com.example.aureonstudio.ui.main.MainViewModel
import com.example.aureonstudio.ui.theme.*

enum class AppTab(val icon: ImageVector, val label: String) {
    HOME(AppIcons.Home, "Home"),
    STUDIO(AppIcons.Studio, "Studio"),
    GALLERY(AppIcons.Gallery, "Gallery"),
    SETTINGS(AppIcons.Settings, "Settings"),
}

@Composable
fun AureonApp(vm: MainViewModel = viewModel()) {
    val ui by vm.ui.collectAsStateWithLifecycle()
    var tab by remember { mutableStateOf(if (ui.config.token.isBlank()) AppTab.SETTINGS else AppTab.HOME) }

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .background(AureonBg),
    ) {
        val wideLayout = maxWidth >= 680.dp

        if (wideLayout) {
            Row(modifier = Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
                NavigationRail(
                    containerColor = AureonSurface,
                    contentColor = AureonPrimary,
                ) {
                    Spacer(Modifier.height(12.dp))
                    AppTab.entries.forEach { item ->
                        NavigationRailItem(
                            selected = tab == item,
                            onClick = { tab = item },
                            icon = { Icon(item.icon, contentDescription = item.label, modifier = Modifier.size(21.dp)) },
                            label = { Text(item.label, fontSize = 11.sp, fontWeight = FontWeight.Medium) },
                            colors = NavigationRailItemDefaults.colors(
                                selectedIconColor = AureonSecondary,
                                selectedTextColor = AureonSecondary,
                                indicatorColor = AureonSecondarySoft,
                                unselectedIconColor = AureonMuted,
                                unselectedTextColor = AureonMuted,
                            ),
                        )
                    }
                }
                VerticalDivider(color = AureonLine, thickness = 1.dp)
                Column(modifier = Modifier.weight(1f).fillMaxHeight(), horizontalAlignment = Alignment.CenterHorizontally) {
                    TopStatusHeader(ui = ui, onRefresh = { vm.refresh() })
                    MainContentArea(
                        ui = ui,
                        vm = vm,
                        tab = tab,
                        onOpenSettings = { tab = AppTab.SETTINGS },
                        modifier = Modifier.weight(1f).widthIn(max = 980.dp).fillMaxWidth(),
                    )
                }
            }
        } else {
            Scaffold(
                containerColor = AureonBg,
                topBar = { TopStatusHeader(ui = ui, onRefresh = { vm.refresh() }) },
                bottomBar = {
                    Surface(color = AureonSurface, border = BorderStroke(1.dp, AureonLine)) {
                        NavigationBar(
                            containerColor = AureonSurface,
                            tonalElevation = 0.dp,
                            modifier = Modifier.navigationBarsPadding().height(64.dp),
                        ) {
                            AppTab.entries.forEach { item ->
                                NavigationBarItem(
                                    selected = tab == item,
                                    onClick = { tab = item },
                                    icon = { Icon(item.icon, contentDescription = item.label, modifier = Modifier.size(20.dp)) },
                                    label = { Text(item.label, maxLines = 1, fontSize = 11.sp, fontWeight = FontWeight.Medium) },
                                    colors = NavigationBarItemDefaults.colors(
                                        selectedIconColor = AureonSecondary,
                                        selectedTextColor = AureonSecondary,
                                        indicatorColor = AureonSecondarySoft,
                                        unselectedIconColor = AureonMuted,
                                        unselectedTextColor = AureonMuted,
                                    ),
                                )
                            }
                        }
                    }
                },
            ) { padding ->
                MainContentArea(
                    ui = ui,
                    vm = vm,
                    tab = tab,
                    onOpenSettings = { tab = AppTab.SETTINGS },
                    modifier = Modifier.fillMaxSize().padding(padding),
                )
            }
        }
    }

    val updateInfo = ui.availableUpdate
    if (updateInfo != null &&
        updateInfo.versionCode > ui.installedVersionCode &&
        ui.updateDismissedForCode != updateInfo.versionCode
    ) {
        AppUpdateDialog(
            info = updateInfo,
            ui = ui,
            onUpdate = { vm.startUpdateInstall() },
            onDismiss = { vm.dismissUpdatePopup() },
        )
    }
}

@Composable
private fun AppUpdateDialog(
    info: AppVersionInfo,
    ui: AppUiState,
    onUpdate: () -> Unit,
    onDismiss: () -> Unit,
) {
    val prog = ui.updateProgress
    val sizeMb = if (info.sizeBytes > 0L) String.format("%.1f MB", info.sizeBytes / (1024f * 1024f)) else null
    val hasDownloaded = prog.readyFilePath != null && prog.percent == 100 && !prog.downloading

    AlertDialog(
        onDismissRequest = { if (!prog.downloading) onDismiss() },
        containerColor = AureonSurface,
        titleContentColor = AureonText,
        textContentColor = AureonText,
        title = {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text("Update Available", fontWeight = FontWeight.Bold, fontSize = 17.sp)
                StatusPill(text = "v${info.versionName}", highlighted = true)
            }
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = "Installed: v${ui.installedVersionName}  →  New: v${info.versionName}" +
                        (sizeMb?.let { " ($it)" } ?: ""),
                    color = AureonSecondary,
                    fontWeight = FontWeight.Medium,
                    fontSize = 13.sp,
                )
                if (info.notes.isNotBlank()) {
                    Text(info.notes, color = AureonText, fontSize = 13.sp, lineHeight = 19.sp)
                }
                if (prog.downloading) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        LinearProgressIndicator(
                            progress = { if (prog.totalBytes > 0L) prog.percent / 100f else 0.35f },
                            color = AureonSecondary,
                            trackColor = AureonSurfaceAlt,
                            modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)),
                        )
                        Text(
                            text = if (prog.totalBytes > 0L) "Downloading update… ${prog.percent}%" else "Downloading update…",
                            color = AureonMuted,
                            fontSize = 12.sp,
                        )
                    }
                } else if (hasDownloaded && !prog.needsPermission) {
                    Text("APK downloaded — launching Android installer…", color = AureonSecondary, fontSize = 12.5.sp)
                }
                if (!prog.error.isNullOrBlank()) {
                    Surface(
                        color = AureonPrimarySoft,
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, AureonLine),
                    ) {
                        Text(prog.error, color = AureonPrimary, fontSize = 12.sp, modifier = Modifier.padding(10.dp))
                    }
                }
            }
        },
        confirmButton = {
            Button(
                onClick = onUpdate,
                enabled = !prog.downloading,
                colors = ButtonDefaults.buttonColors(containerColor = AureonPrimary, contentColor = Color.White),
            ) {
                Text(
                    text = when {
                        prog.downloading -> "Downloading…"
                        hasDownloaded -> "Install Update"
                        else -> "Update Now"
                    },
                )
            }
        },
        dismissButton = {
            if (!prog.downloading) {
                TextButton(onClick = onDismiss) {
                    Text("Later", color = AureonMuted)
                }
            }
        },
    )
}

@Composable
private fun MainContentArea(
    ui: AppUiState,
    vm: MainViewModel,
    tab: AppTab,
    onOpenSettings: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier.padding(horizontal = 14.dp),
    ) {
        if (ui.busyAction != null) {
            LinearProgressIndicator(
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                color = AureonSecondary,
                trackColor = AureonSurfaceAlt,
            )
            Text(ui.busyAction, color = AureonSecondary, fontSize = 12.sp, modifier = Modifier.padding(top = 4.dp))
        }

        if (ui.error != null) {
            BannerAlert(text = ui.error, isError = true, onDismiss = { vm.clearBanners() })
        } else if (ui.notice != null) {
            BannerAlert(text = ui.notice, isError = false, onDismiss = { vm.clearBanners() })
        }

        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            when (tab) {
                AppTab.HOME -> HomeTab(ui = ui, vm = vm)
                AppTab.STUDIO -> StudioTab(ui = ui, vm = vm)
                AppTab.GALLERY -> GalleryTab(ui = ui, vm = vm, onOpenSettings = onOpenSettings)
                AppTab.SETTINGS -> SettingsTab(ui = ui, vm = vm)
            }
        }
    }
}

@Composable
private fun TopStatusHeader(ui: AppUiState, onRefresh: () -> Unit) {
    val ov = ui.overview
    val online = ov.routeMode == RouteMode.DIRECT_LAN || ov.routeMode == RouteMode.DIRECT_TUNNEL || ov.routeMode == RouteMode.CLOUD_BRIDGE
    Surface(
        color = AureonSurface,
        modifier = Modifier.fillMaxWidth().statusBarsPadding(),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 11.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text("Aureon Studio", fontWeight = FontWeight.Bold, fontSize = 17.sp, color = AureonPrimary)
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 2.dp)) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(if (online) AureonSecondary else AureonMuted),
                        )
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = ov.routeMode.label,
                            color = if (online) AureonSecondary else AureonMuted,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        if (ov.igConnected && !ov.igUsername.isNullOrBlank()) {
                            Text(
                                text = " · @${ov.igUsername}",
                                color = AureonMuted,
                                fontSize = 12.sp,
                            )
                        }
                    }
                }

                Surface(
                    color = AureonBg,
                    shape = CircleShape,
                    border = BorderStroke(1.dp, AureonLine),
                ) {
                    IconButton(onClick = onRefresh, modifier = Modifier.size(36.dp)) {
                        if (ui.loading) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(16.dp),
                                strokeWidth = 2.dp,
                                color = AureonSecondary,
                            )
                        } else {
                            Icon(
                                imageVector = AppIcons.Refresh,
                                contentDescription = "Sync",
                                tint = AureonPrimary,
                                modifier = Modifier.size(17.dp),
                            )
                        }
                    }
                }
            }
            HorizontalDivider(color = AureonLine, thickness = 1.dp)
        }
    }
}
