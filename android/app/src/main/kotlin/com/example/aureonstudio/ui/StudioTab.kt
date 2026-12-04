package com.example.aureonstudio.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.aureonstudio.data.JobItem
import com.example.aureonstudio.data.PublishJobItem
import com.example.aureonstudio.data.StudioClient
import com.example.aureonstudio.ui.main.AppUiState
import com.example.aureonstudio.ui.main.MainViewModel
import com.example.aureonstudio.ui.theme.*
import kotlinx.coroutines.delay
import java.time.Instant

@Composable
fun StudioTab(ui: AppUiState, vm: MainViewModel) {
    var asinText by remember { mutableStateOf("") }
    var country by remember { mutableStateOf("IN") }
    var concurrency by remember { mutableStateOf(3) }
    var promptText by remember { mutableStateOf("") }

    val runningJobs = ui.overview.jobs.filter { it.phase == "running" || it.phase == "queued" }
    val finishedJobs = ui.overview.jobs.filter { it.phase == "done" || it.phase == "error" }
    val activePublish = ui.overview.publishJobs.filter { it.phase == "running" || it.phase == "queued" }

    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(runningJobs.isNotEmpty()) {
        while (runningJobs.isNotEmpty()) {
            nowMs = System.currentTimeMillis()
            delay(1_000L)
        }
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        item {
            ProCard {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("Live Studio Generator", color = AureonText, fontWeight = FontWeight.SemiBold, fontSize = 15.5.sp)
                    StatusPill(
                        text = "${ui.overview.poolAvailable}/${ui.overview.poolTotal} Ready",
                        highlighted = ui.overview.poolAvailable > 0,
                    )
                }

                OutlinedTextField(
                    value = asinText,
                    onValueChange = { asinText = it },
                    label = { Text("Amazon ASIN(s)") },
                    placeholder = { Text("B0HS9XKTQT, B0HN1X7HLV") },
                    modifier = Modifier.fillMaxWidth(),
                    minLines = 2,
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedBorderColor = AureonSecondary,
                        unfocusedBorderColor = AureonLine,
                    ),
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
                            label = { Text(code, fontSize = 12.sp) },
                            colors = FilterChipDefaults.filterChipColors(
                                selectedContainerColor = AureonSecondarySoft,
                                selectedLabelColor = AureonSecondary,
                            ),
                        )
                    }
                    Spacer(Modifier.width(8.dp))
                    Text("Workers:", color = AureonMuted, fontSize = 12.sp)
                    listOf(1, 3, 5).forEach { w ->
                        FilterChip(
                            selected = concurrency == w,
                            onClick = { concurrency = w },
                            label = { Text("$w", fontSize = 12.sp) },
                            colors = FilterChipDefaults.filterChipColors(
                                selectedContainerColor = AureonPrimary,
                                selectedLabelColor = Color.White,
                            ),
                        )
                    }
                }

                OutlinedTextField(
                    value = promptText,
                    onValueChange = { promptText = it },
                    label = { Text("Optional focus note") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedBorderColor = AureonSecondary,
                        unfocusedBorderColor = AureonLine,
                    ),
                )

                Button(
                    onClick = {
                        vm.generateAsins(asinText, country, promptText, concurrency)
                        asinText = ""
                    },
                    enabled = ui.overview.canOperateStudio && ui.busyAction == null,
                    colors = ButtonDefaults.buttonColors(containerColor = AureonPrimary, contentColor = Color.White),
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.fillMaxWidth().height(46.dp),
                ) {
                    Text(
                        when {
                            ui.overview.pcOnline -> "Start Real-Time Generation"
                            ui.overview.cloudStudioEnabled -> "Start Cloud Generation (No PC)"
                            else -> "Offline — Connect Cloudflare in Settings"
                        },
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }
        }

        if (activePublish.isNotEmpty()) {
            item {
                Text("Instagram Publishing Live (${activePublish.size})", color = AureonText, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
            }
            items(activePublish, key = { it.id }) { pub ->
                PublishJobCard(pub)
            }
        }

        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = if (runningJobs.isNotEmpty()) "Generating Live (${runningJobs.size})" else "Generation Monitor",
                    color = AureonText,
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 14.sp,
                )
                val avgMs = ui.overview.timingStats.cloudAvgMs ?: ui.overview.timingStats.avgDurationMs
                val samples = ui.overview.timingStats.sampleCount
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (samples > 0 && avgMs != null) {
                        StatusPill(text = "Avg ${StudioClient.formatDurationMs(avgMs)} ($samples)")
                    }
                    if (runningJobs.isNotEmpty()) {
                        StatusPill(text = "In Progress", highlighted = true)
                    }
                }
            }
        }

        if (ui.overview.jobs.isEmpty()) {
            item {
                ProCard {
                    Text("No active generation right now", color = AureonText, fontWeight = FontWeight.Medium)
                    Text(
                        "Start a job above or ask Assistant on Home. Live Pixii workflow steps and recorded timings appear here.",
                        color = AureonMuted,
                        fontSize = 12.5.sp,
                    )
                }
            }
        } else {
            items(runningJobs, key = { it.id }) { job ->
                LiveJobCard(job = job, nowMs = nowMs)
            }
            items(finishedJobs.take(10), key = { it.id }) { job ->
                LiveJobCard(job = job, nowMs = nowMs)
            }
        }
    }
}

private fun parseIsoMs(iso: String?): Long? {
    if (iso.isNullOrBlank()) return null
    return runCatching { Instant.parse(iso).toEpochMilli() }.getOrNull()
}

