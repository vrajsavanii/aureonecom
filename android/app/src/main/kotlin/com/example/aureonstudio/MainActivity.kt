package com.example.aureonstudio

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.example.aureonstudio.ui.AureonApp
import com.example.aureonstudio.ui.theme.AureonStudioTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            AureonStudioTheme {
                AureonApp()
            }
        }
    }
}
