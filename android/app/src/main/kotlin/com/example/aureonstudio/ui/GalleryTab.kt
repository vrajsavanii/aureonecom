package com.example.aureonstudio.ui

import android.net.Uri
import android.widget.MediaController
import android.widget.VideoView
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.example.aureonstudio.data.IgAccountItem
import com.example.aureonstudio.data.RunItem
import com.example.aureonstudio.data.StudioClient
import com.example.aureonstudio.ui.main.AppUiState
import com.example.aureonstudio.ui.main.MainViewModel
import com.example.aureonstudio.ui.theme.*

private enum class GallerySection(val label: String, val mode: String) {
    POSTS("Posts", "carousel"),
    REELS("Reels", "reel"),
}

@Composable
fun GalleryTab(
    ui: AppUiState,
    vm: MainViewModel,
    onOpenSettings: () -> Unit,
) {
    var section by remember { mutableStateOf(GallerySection.POSTS) }
    var inspectedRun by remember { mutableStateOf<Pair<RunItem, GallerySection>?>(null) }
    var pageFilter by remember { mutableStateOf("__ALL__") }

    val pageHandles = remember(ui.overview.igAccounts, ui.overview.igUsername, ui.overview.runs) {
        linkedSetOf<String>().apply {
            ui.overview.igAccounts.forEach { if (it.username.isNotBlank()) add(it.username) }
            ui.overview.igUsername?.takeIf { it.isNotBlank() }?.let { add(it) }
            ui.overview.runs.forEach { it.assignedUsername?.takeIf { u -> u.isNotBlank() }?.let { u -> add(u) } }
        }.toList()
    }
    val hasUnassigned = remember(ui.overview.runs) { ui.overview.runs.any { it.assignedUsername.isNullOrBlank() } }

    val filteredByPage = remember(ui.overview.runs, pageFilter) {
        when (pageFilter) {
            "__ALL__" -> ui.overview.runs
            "__NONE__" -> ui.overview.runs.filter { it.assignedUsername.isNullOrBlank() }
            else -> ui.overview.runs.filter { it.assignedUsername.equals(pageFilter, ignoreCase = true) }
        }
    }

    val postRuns = remember(filteredByPage) { filteredByPage.filter { it.imageCount > 0 } }
    val reelRuns = remember(filteredByPage) { filteredByPage.filter { it.reelCount > 0 } }
    val displayed = if (section == GallerySection.POSTS) postRuns else reelRuns

    Column(modifier = Modifier.fillMaxSize()) {
        // Clean 2-tab top switcher: Posts / Reels
        Surface(
            color = AureonSurfaceAlt,
            shape = RoundedCornerShape(12.dp),
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 10.dp, bottom = if (pageHandles.size > 1 || (pageHandles.isNotEmpty() && hasUnassigned)) 6.dp else 10.dp),
        ) {
            Row(modifier = Modifier.fillMaxWidth().padding(4.dp)) {
                GallerySection.entries.forEach { tab ->
                    val count = if (tab == GallerySection.POSTS) postRuns.size else reelRuns.size
                    val selected = section == tab
                    Surface(
                        color = if (selected) AureonSurface else Color.Transparent,
                        shape = RoundedCornerShape(9.dp),
                        shadowElevation = if (selected) 1.dp else 0.dp,
                        modifier = Modifier
                            .weight(1f)
                            .clickable { section = tab },
                    ) {
                        Row(
                            modifier = Modifier.padding(vertical = 9.dp),
                            horizontalArrangement = Arrangement.Center,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = tab.label,
                                color = if (selected) AureonPrimary else AureonMuted,
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                fontSize = 13.5.sp,
                            )
                            Spacer(Modifier.width(6.dp))
                            Surface(
                                color = if (selected) AureonSecondarySoft else AureonLine,
                                shape = CircleShape,
                            ) {
                                Text(
                                    text = "$count",
                                    color = if (selected) AureonSecondary else AureonMuted,
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 1.dp),
                                )
                            }
                        }
                    }
                }
            }
        }

        if (pageHandles.size > 1 || (pageHandles.isNotEmpty() && hasUnassigned)) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 8.dp)
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                FilterChip(
                    selected = pageFilter == "__ALL__",
                    onClick = { pageFilter = "__ALL__" },
                    label = { Text("All Pages", fontSize = 11.5.sp) },
                    colors = FilterChipDefaults.filterChipColors(
                        selectedContainerColor = AureonPrimary,
                        selectedLabelColor = Color.White,
                    ),
                )
                pageHandles.forEach { handle ->
                    FilterChip(
                        selected = pageFilter.equals(handle, ignoreCase = true),
                        onClick = { pageFilter = handle },
                        label = { Text("@$handle", fontSize = 11.5.sp) },
                        colors = FilterChipDefaults.filterChipColors(
                            selectedContainerColor = AureonSecondarySoft,
                            selectedLabelColor = AureonSecondary,
                        ),
                    )
                }
                if (hasUnassigned) {
                    FilterChip(
                        selected = pageFilter == "__NONE__",
                        onClick = { pageFilter = "__NONE__" },
                        label = { Text("Unassigned", fontSize = 11.5.sp) },
                        colors = FilterChipDefaults.filterChipColors(
                            selectedContainerColor = AureonSecondarySoft,
                            selectedLabelColor = AureonSecondary,
                        ),
                    )
                }
            }
        }

        if (displayed.isEmpty()) {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                ProCard(modifier = Modifier.widthIn(max = 360.dp)) {
                    Text(
                        text = if (section == GallerySection.POSTS) "No Carousel Posts Yet" else "No Reels Yet",
                        color = AureonText,
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 15.sp,
                    )
                    Text(
                        text = "Generate visuals for an ASIN from Home or Studio first — square previews will appear here.",
                        color = AureonMuted,
                        fontSize = 12.5.sp,
                    )
                }
            }
        } else {
            BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
                val cols = when {
                    maxWidth >= 860.dp -> 4
                    maxWidth >= 560.dp -> 3
                    else -> 2
                }
                LazyVerticalGrid(
                    columns = GridCells.Fixed(cols),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                    contentPadding = PaddingValues(bottom = 14.dp),
                    modifier = Modifier.fillMaxSize(),
                ) {
                    items(displayed, key = { "${section.name}_${it.runId}" }) { run ->
                        GallerySquareCard(
                            run = run,
                            section = section,
                            pcUrl = ui.overview.activePcUrl,
                            token = ui.config.token,
                            onClick = { inspectedRun = run to section },
                        )
                    }
                }
            }
        }
    }

    inspectedRun?.let { (run, sec) ->
        val freshRun = ui.overview.runs.firstOrNull { it.runId == run.runId } ?: run
        GalleryPreviewModal(
            run = freshRun,
            section = sec,
            ui = ui,
            vm = vm,
            onOpenSettings = {
                inspectedRun = null
                onOpenSettings()
            },
            onDismiss = { inspectedRun = null },
        )
    }
}

