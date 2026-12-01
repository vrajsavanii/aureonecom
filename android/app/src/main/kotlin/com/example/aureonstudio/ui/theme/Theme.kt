package com.example.aureonstudio.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable

private val AureonDarkScheme = darkColorScheme(
    primary = AureonAccent,
    onPrimary = AureonText,
    primaryContainer = AureonAccentContainer,
    onPrimaryContainer = AureonText,
    secondary = AureonGreen,
    onSecondary = AureonBg,
    background = AureonBg,
    onBackground = AureonText,
    surface = AureonSurface,
    onSurface = AureonText,
    surfaceVariant = AureonSurface2,
    onSurfaceVariant = AureonMuted,
    outline = AureonLine,
    error = AureonRed,
    onError = AureonText,
)

@Composable
fun AureonStudioTheme(
    @Suppress("UNUSED_PARAMETER") darkTheme: Boolean = true,
    @Suppress("UNUSED_PARAMETER") dynamicColor: Boolean = false,
    content: @Composable () -> Unit,
) {
    MaterialTheme(
        colorScheme = AureonDarkScheme,
        typography = Typography,
        content = content,
    )
}
