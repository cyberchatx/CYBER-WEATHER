package com.example.data.alerts

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.example.R
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * Receives push notifications triggered exclusively by Firebase Cloud Functions (server-only).
 * Never stores user location on any server.
 */
class CyberWeatherMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        // Token is kept only locally in RAM/UI for the user to place into Secret Manager in Test Mode.
        Log.i(TAG, "FCM token refreshed (length=${token.length})")
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        ensureNotificationChannel(this)

        val title = message.notification?.title
            ?: message.data["title"]
            ?: "CYBER WEATHER Hinweis"
        val body = message.notification?.body
            ?: message.data["body"]
            ?: "Neue Warnstufe verfügbar (nicht amtlich)."

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            Log.w(TAG, "POST_NOTIFICATIONS not granted — skipping local notification display.")
            return
        }

        val notif = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .build()

        runCatching {
            NotificationManagerCompat.from(this).notify(System.currentTimeMillis().toInt(), notif)
        }.onFailure {
            Log.w(TAG, "Failed to post notification", it)
        }
    }

    companion object {
        private const val TAG = "CW_FCM"
        const val CHANNEL_ID = "cyber_weather_alerts"

        fun ensureNotificationChannel(context: Context) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val mgr = context.getSystemService(NotificationManager::class.java) ?: return
                val channel = NotificationChannel(
                    CHANNEL_ID,
                    "CYBER WEATHER Warnungen",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Wetter-Risiko Gelb/Rot (nicht amtlich) & amtliche Warnstufen. Kein Alarmdienst."
                }
                mgr.createNotificationChannel(channel)
            }
        }
    }
}
