package br.com.claudenotifier.app;

import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;

public class ClaudeMessagingService extends MessagingService {

    @Override
    public void onMessageReceived(RemoteMessage remoteMessage) {
        ClaudeNotificationPlugin.createNotificationChannel(this);

        Map<String, String> data = remoteMessage.getData();
        if (data != null && "true".equals(data.get("useNativePlugin"))) {
            ClaudeNotificationPlugin.showFromFcmData(getApplicationContext(), data);
        }

        // Sempre delega pro super: ele NÃO desenha notificação extra (só repassa o
        // RemoteMessage pro JS via pushNotificationReceived). Garante que a lista da
        // UI no app seja atualizada mesmo quando o nosso plugin nativo já desenhou.
        super.onMessageReceived(remoteMessage);
    }
}