@Composable
private fun GallerySquareCard(
    run: RunItem,
    section: GallerySection,
    pcUrl: String?,
    token: String,
    onClick: () -> Unit,
) {
    val isReel = section == GallerySection.REELS
    val previewItem = run.carouselItems.firstOrNull()
    val previewRelUrl = previewItem?.url
    val isPosted = if (isReel) run.reelPublished else run.carouselPublished
    val countText = if (isReel) "${run.reelCount} reel${if (run.reelCount == 1) "" else "s"}" else "${run.imageCount} slides"

    Surface(
        color = AureonSurface,
        shape = RoundedCornerShape(14.dp),
        border = BorderStroke(1.dp, AureonLine),
        modifier = Modifier
            .fillMaxWidth()
            .aspectRatio(1f)
            .clickable { onClick() },
    ) {
        Box(modifier = Modifier.fillMaxSize()) {
            RemoteMediaImage(
                pcUrl = pcUrl,
                relUrl = previewRelUrl,
                proxyUrl = previewItem?.proxyUrl,
                token = token,
                contentDescription = run.asin,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
                fallback = {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = run.asin,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold,
                            fontSize = 13.sp,
                            color = AureonPrimary,
                        )
                        Text(
                            text = if (isReel) "Video Reel" else "Carousel",
                            color = AureonMuted,
                            fontSize = 11.sp,
                        )
                    }
                },
            )

            // Center Play indicator for Reels
            if (isReel) {
                Surface(
                    color = AureonPrimary.copy(alpha = 0.85f),
                    shape = CircleShape,
                    modifier = Modifier.size(42.dp).align(Alignment.Center),
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = AppIcons.Play,
                            contentDescription = "Play Reel",
                            tint = Color.White,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
            }

            // Top badges
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(8.dp)
                    .align(Alignment.TopCenter),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Surface(
                    color = Color.White.copy(alpha = 0.94f),
                    shape = RoundedCornerShape(50),
                    border = BorderStroke(1.dp, AureonLine),
                ) {
                    Text(
                        text = countText,
                        color = AureonPrimary,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                    )
                }

                if (isPosted || !run.assignedUsername.isNullOrBlank()) {
                    Surface(
                        color = if (isPosted) AureonSecondary else AureonPrimary.copy(alpha = 0.88f),
                        shape = RoundedCornerShape(50),
                    ) {
                        Text(
                            text = when {
                                isPosted && !run.assignedUsername.isNullOrBlank() -> "Posted · @${run.assignedUsername}"
                                isPosted -> "Posted"
                                else -> "@${run.assignedUsername}"
                            },
                            color = Color.White,
                            fontSize = 9.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                        )
                    }
                }
            }

            // Bottom ASIN footer bar
            Surface(
                color = Color.White.copy(alpha = 0.96f),
                modifier = Modifier
                    .fillMaxWidth()
                    .align(Alignment.BottomCenter),
            ) {
                Column(modifier = Modifier.padding(horizontal = 9.dp, vertical = 7.dp)) {
                    Text(
                        text = run.asin,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.Bold,
                        fontSize = 12.sp,
                        color = AureonPrimary,
                        maxLines = 1,
                    )
                    if (!run.product.isNullOrBlank()) {
                        Text(
                            text = run.product,
                            color = AureonMuted,
                            fontSize = 10.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun GalleryPreviewModal(
    run: RunItem,
    section: GallerySection,
    ui: AppUiState,
    vm: MainViewModel,
    onOpenSettings: () -> Unit,
    onDismiss: () -> Unit,
) {
    val isReel = section == GallerySection.REELS
    val pcUrl = ui.overview.activePcUrl
    val token = ui.config.token
    val uriHandler = LocalUriHandler.current

    var selectedReelIdx by remember(run.runId) { mutableIntStateOf(0) }
    var activeSlideIdx by remember(run.runId) { mutableIntStateOf(0) }
    var showOptionalCaption by remember { mutableStateOf(false) }
    var selectedMusic by remember { mutableStateOf("none") }
    var showAccountChooser by remember { mutableStateOf(false) }
    val customCaption = ui.captionsByRun[run.runId].orEmpty()

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            color = AureonSurface,
            shape = RoundedCornerShape(20.dp),
            border = BorderStroke(1.dp, AureonLine),
            modifier = Modifier
                .fillMaxWidth(0.94f)
                .widthIn(max = 540.dp)
                .heightIn(max = 760.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // Header
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(run.asin, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold, fontSize = 16.sp, color = AureonPrimary)
                            StatusPill(text = if (isReel) "Reel" else "Carousel", highlighted = true)
                            run.assignedUsername?.let { StatusPill(text = "@$it", highlighted = false) }
                        }
                        if (!run.product.isNullOrBlank()) {
                            Text(run.product, color = AureonMuted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        if (run.watermarkApplied && !run.watermarkedFor.isNullOrBlank()) {
                            Text("Branded watermark: ${run.watermarkedFor}", color = AureonSecondary, fontSize = 11.sp, fontWeight = FontWeight.Medium)
                        }
                    }
                    IconButton(onClick = onDismiss, modifier = Modifier.size(34.dp)) {
                        Icon(AppIcons.Close, contentDescription = "Close", tint = AureonPrimary, modifier = Modifier.size(18.dp))
                    }
                }

                if (run.publishedEntries.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        run.publishedEntries.forEach { pub ->
                            val link = pub.permalink
                            Surface(
                                color = AureonSecondarySoft,
                                shape = RoundedCornerShape(10.dp),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable(enabled = !link.isNullOrBlank()) {
                                        if (!link.isNullOrBlank()) runCatching { uriHandler.openUri(link) }
                                    },
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 7.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        text = "Posted ${pub.mode.uppercase()} on @${pub.username}",
                                        color = AureonSecondary,
                                        fontSize = 11.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                    )
                                    if (!link.isNullOrBlank()) {
                                        Text("Open ->", color = AureonPrimary, fontSize = 11.sp, fontWeight = FontWeight.Medium)
                                    }
                                }
                            }
                        }
                    }
                }

                HorizontalDivider(color = AureonLine)

                // Slidable Carousel or Playable Reel viewer (works 24/7 via Cloud HTTPS / Proxy / Drive without PC!)
                if (!isReel) {
                    val slides = run.carouselItems
                    val pagerState = rememberPagerState(pageCount = { slides.size.coerceAtLeast(1) })
                    LaunchedEffect(pagerState.currentPage) {
                        activeSlideIdx = pagerState.currentPage
                    }
                    val firstSlide = slides.firstOrNull()
                    val canPreviewSlides = slides.isNotEmpty() && (
                        pcUrl != null ||
                            !firstSlide?.proxyUrl.isNullOrBlank() ||
                            (firstSlide?.url?.startsWith("http") == true)
                    )

                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .aspectRatio(1f)
                            .clip(RoundedCornerShape(14.dp))
                            .background(AureonSurfaceAlt),
                    ) {
                        if (!canPreviewSlides) {
                            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                Text(
                                    text = if (slides.isEmpty()) "No images found." else "Cloud preview unavailable — sync this run to Cloud or Drive.",
                                    color = AureonMuted,
                                    fontSize = 12.5.sp,
                                    modifier = Modifier.padding(16.dp),
                                )
                            }
                        } else {
                            HorizontalPager(
                                state = pagerState,
                                modifier = Modifier.fillMaxSize(),
                            ) { page ->
                                RemoteMediaImage(
                                    pcUrl = pcUrl,
                                    relUrl = slides[page].url,
                                    proxyUrl = slides[page].proxyUrl,
                                    token = token,
                                    contentDescription = "${run.asin} slide ${page + 1}",
                                    contentScale = ContentScale.Fit,
                                    modifier = Modifier.fillMaxSize(),
                                )
                            }

                            Surface(
                                color = AureonPrimary.copy(alpha = 0.82f),
                                shape = RoundedCornerShape(50),
                                modifier = Modifier.align(Alignment.TopEnd).padding(10.dp),
                            ) {
                                Text(
                                    text = "${pagerState.currentPage + 1} / ${slides.size}",
                                    color = Color.White,
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp),
                                )
                            }
                        }
                    }

                    if (slides.size > 1 && canPreviewSlides) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.Center,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            repeat(slides.size) { idx ->
                                val active = pagerState.currentPage == idx
                                Box(
                                    modifier = Modifier
                                        .padding(horizontal = 3.dp)
                                        .size(if (active) 8.dp else 6.dp)
                                        .clip(CircleShape)
                                        .background(if (active) AureonSecondary else AureonLine),
                                )
                            }
                        }
                    }

                    // 24/7 Save & Share controls for any device
                    val curSlide = slides.getOrNull(activeSlideIdx.coerceIn(0, (slides.size - 1).coerceAtLeast(0)))
                    if (slides.isNotEmpty()) {
                        Row(
                            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (curSlide != null) {
                                OutlinedButton(
                                    onClick = { vm.downloadMediaItem(curSlide, run.asin) },
                                    border = BorderStroke(1.dp, AureonLine),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                ) { Text("Save Slide ${activeSlideIdx + 1}", fontSize = 12.sp, color = AureonPrimary) }
                            }
                            OutlinedButton(
                                onClick = { vm.downloadAllMedia(slides, run.asin) },
                                border = BorderStroke(1.dp, AureonLine),
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            ) { Text("Download All (${slides.size})", fontSize = 12.sp, color = AureonPrimary) }
                            val shareUrl = curSlide?.downloadUrl ?: curSlide?.driveViewUrl ?: curSlide?.proxyUrl ?: curSlide?.url?.takeIf { it.startsWith("http") }
                            if (!shareUrl.isNullOrBlank()) {
                                OutlinedButton(
                                    onClick = { vm.copyTextToClipboard("Media Link", shareUrl, "24/7 download link copied — works on any device!") },
                                    border = BorderStroke(1.dp, AureonLine),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                ) { Text("Copy 24/7 Link", fontSize = 12.sp, color = AureonSecondary) }
                            }
                            val slideDriveUrl = curSlide?.driveViewUrl
                            if (!slideDriveUrl.isNullOrBlank()) {
                                OutlinedButton(
                                    onClick = { runCatching { uriHandler.openUri(slideDriveUrl) } },
                                    border = BorderStroke(1.dp, AureonLine),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                ) { Text("Open in Drive", fontSize = 12.sp, color = AureonSecondary) }
                            }
                        }
                    }

                    // Optional subtle carousel music selector
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("Audio:", color = AureonMuted, fontSize = 12.sp)
                        listOf("none" to "Silent", "warm_lofi" to "Lo-Fi", "soft_piano" to "Piano", "chill_acoustic" to "Acoustic").forEach { (id, lbl) ->
                            FilterChip(
                                selected = selectedMusic == id,
                                onClick = { selectedMusic = id },
                                label = { Text(lbl, fontSize = 11.5.sp) },
                                colors = FilterChipDefaults.filterChipColors(
                                    selectedContainerColor = AureonSecondarySoft,
                                    selectedLabelColor = AureonSecondary,
                                ),
                            )
                        }
                    }
                } else {
                    val reels = run.reelItems
                    val safeIdx = selectedReelIdx.coerceIn(0, (reels.size - 1).coerceAtLeast(0))
                    val activeReel = reels.getOrNull(safeIdx)
                    var useProxyStream by remember(activeReel?.url) { mutableStateOf(false) }
                    val primaryUrl = remember(pcUrl, activeReel?.url, token) {
                        val u = activeReel?.url
                        val isAbs = u != null && (u.trim().startsWith("http://") || u.trim().startsWith("https://"))
                        if (u != null && (isAbs || pcUrl != null)) StudioClient.resolveMediaUrl(pcUrl, u, token) else null
                    }
                    val proxyStreamUrl = activeReel?.proxyUrl
                    val streamUrl = remember(primaryUrl, proxyStreamUrl, useProxyStream) {
                        if (useProxyStream && !proxyStreamUrl.isNullOrBlank()) proxyStreamUrl else primaryUrl ?: proxyStreamUrl
                    }
                    var videoError by remember(streamUrl) { mutableStateOf<String?>(null) }

                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(340.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(AureonPrimary),
                        contentAlignment = Alignment.Center,
                    ) {
                        if (streamUrl == null) {
                            Text(
                                text = "Preview stream unavailable (sync media to Cloud Gallery or connect to PC).",
                                color = Color.White,
                                fontSize = 12.5.sp,
                                modifier = Modifier.padding(16.dp),
                            )
                        } else if (videoError != null) {
                            Text(
                                text = videoError!!,
                                color = Color.White,
                                fontSize = 12.sp,
                                modifier = Modifier.padding(16.dp),
                            )
                        } else {
                            key(streamUrl) {
                                AndroidView(
                                    modifier = Modifier.fillMaxSize(),
                                    factory = { ctx ->
                                        VideoView(ctx).apply {
                                            val controller = MediaController(ctx)
                                            controller.setAnchorView(this)
                                            setMediaController(controller)
                                            setVideoURI(Uri.parse(streamUrl))
                                            setOnPreparedListener { mp ->
                                                mp.isLooping = true
                                                start()
                                            }
                                            setOnErrorListener { _, _, _ ->
                                                if (!useProxyStream && !proxyStreamUrl.isNullOrBlank() && streamUrl != proxyStreamUrl) {
                                                    useProxyStream = true
                                                } else {
                                                    videoError = "Could not stream video preview — tap Download Reel below to view locally."
                                                }
                                                true
                                            }
                                        }
                                    },
                                    onRelease = { view ->
                                        runCatching { view.stopPlayback() }
                                    },
                                )
                            }
                        }
                    }

                    if (reels.size > 1) {
                        Row(
                            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            reels.forEachIndexed { idx, _ ->
                                FilterChip(
                                    selected = safeIdx == idx,
                                    onClick = { selectedReelIdx = idx },
                                    label = { Text("Reel ${idx + 1}", fontSize = 12.sp) },
                                    colors = FilterChipDefaults.filterChipColors(
                                        selectedContainerColor = AureonSecondarySoft,
                                        selectedLabelColor = AureonSecondary,
                                    ),
                                )
                            }
                        }
                    }

                    if (activeReel != null) {
                        Row(
                            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            OutlinedButton(
                                onClick = { vm.downloadMediaItem(activeReel, run.asin) },
                                border = BorderStroke(1.dp, AureonLine),
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            ) { Text("Download Reel ${safeIdx + 1}", fontSize = 12.sp, color = AureonPrimary) }
                            if (reels.size > 1) {
                                OutlinedButton(
                                    onClick = { vm.downloadAllMedia(reels, run.asin) },
                                    border = BorderStroke(1.dp, AureonLine),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                ) { Text("Download All (${reels.size})", fontSize = 12.sp, color = AureonPrimary) }
                            }
                            val shareUrl = activeReel.downloadUrl ?: activeReel.driveViewUrl ?: activeReel.proxyUrl ?: activeReel.url.takeIf { it.startsWith("http") }
                            if (!shareUrl.isNullOrBlank()) {
                                OutlinedButton(
                                    onClick = { vm.copyTextToClipboard("Reel Link", shareUrl, "24/7 download link copied — works on any device!") },
                                    border = BorderStroke(1.dp, AureonLine),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                ) { Text("Copy 24/7 Link", fontSize = 12.sp, color = AureonSecondary) }
                            }
                            val reelDriveUrl = activeReel.driveViewUrl
                            if (!reelDriveUrl.isNullOrBlank()) {
                                OutlinedButton(
                                    onClick = { runCatching { uriHandler.openUri(reelDriveUrl) } },
                                    border = BorderStroke(1.dp, AureonLine),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                ) { Text("Open in Drive", fontSize = 12.sp, color = AureonSecondary) }
                            }
                        }
                    }
                }

                // Optional custom caption override toggle
                Text(
                    text = if (showOptionalCaption) "Hide custom caption (auto-writes if empty)" else "Customize caption (optional — auto-written by default)",
                    color = AureonSecondary,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier.clickable { showOptionalCaption = !showOptionalCaption },
                )

                if (showOptionalCaption) {
                    OutlinedTextField(
                        value = customCaption,
                        onValueChange = { vm.updateCaptionForRun(run.runId, it) },
                        label = { Text("Custom Caption (leave blank to auto-write)") },
                        modifier = Modifier.fillMaxWidth(),
                        minLines = 2,
                        maxLines = 4,
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedBorderColor = AureonSecondary,
                            unfocusedBorderColor = AureonLine,
                        ),
                    )
                }

                // 1 Main Action Button: Auto-writes caption & asks which IG account before posting
                Button(
                    onClick = { showAccountChooser = true },
                    enabled = ui.overview.canOperateStudio && ui.busyAction == null,
                    colors = ButtonDefaults.buttonColors(containerColor = AureonPrimary, contentColor = Color.White),
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth().height(48.dp),
                ) {
                    Text(
                        text = if (isReel) "Write Caption & Post Reel" else "Write Caption & Post Carousel",
                        fontWeight = FontWeight.SemiBold,
                        fontSize = 14.sp,
                    )
                }
            }
        }
    }

    if (showAccountChooser) {
        val uriHandler = LocalUriHandler.current
        val sameAsinPublished = remember(run.asin, ui.overview.runs) {
            ui.overview.runs
                .filter { it.asin.equals(run.asin, ignoreCase = true) }
                .flatMap { it.publishedEntries }
                .firstOrNull()
        }
        val lockedIgUserId = run.assignedIgUserId ?: sameAsinPublished?.igUserId
        val lockedUsername = run.assignedUsername ?: sameAsinPublished?.username
        InstagramAccountPickerDialog(
            accounts = ui.overview.igAccounts,
            fallbackUsername = ui.overview.igUsername,
            fallbackIgUserId = ui.overview.igUserId,
            lockedIgUserId = lockedIgUserId,
            lockedUsername = lockedUsername,
            oauthAvailable = ui.overview.igOAuth.instagramReady || ui.overview.igOAuth.facebookReady,
            onConfirm = { pickedId, pickedUsername ->
                showAccountChooser = false
                val targetRun = if (isReel && run.reelItems.isNotEmpty()) {
                    val safe = selectedReelIdx.coerceIn(0, run.reelItems.size - 1)
                    run.copy(reelItems = listOf(run.reelItems[safe]))
                } else {
                    run
                }
                vm.publishFromGallery(
                    run = targetRun,
                    mode = section.mode,
                    targetIgUserId = pickedId,
                    targetUsername = pickedUsername,
                    musicPresetId = if (isReel) "none" else selectedMusic,
                    customCaption = customCaption.ifBlank { null },
                )
                onDismiss()
            },
            onLoginWithInstagram = {
                showAccountChooser = false
                val provider = if (ui.overview.igOAuth.instagramReady) "instagram" else "facebook"
                vm.startInstagramLogin(provider) { url -> runCatching { uriHandler.openUri(url) } }
            },
            onOpenSettings = {
                showAccountChooser = false
                onOpenSettings()
            },
            onDismiss = { showAccountChooser = false },
        )
    }
}