@Composable
private fun LiveJobCard(job: JobItem, nowMs: Long) {
    val uriHandler = LocalUriHandler.current
    val isLive = job.phase == "running" || job.phase == "queued"
    val totalSteps = job.steps.size.coerceAtLeast(1)
    val doneSteps = job.steps.count { it.state == "done" }
    val activeBonus = if (job.steps.any { it.state == "active" }) 0.45f else 0f
    val startMs = parseIsoMs(job.startedAt)
    val endMs = parseIsoMs(job.finishedAt)
    val elapsedMs = if (startMs != null) {
        val refEnd = if (!isLive && endMs != null) endMs else nowMs
        (refEnd - startMs).coerceAtLeast(0L)
    } else {
        job.durationMs ?: 0L
    }
    val estTotalMs = (job.estimatedTotalMs ?: if (job.id.startsWith("gh_")) 300_000L else 240_000L).coerceAtLeast(30_000L)
    val isColdBoot = job.phase == "queued" || (isLive && doneSteps == 0 && (job.steps.firstOrNull()?.state == "active" || job.steps.isEmpty()))

    val timeFraction = if (estTotalMs > 0L) (elapsedMs.toFloat() / estTotalMs.toFloat()).coerceIn(0.05f, 0.94f) else 0.1f
    val stepFraction = ((doneSteps + activeBonus) / totalSteps).coerceIn(0.05f, 0.95f)
    val progressFraction = when (job.phase) {
        "done" -> 1f
        "error" -> stepFraction.coerceAtLeast(0.12f)
        else -> ((stepFraction * 0.65f) + (timeFraction * 0.35f)).coerceIn(0.08f, 0.96f)
    }
    val pctInt = (progressFraction * 100).toInt().coerceIn(0, 100)

    val timingLine = StudioClient.buildJobTimingLine(
        phase = job.phase,
        elapsedMs = elapsedMs,
        estTotalMs = estTotalMs,
        estimateSamples = job.estimateSamples,
        hasStart = startMs != null,
    )

    ProCard {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(job.asin, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold, fontSize = 15.sp, color = AureonText)
                if (!job.accountLabel.isNullOrBlank()) {
                    Text(job.accountLabel, color = AureonMuted, fontSize = 11.5.sp)
                }
            }
            StatusPill(
                text = when {
                    isColdBoot -> "Starting · ${StudioClient.formatDurationMs(elapsedMs)}"
                    job.phase == "running" -> "In Progress · $pctInt%"
                    job.phase == "done" -> "Done · ${job.fileCount}"
                    else -> "Attention"
                },
                highlighted = isLive,
                darkFilled = job.phase == "error",
            )
        }

        if (isColdBoot) {
            LinearProgressIndicator(
                color = AureonSecondary,
                trackColor = AureonSurfaceAlt,
                modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)),
            )
        } else {
            LinearProgressIndicator(
                progress = { progressFraction },
                color = if (job.phase == "error") AureonPrimary else AureonSecondary,
                trackColor = AureonSurfaceAlt,
                modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)),
            )
        }

        if (timingLine != null) {
            Text(
                text = timingLine,
                color = if (isLive) AureonPrimary else AureonMuted,
                fontSize = 11.5.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = if (isLive) FontWeight.Medium else FontWeight.Normal,
            )
        }

        Text(
            text = job.error ?: job.note.ifBlank { "Starting cloud worker…" },
            color = if (job.phase == "error") AureonPrimary else AureonMuted,
            fontSize = 12.5.sp,
            fontWeight = if (isLive) FontWeight.Medium else FontWeight.Normal,
        )

        if (job.steps.isNotEmpty() && isLive) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(top = 4.dp)) {
                job.steps.forEach { step ->
                    val isDone = step.state == "done"
                    val isActive = step.state == "active"
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (isActive) {
                            CircularProgressIndicator(
                                strokeWidth = 1.8.dp,
                                color = AureonSecondary,
                                modifier = Modifier.size(11.dp),
                            )
                        } else {
                            Box(
                                modifier = Modifier
                                    .size(9.dp)
                                    .clip(CircleShape)
                                    .background(if (isDone) AureonPrimary else AureonLine),
                            )
                        }
                        Text(
                            text = step.label,
                            color = when {
                                isActive -> AureonSecondary
                                isDone -> AureonText
                                else -> AureonMuted
                            },
                            fontSize = 12.sp,
                            fontWeight = if (isActive) FontWeight.SemiBold else FontWeight.Normal,
                        )
                    }
                }
            }
        }

        if (!job.ghRunUrl.isNullOrBlank()) {
            TextButton(
                onClick = { runCatching { uriHandler.openUri(job.ghRunUrl) } },
                contentPadding = PaddingValues(0.dp),
                modifier = Modifier.height(28.dp),
            ) {
                Text("View Cloud Runner Logs ->", color = AureonSecondary, fontSize = 12.sp, fontWeight = FontWeight.Medium)
            }
        }
    }
}

@Composable
private fun PublishJobCard(pub: PublishJobItem) {
    Surface(
        color = AureonSecondarySoft,
        shape = RoundedCornerShape(14.dp),
        border = BorderStroke(1.dp, AureonSecondary.copy(alpha = 0.25f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text(
                    "${pub.asin} · ${pub.mode.uppercase()}${pub.username?.let { " → @$it" } ?: ""}",
                    color = AureonPrimary,
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 13.5.sp,
                )
                StatusPill(text = pub.phase, highlighted = true)
            }
            LinearProgressIndicator(
                color = AureonSecondary,
                trackColor = Color.White,
                modifier = Modifier.fillMaxWidth().height(5.dp).clip(RoundedCornerShape(3.dp)),
            )
            Text(pub.stage, color = AureonSecondary, fontSize = 12.sp, fontWeight = FontWeight.Medium)
        }
    }
}
