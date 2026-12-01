package com.example.aureonstudio

import com.example.aureonstudio.data.ConnConfig
import com.example.aureonstudio.data.RouteMode
import com.example.aureonstudio.data.StudioClient
import org.junit.Assert.assertEquals
import org.junit.Test

class StudioModelsTest {
    @Test
    fun defaultConfigPointsToCloudflareWorker() {
        val cfg = ConnConfig()
        assertEquals("https://aureon-autodm.aureonecom.workers.dev", cfg.cloudUrl)
        assertEquals("", cfg.token)
        assertEquals("PC Direct (Wi-Fi)", RouteMode.DIRECT_LAN.label)
        assertEquals("PC Tunnel (Cloudflare)", RouteMode.DIRECT_TUNNEL.label)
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
}
