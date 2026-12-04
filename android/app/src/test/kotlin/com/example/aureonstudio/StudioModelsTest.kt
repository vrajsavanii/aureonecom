package com.example.aureonstudio

import com.example.aureonstudio.data.AppVersionInfo
import com.example.aureonstudio.data.CloudHealthSummary
import com.example.aureonstudio.data.ConfigStore
import com.example.aureonstudio.data.ConnConfig
import com.example.aureonstudio.data.GDriveStatusInfo
import com.example.aureonstudio.data.IgOAuthAvailability
import com.example.aureonstudio.data.JobItem
import com.example.aureonstudio.data.LocalChatStore
import com.example.aureonstudio.data.MediaFileItem
import com.example.aureonstudio.data.RouteMode
import com.example.aureonstudio.data.StudioClient
import com.example.aureonstudio.data.TimingStatsSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class StudioModelsTest {
    @Test
    fun defaultConfigPointsToCloudflareWorker() {
        val cfg = ConnConfig()
        assertEquals("https://aureon-autodm.aureonecom.workers.dev", cfg.cloudUrl)
        assertEquals("", cfg.token)
        assertEquals("Wi-Fi Direct", RouteMode.DIRECT_LAN.label)
        assertEquals("Cloudflare Tunnel", RouteMode.DIRECT_TUNNEL.label)
    }

    @Test
    fun resolvesPoolCountsFromSnapshotAndLegacyShape() {
        assertEquals(Triple(3, 5, 2), StudioClient.resolvePoolCounts(readyCount = 3, total = 5, usedCount = 2))
        assertEquals(
            Triple(4, 6, 1),
            StudioClient.resolvePoolCounts(
                readyCount = 1,
                total = 2,
                usedCount = 0,
                legacyAvailable = 4,
                legacyTotal = 6,
                legacyUsed = 1,
            ),
        )
        assertEquals(Triple(0, 0, 0), StudioClient.resolvePoolCounts(null, null, null))
    }

    @Test
    fun derivesChatThreadTitlesCleanly() {
        assertEquals("generate B0HS9XKTQT", LocalChatStore.deriveTitle("  generate   B0HS9XKTQT "))
        assertEquals("Generate and post reel for B0HS…", LocalChatStore.deriveTitle("Generate and post reel for B0HS9XKTQT onto @aurnecom"))
    }

    @Test
    fun appVersionInfoTracksUpgradeCheck() {
        val v = AppVersionInfo(versionCode = 3, versionName = "3.0", notes = "New features", apkUrl = StudioClient.GITHUB_APK_URL)
        assertTrue(v.versionCode > 2)
        assertNull(StudioClient.parseAppVersion(null, "test"))
    }

    @Test
    fun resolvesAbsoluteAndRelativeMediaUrlsCorrectly() {
        assertEquals("Cloud Mode · No PC", RouteMode.CLOUD_STUDIO.label)
        assertEquals(
            "https://files.catbox.moe/sample123.jpg",
            StudioClient.resolveMediaUrl(null, "https://files.catbox.moe/sample123.jpg", "secret-token"),
        )
        assertEquals(
            "https://pc.example.com/api/media?p=abc",
            StudioClient.resolveMediaUrl("https://pc.example.com/", "/api/media?p=abc", null),
        )
        assertEquals("abc123", ConfigStore.sanitizeToken("  Bearer \"abc123\" \n"))
        val baseCfg = ConnConfig()
        val parsedTokenOnly = ConfigStore.parsePairingConfig("  Bearer abcdef1234567890 ", baseCfg)
        assertEquals("abcdef1234567890", parsedTokenOnly.token)
        assertEquals(ConnConfig.DEFAULT_CLOUD_URL, parsedTokenOnly.cloudUrl)
        val oauth = IgOAuthAvailability()
        assertEquals("${ConnConfig.DEFAULT_CLOUD_URL}/auth/instagram/callback", oauth.redirectUri)
    }

    @Test
    fun formatsHistoricalTimingLinesAndResolves247DownloadUrls() {
        assertEquals("04:30", StudioClient.formatDurationMs(270_000L))
        assertEquals("1h 05m", StudioClient.formatDurationMs(3_900_000L))
        assertEquals(
            "Elapsed 01:30 · ~03:00 left (Avg of 4: 04:30)",
            StudioClient.buildJobTimingLine("running", 90_000L, 270_000L, 4, hasStart = true),
        )
        assertEquals(
            "Elapsed 05:10 · Finishing (Est.: 05:00)",
            StudioClient.buildJobTimingLine("running", 310_000L, 300_000L, 0, hasStart = true),
        )
        assertEquals(
            "Completed in 04:12",
            StudioClient.buildJobTimingLine("done", 252_000L, 270_000L, 4, hasStart = true),
        )

        val stats = TimingStatsSummary(sampleCount = 4, avgDurationMs = 265_000L, cloudSampleCount = 2, cloudAvgMs = 270_000L)
        val gd = GDriveStatusInfo(connected = true, mode = "apps_script", hasScriptUrl = true)
        assertTrue(gd.connected)
        assertEquals(270_000L, stats.cloudAvgMs)

        val job = JobItem(
            id = "gh_1",
            asin = "B0HTF5JQ2C",
            phase = "running",
            note = "Generating",
            fileCount = 0,
            accountLabel = "Cloud Runner",
            error = null,
            estimatedTotalMs = 270_000L,
            estimateSource = "records",
            estimateSamples = 4,
            ghRunUrl = "https://github.com/vrajsavanii/aureonecom/actions/runs/1",
        )
        assertEquals(4, job.estimateSamples)

        val itemWithDl = MediaFileItem(
            name = "reels/01.mp4",
            label = "01.mp4",
            url = "/api/media?p=rel",
            size = 100L,
            kind = "video",
            proxyUrl = "https://aureon-autodm.aureonecom.workers.dev/media/proxy?u=a",
            downloadUrl = "https://aureon-autodm.aureonecom.workers.dev/media/proxy?u=a&dl=1",
            driveViewUrl = "https://drive.google.com/file/d/d1/view",
        )
        assertEquals(
            "https://aureon-autodm.aureonecom.workers.dev/media/proxy?u=a&dl=1",
            StudioClient.resolveShareOrDownloadUrl(itemWithDl),
        )
    }
}
