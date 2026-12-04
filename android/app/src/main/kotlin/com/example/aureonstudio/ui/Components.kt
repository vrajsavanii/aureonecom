package com.example.aureonstudio.ui

import android.graphics.Bitmap
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.aureonstudio.data.MediaLoader
import com.example.aureonstudio.data.StudioClient
import com.example.aureonstudio.ui.theme.*

object AppIcons {
    val Home: ImageVector by lazy {
        vectorIcon("Home") {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 1.9f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(3f, 10.5f)
                lineTo(12f, 3f)
                lineTo(21f, 10.5f)
                moveTo(5.5f, 9.5f)
                verticalLineTo(20f)
                horizontalLineTo(10f)
                verticalLineTo(14.5f)
                horizontalLineTo(14f)
                verticalLineTo(20f)
                horizontalLineTo(18.5f)
                verticalLineTo(9.5f)
            }
        }
    }

    val Studio: ImageVector by lazy {
        vectorIcon("Studio") {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 1.9f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(13f, 2.5f)
                lineTo(4.5f, 13.5f)
                horizontalLineTo(12f)
                lineTo(11f, 21.5f)
                lineTo(19.5f, 10.5f)
                horizontalLineTo(12f)
                close()
            }
        }
    }

    val Gallery: ImageVector by lazy {
        vectorIcon("Gallery") {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 1.9f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(4f, 4f); horizontalLineTo(10.5f); verticalLineTo(10.5f); horizontalLineTo(4f); close()
                moveTo(13.5f, 4f); horizontalLineTo(20f); verticalLineTo(10.5f); horizontalLineTo(13.5f); close()
                moveTo(4f, 13.5f); horizontalLineTo(10.5f); verticalLineTo(20f); horizontalLineTo(4f); close()
                moveTo(13.5f, 13.5f); horizontalLineTo(20f); verticalLineTo(20f); horizontalLineTo(13.5f); close()
            }
        }
    }

    val Settings: ImageVector by lazy {
        vectorIcon("Settings") {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 1.9f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(4f, 7f); horizontalLineTo(20f)
                moveTo(4f, 12f); horizontalLineTo(20f)
                moveTo(4f, 17f); horizontalLineTo(20f)
                moveTo(8.5f, 5f); verticalLineTo(9f)
                moveTo(15.5f, 10f); verticalLineTo(14f)
                moveTo(10.5f, 15f); verticalLineTo(19f)
            }
        }
    }

    val Menu: ImageVector by lazy {
        vectorIcon("Menu") {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 2f, strokeLineCap = StrokeCap.Round) {
                moveTo(4f, 6.5f); horizontalLineTo(20f)
                moveTo(4f, 12f); horizontalLineTo(16f)
                moveTo(4f, 17.5f); horizontalLineTo(20f)
            }
        }
    }

    val Plus: ImageVector by lazy {
        vectorIcon("Plus") {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 2f, strokeLineCap = StrokeCap.Round) {
                moveTo(12f, 5f); verticalLineTo(19f)
                moveTo(5f, 12f); horizontalLineTo(19f)
            }
        }
    }

    val Send: ImageVector by lazy {
        vectorIcon("Send") {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 2.1f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(12f, 19f); verticalLineTo(5.5f)
                moveTo(6.5f, 10.5f); lineTo(12f, 5f); lineTo(17.5f, 10.5f)
            }
        }
    }

    val Refresh: ImageVector by lazy {
        vectorIcon("Refresh") {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 1.9f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(20f, 12f); arcTo(8f, 8f, 0f, isMoreThanHalf = true, isPositiveArc = true, 17.6f, 6.3f)
                moveTo(20f, 4f); verticalLineTo(8.5f); horizontalLineTo(15.5f)
            }
        }
    }

    val Close: ImageVector by lazy {
        vectorIcon("Close") {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 2f, strokeLineCap = StrokeCap.Round) {
                moveTo(6f, 6f); lineTo(18f, 18f)
                moveTo(18f, 6f); lineTo(6f, 18f)
            }
        }
    }

    val ChevronRight: ImageVector by lazy {
        vectorIcon("ChevronRight") {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 2f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(9.5f, 6.5f); lineTo(15f, 12f); lineTo(9.5f, 17.5f)
            }
        }
    }

    val Check: ImageVector by lazy {
        vectorIcon("Check") {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 2.2f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(5.5f, 12.5f); lineTo(10f, 17f); lineTo(18.5f, 7.5f)
            }
        }
    }

    val Play: ImageVector by lazy {
        vectorIcon("Play") {
            path(fill = SolidColor(Color.Black)) {
                moveTo(8.5f, 6.5f)
                lineTo(18.5f, 12f)
                lineTo(8.5f, 17.5f)
                close()
            }
        }
    }

    val Trash: ImageVector by lazy {
        vectorIcon("Trash") {
            path(stroke = SolidColor(Color.Black), strokeLineWidth = 1.8f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round) {
                moveTo(4f, 7f); horizontalLineTo(20f)
                moveTo(9.5f, 4.5f); horizontalLineTo(14.5f)
                moveTo(7f, 7f); verticalLineTo(19.5f); horizontalLineTo(17f); verticalLineTo(7f)
            }
        }
    }
}

