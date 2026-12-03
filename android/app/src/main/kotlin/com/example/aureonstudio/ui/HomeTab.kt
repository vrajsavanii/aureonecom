package com.example.aureonstudio.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.example.aureonstudio.data.ChatMsg
import com.example.aureonstudio.ui.main.AppUiState
import com.example.aureonstudio.ui.main.MainViewModel
import com.example.aureonstudio.ui.theme.*
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun HomeTab(ui: AppUiState, vm: MainViewModel) {
    var input by remember { mutableStateOf("") }
    var showHistoryDialog by remember { mutableStateOf(false) }
    val messages = ui.activeMessages
    val listState = rememberLazyListState()

    LaunchedEffect(messages.size, ui.chatBusy) {
        if (messages.isNotEmpty()) {
            listState.animateScrollToItem(messages.size - 1)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .imePadding(),
    ) {
        // ChatGPT-style slim conversation header
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            IconButton(
                onClick = { showHistoryDialog = true },
                modifier = Modifier.size(38.dp),
            ) {
                Icon(AppIcons.Menu, contentDescription = "Chat history", tint = AureonPrimary, modifier = Modifier.size(20.dp))
            }

            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                modifier = Modifier.weight(1f).padding(horizontal = 8.dp),
            ) {
                Text(
                    text = ui.activeThread?.title ?: "New chat",
                    color = AureonText,
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 14.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = "${ui.chatThreads.size} saved chat${if (ui.chatThreads.size == 1) "" else "s"} on device",
                    color = AureonMuted,
                    fontSize = 11.sp,
                )
            }

            Surface(
                color = AureonSurface,
                shape = CircleShape,
                border = BorderStroke(1.dp, AureonLine),
                modifier = Modifier
                    .size(36.dp)
                    .clickable { vm.createNewChat() },
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(AppIcons.Plus, contentDescription = "New chat", tint = AureonPrimary, modifier = Modifier.size(18.dp))
                }
            }
        }

        HorizontalDivider(color = AureonLine, thickness = 1.dp)

        // Conversation feed or empty welcome screen
        val canOperate = ui.overview.canOperateStudio
        val cloudOnlyMode = !ui.overview.pcOnline && ui.overview.cloudStudioEnabled
        Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
            if (messages.isEmpty() && !ui.chatBusy) {
                HomeEmptyState(
                    canOperate = canOperate,
                    cloudMode = cloudOnlyMode,
                    onPickPrompt = { input = it },
                )
            } else {
                LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(vertical = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    items(messages, key = { it.id }) { msg ->
                        ChatBubble(msg = msg)
                    }
                    if (ui.chatBusy) {
                        item {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                modifier = Modifier.padding(horizontal = 4.dp, vertical = 4.dp),
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(16.dp),
                                    strokeWidth = 2.dp,
                                    color = AureonSecondary,
                                )
                                Text(
                                    text = if (cloudOnlyMode) "Assistant is working in Cloud…" else "Assistant is working on PC…",
                                    color = AureonMuted,
                                    fontSize = 13.sp,
                                )
                            }
                        }
                    }
                }
            }
        }

        // ChatGPT-style floating pill composer
        Surface(
            color = AureonSurface,
            shape = RoundedCornerShape(26.dp),
            border = BorderStroke(1.dp, AureonLine),
            shadowElevation = 1.dp,
            modifier = Modifier
                .fillMaxWidth()
                .padding(top = 6.dp, bottom = 10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(start = 16.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.Bottom,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    modifier = Modifier.weight(1f).padding(vertical = 8.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    if (input.isEmpty()) {
                        Text(
                            text = when {
                                ui.overview.pcOnline -> "Message Studio Assistant…"
                                ui.overview.cloudStudioEnabled -> "Message Cloud Assistant (No PC)…"
                                else -> "Offline — check Settings to connect"
                            },
                            color = AureonMuted,
                            fontSize = 14.5.sp,
                        )
                    }
                    BasicTextField(
                        value = input,
                        onValueChange = { input = it },
                        textStyle = TextStyle(color = AureonText, fontSize = 14.5.sp, lineHeight = 20.sp),
                        cursorBrush = SolidColor(AureonSecondary),
                        maxLines = 5,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }

                val canSend = canOperate && !ui.chatBusy && input.isNotBlank()
                Surface(
                    color = if (canSend) AureonPrimary else AureonSurfaceAlt,
                    shape = CircleShape,
                    modifier = Modifier
                        .size(38.dp)
                        .clickable(enabled = canSend) {
                            val text = input
                            input = ""
                            vm.sendChatMessage(text)
                        },
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = AppIcons.Send,
                            contentDescription = "Send",
                            tint = if (canSend) Color.White else AureonMuted,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        }
    }

    if (showHistoryDialog) {
        ChatHistoryDialog(
            ui = ui,
            onSelect = { id ->
                vm.selectChatThread(id)
                showHistoryDialog = false
            },
            onDelete = { id -> vm.deleteChatThread(id) },
            onNewChat = {
                vm.createNewChat()
                showHistoryDialog = false
            },
            onDismiss = { showHistoryDialog = false },
        )
    }
}

@Composable
private fun HomeEmptyState(canOperate: Boolean, cloudMode: Boolean, onPickPrompt: (String) -> Unit) {
    val prompts = listOf(
        "Status check" to "What is the current status of Pixii accounts, active runs, and Instagram?",
        "Generate ASIN" to "Generate visuals and Hindi reel for ",
        "Post to account" to "Post my latest carousel and reel for B0... on Instagram",
        "Auto-DM status" to "Check Auto-DM status and recent comment replies",
    )

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 8.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Surface(
            color = AureonPrimary,
            shape = CircleShape,
            modifier = Modifier.size(46.dp),
        ) {
            Box(contentAlignment = Alignment.Center) {
                Text("A", color = Color.White, fontSize = 20.sp, fontWeight = FontWeight.Bold)
            }
        }
        Spacer(Modifier.height(14.dp))
        Text(
            text = "What would you like to automate?",
            color = AureonText,
            fontSize = 19.sp,
            fontWeight = FontWeight.SemiBold,
        )
        Spacer(Modifier.height(6.dp))
        Text(
            text = when {
                cloudMode -> "Cloud Mode active (No PC) · History saved on device."
                canOperate -> "Chat history is saved locally on your phone."
                else -> "Pair with Cloudflare or PC in Settings to run commands."
            },
            color = AureonMuted,
            fontSize = 13.sp,
        )
        Spacer(Modifier.height(22.dp))
        Row(
            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            prompts.forEach { (title, cmd) ->
                Surface(
                    color = AureonSurface,
                    shape = RoundedCornerShape(14.dp),
                    border = BorderStroke(1.dp, AureonLine),
                    modifier = Modifier
                        .width(172.dp)
                        .clickable { onPickPrompt(cmd) },
                ) {
                    Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(title, color = AureonPrimary, fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                        Text(cmd, color = AureonMuted, fontSize = 11.5.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
        }
    }
}

@Composable
private fun ChatBubble(msg: ChatMsg) {
    val isUser = msg.role == "user"
    if (isUser) {
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            Surface(
                color = AureonPrimary,
                shape = RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp, bottomStart = 18.dp, bottomEnd = 4.dp),
                modifier = Modifier.widthIn(max = 310.dp),
            ) {
                Text(
                    text = msg.text,
                    color = Color.White,
                    fontSize = 14.sp,
                    lineHeight = 20.sp,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                )
            }
        }
    } else {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Surface(
                color = AureonSecondarySoft,
                shape = CircleShape,
                border = BorderStroke(1.dp, AureonSecondary.copy(alpha = 0.25f)),
                modifier = Modifier.size(28.dp),
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Text("A", color = AureonSecondary, fontSize = 12.sp, fontWeight = FontWeight.Bold)
                }
            }

            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = msg.text,
                    color = AureonText,
                    fontSize = 14.sp,
                    lineHeight = 21.sp,
                )
                if (msg.actions.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        msg.actions.forEach { act ->
                            Surface(
                                color = if (act.ok) AureonSecondarySoft else AureonPrimarySoft,
                                shape = RoundedCornerShape(8.dp),
                            ) {
                                Text(
                                    text = "${if (act.ok) "✓" else "!"} ${act.summary}",
                                    color = if (act.ok) AureonSecondary else AureonPrimary,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ChatHistoryDialog(
    ui: AppUiState,
    onSelect: (String) -> Unit,
    onDelete: (String) -> Unit,
    onNewChat: () -> Unit,
    onDismiss: () -> Unit,
) {
    val dateFmt = remember { SimpleDateFormat("dd MMM, HH:mm", Locale.getDefault()) }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            color = AureonSurface,
            shape = RoundedCornerShape(18.dp),
            border = BorderStroke(1.dp, AureonLine),
            modifier = Modifier
                .fillMaxWidth(0.92f)
                .widthIn(max = 460.dp)
                .heightIn(max = 560.dp),
        ) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text("Chats on This Device", color = AureonText, fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        Button(
                            onClick = onNewChat,
                            colors = ButtonDefaults.buttonColors(containerColor = AureonPrimary, contentColor = Color.White),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                        ) {
                            Icon(AppIcons.Plus, contentDescription = null, modifier = Modifier.size(15.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("New", fontSize = 12.sp)
                        }
                        IconButton(onClick = onDismiss, modifier = Modifier.size(32.dp)) {
                            Icon(AppIcons.Close, contentDescription = "Close", tint = AureonMuted, modifier = Modifier.size(18.dp))
                        }
                    }
                }

                HorizontalDivider(color = AureonLine)

                LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    items(ui.chatThreads, key = { it.id }) { thread ->
                        val active = thread.id == ui.activeThreadId
                        Surface(
                            color = if (active) AureonSecondarySoft else AureonBg,
                            shape = RoundedCornerShape(12.dp),
                            border = BorderStroke(1.dp, if (active) AureonSecondary else AureonLine),
                            modifier = Modifier.fillMaxWidth().clickable { onSelect(thread.id) },
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = thread.title,
                                        color = if (active) AureonSecondary else AureonText,
                                        fontWeight = FontWeight.SemiBold,
                                        fontSize = 13.5.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = "${thread.messages.size} msg(s) · ${dateFmt.format(Date(thread.updatedAt))}",
                                        color = AureonMuted,
                                        fontSize = 11.sp,
                                    )
                                }
                                IconButton(onClick = { onDelete(thread.id) }, modifier = Modifier.size(30.dp)) {
                                    Icon(AppIcons.Trash, contentDescription = "Delete", tint = AureonMuted, modifier = Modifier.size(16.dp))
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
