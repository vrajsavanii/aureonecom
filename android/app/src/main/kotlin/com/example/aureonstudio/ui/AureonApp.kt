package com.example.aureonstudio.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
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