private inline fun vectorIcon(name: String, block: ImageVector.Builder.() -> Unit): ImageVector =
    ImageVector.Builder(
        name = name,
        defaultWidth = 24.dp,
        defaultHeight = 24.dp,
        viewportWidth = 24f,
        viewportHeight = 24f,
    ).apply(block).build()

@Composable
fun ProCard(
    modifier: Modifier = Modifier,
    padding: Dp = 14.dp,
    onClick: (() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val m = if (onClick != null) modifier.fillMaxWidth().clickable { onClick() } else modifier.fillMaxWidth()
    Surface(
        color = AureonSurface,
        shape = RoundedCornerShape(14.dp),
        border = BorderStroke(1.dp, AureonLine),
        modifier = m,
    ) {
        Column(
            modifier = Modifier.padding(padding),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            content = content,
        )
    }
}

@Composable
fun StatusPill(
    text: String,
    highlighted: Boolean = false,
    darkFilled: Boolean = false,
) {
    val bg = when {
        darkFilled -> AureonPrimary
        highlighted -> AureonSecondarySoft
        else -> AureonPrimarySoft
    }
    val fg = when {
        darkFilled -> Color.White
        highlighted -> AureonSecondary
        else -> AureonPrimary
    }
    Surface(
        color = bg,
        shape = RoundedCornerShape(50),
    ) {
        Text(
            text = text,
            color = fg,
            fontSize = 11.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp),
        )
    }
}

@Composable
fun RemoteMediaImage(
    pcUrl: String?,
    relUrl: String?,
    token: String,
    contentDescription: String,
    modifier: Modifier = Modifier,
    contentScale: ContentScale = ContentScale.Crop,
    proxyUrl: String? = null,
    fallback: @Composable BoxScope.() -> Unit = {},
) {
    val isAbsolute = !relUrl.isNullOrBlank() && (relUrl.trim().startsWith("http://") || relUrl.trim().startsWith("https://"))
    val canFetch = (!relUrl.isNullOrBlank() && (isAbsolute || !pcUrl.isNullOrBlank())) || !proxyUrl.isNullOrBlank()
    var bitmap by remember(pcUrl, relUrl, proxyUrl, token) {
        mutableStateOf<Bitmap?>(
            if (canFetch && !relUrl.isNullOrBlank()) {
                MediaLoader.cachedBitmap(StudioClient.resolveMediaUrl(pcUrl, relUrl, token = null))
                    ?: proxyUrl?.let { MediaLoader.cachedBitmap(it) }
            } else {
                null
            },
        )
    }

    LaunchedEffect(pcUrl, relUrl, proxyUrl, token) {
        if (bitmap == null && canFetch && !relUrl.isNullOrBlank()) {
            bitmap = MediaLoader.loadBitmap(pcUrl, relUrl, token, proxyUrl)
        }
    }

    Box(modifier = modifier.background(AureonSurfaceAlt), contentAlignment = Alignment.Center) {
        val loaded = bitmap
        if (loaded != null) {
            Image(
                bitmap = loaded.asImageBitmap(),
                contentDescription = contentDescription,
                contentScale = contentScale,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            fallback()
        }
    }
}

@Composable
fun BannerAlert(text: String, isError: Boolean, onDismiss: () -> Unit) {
    Surface(
        color = if (isError) AureonPrimary else AureonSecondarySoft,
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, if (isError) AureonPrimary else AureonSecondary.copy(alpha = 0.25f)),
        modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp).clickable { onDismiss() },
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = text,
                color = if (isError) Color.White else AureonSecondary,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.weight(1f),
            )
            Spacer(Modifier.width(8.dp))
            Icon(
                imageVector = AppIcons.Close,
                contentDescription = "Dismiss",
                tint = if (isError) Color.White else AureonSecondary,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}