@Composable
private fun InstagramAccountPickerDialog(
    accounts: List<IgAccountItem>,
    fallbackUsername: String?,
    fallbackIgUserId: String?,
    lockedIgUserId: String?,
    lockedUsername: String?,
    oauthAvailable: Boolean,
    onConfirm: (igUserId: String?, username: String?) -> Unit,
    onLoginWithInstagram: () -> Unit,
    onOpenSettings: () -> Unit,
    onDismiss: () -> Unit,
) {
    val effectiveAccounts = remember(accounts, fallbackUsername, fallbackIgUserId) {
        if (accounts.isNotEmpty()) accounts
        else if (!fallbackUsername.isNullOrBlank()) {
            listOf(IgAccountItem(fallbackIgUserId.orEmpty(), fallbackUsername, "instagram", true))
        } else {
            emptyList()
        }
    }
    val hasPageLock = !lockedIgUserId.isNullOrBlank() || !lockedUsername.isNullOrBlank()
    fun matchesLock(acc: IgAccountItem): Boolean {
        if (!hasPageLock) return true
        if (!lockedIgUserId.isNullOrBlank() && acc.igUserId.isNotBlank()) return acc.igUserId == lockedIgUserId
        if (!lockedUsername.isNullOrBlank()) return acc.username.equals(lockedUsername, ignoreCase = true)
        return true
    }

    var selectedId by remember(effectiveAccounts, lockedIgUserId, lockedUsername) {
        val lockMatch = effectiveAccounts.firstOrNull { matchesLock(it) }
        mutableStateOf(
            lockMatch?.igUserId
                ?: effectiveAccounts.firstOrNull { it.active }?.igUserId
                ?: effectiveAccounts.firstOrNull()?.igUserId,
        )
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = AureonSurface,
        titleContentColor = AureonText,
        textContentColor = AureonText,
        title = {
            Text(
                text = if (hasPageLock) "Assigned Page · @${lockedUsername ?: lockedIgUserId}" else "Choose Instagram Account",
                fontWeight = FontWeight.SemiBold,
                fontSize = 17.sp,
            )
        },
        text = {
            if (effectiveAccounts.isEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "No Instagram accounts connected yet. Sign in with Instagram directly or manage accounts in Settings.",
                        color = AureonMuted,
                        fontSize = 13.sp,
                    )
                    if (oauthAvailable) {
                        Button(
                            onClick = onLoginWithInstagram,
                            colors = ButtonDefaults.buttonColors(containerColor = AureonSecondary, contentColor = Color.White),
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text("Login with Instagram") }
                    }
                    TextButton(onClick = onOpenSettings) {
                        Text("Open Settings", color = AureonSecondary, fontWeight = FontWeight.SemiBold)
                    }
                }
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = if (hasPageLock) {
                            "1 product = 1 page enforced: this product is branded & locked for @${lockedUsername ?: lockedIgUserId}."
                        } else {
                            "Select which Instagram account will receive this post with auto-generated DM-link caption:"
                        },
                        color = AureonMuted,
                        fontSize = 12.5.sp,
                    )
                    effectiveAccounts.forEach { acc ->
                        val allowed = matchesLock(acc)
                        val isSelected = acc.igUserId == selectedId && allowed
                        Surface(
                            color = when {
                                isSelected -> AureonSecondarySoft
                                !allowed -> AureonSurfaceAlt.copy(alpha = 0.6f)
                                else -> AureonBg
                            },
                            shape = RoundedCornerShape(12.dp),
                            border = BorderStroke(1.dp, if (isSelected) AureonSecondary else AureonLine),
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(enabled = allowed) { selectedId = acc.igUserId },
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Column {
                                    Text(
                                        text = "@${acc.username}",
                                        color = when {
                                            !allowed -> AureonMuted
                                            isSelected -> AureonSecondary
                                            else -> AureonText
                                        },
                                        fontWeight = FontWeight.SemiBold,
                                        fontSize = 14.sp,
                                    )
                                    Text(
                                        text = when {
                                            !allowed -> "Locked to @${lockedUsername ?: lockedIgUserId}"
                                            acc.active -> "Default account · ${acc.loginType}"
                                            else -> acc.loginType
                                        },
                                        color = AureonMuted,
                                        fontSize = 11.sp,
                                    )
                                }
                                if (isSelected) {
                                    Icon(AppIcons.Check, contentDescription = "Selected", tint = AureonSecondary, modifier = Modifier.size(18.dp))
                                }
                            }
                        }
                    }
                    TextButton(
                        onClick = if (oauthAvailable) onLoginWithInstagram else onOpenSettings,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("+ Connect Another Instagram Account", color = AureonSecondary, fontSize = 12.5.sp)
                    }
                }
            }
        },
        confirmButton = {
            if (effectiveAccounts.isNotEmpty()) {
                val chosen = effectiveAccounts.firstOrNull { it.igUserId == selectedId && matchesLock(it) }
                    ?: effectiveAccounts.firstOrNull { matchesLock(it) }
                if (chosen != null) {
                    Button(
                        onClick = { onConfirm(chosen.igUserId.ifBlank { null }, chosen.username) },
                        colors = ButtonDefaults.buttonColors(containerColor = AureonPrimary, contentColor = Color.White),
                    ) { Text("Post to @${chosen.username}") }
                }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("Cancel", color = AureonMuted)
            }
        },
    )
}
