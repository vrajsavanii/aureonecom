package com.example.aureonstudio

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.lifecycle.ViewModelProvider
import com.example.aureonstudio.ui.AureonApp
import com.example.aureonstudio.ui.main.MainViewModel
import com.example.aureonstudio.ui.theme.AureonStudioTheme

class MainActivity : ComponentActivity() {
    private val vm: MainViewModel by lazy { ViewModelProvider(this)[MainViewModel::class.java] }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT),
        )
        vm.handleOAuthRedirect(intent?.data)
        setContent {
            AureonStudioTheme {
                AureonApp(vm = vm)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        vm.handleOAuthRedirect(intent.data)
    }

    override fun onResume() {
        super.onResume()
        vm.refresh(silent = true)
    }
}
