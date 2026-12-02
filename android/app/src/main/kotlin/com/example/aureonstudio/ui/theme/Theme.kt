package com.example.aureonstudio.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val AureonLightScheme = lightColorScheme(
    primary = AureonPrimary,
    onPrimary = Color.White,
    primaryContainer = AureonPrimarySoft,
    onPrimaryContainer = AureonPrimary,
    secondary = AureonSecondary,
    onSecondary = Color.White,
    secondaryContainer = AureonSecondarySoft,
    onSecondaryContainer = AureonSecondary,
    tertiary = AureonSecondary,
    onTertiary = Color.White,
    background = AureonBg,
    onBackground = AureonText,
    surface = AureonSurface,
    onSurface = AureonText,
    surfaceVariant = AureonSurfaceAlt,
    onSurfaceVariant = AureonMuted,
    outline = AureonLine,
    outlineVariant = AureonLine,
    error = AureonPrimary,
    onError = Color.White,
    errorContainer = AureonPrimarySoft,
    onErrorContainer = AureonPrimary,
)

@Composable
fun AureonStudioTheme(
    @Suppress("UNUSED_PARAMETER") darkTheme: Boolean = false,
    @Suppress("UNUSED_PARAMETER") dynamicColor: Boolean = false,
    content: @Composable () -> Unit,
) {
    MaterialTheme(
        colorScheme = AureonLightScheme,
        typography = Typography,
        content = content,
    )
}
