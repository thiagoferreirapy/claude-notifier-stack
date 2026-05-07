package br.com.claudenotifier.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioAttributes;
import android.net.Uri;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.Map;

@CapacitorPlugin(name = "ClaudeNotification")
public class ClaudeNotificationPlugin extends Plugin {

    // v2: canal recriado com som customizado (alterar ID força nova criação)
    private static final String CHANNEL_ID = "claude_notif_v2";
    private static final String CHANNEL_NAME = "Claude Notifier";

    public static final String ACTION_TAP = "TAP";
    public static final String ACTION_APPROVE = "APPROVE";
    public static final String ACTION_DENY = "DENY";

    private static final String EXTRA_ACTION = "claude_action";
    private static final String EXTRA_NOTIF_ID = "claude_notification_id";
    private static final String EXTRA_DECISION_ID = "claude_decision_id";
    private static final String EXTRA_TYPE = "claude_event_type";

    private String pendingAction = null;
    private String pendingNotificationId = null;
    private String pendingDecisionId = null;
    private String pendingType = null;

    private BroadcastReceiver decisionReceiver = null;

    public static void createNotificationChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;

        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm == null) return;
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return;

        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("Notificações do Claude Code");
        channel.enableVibration(true);

        AudioAttributes attrs = new AudioAttributes.Builder()
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .build();
        Uri customSound = Uri.parse(
                ContentResolver.SCHEME_ANDROID_RESOURCE + "://"
                + context.getPackageName() + "/" + R.raw.notificacao);
        channel.setSound(customSound, attrs);

        nm.createNotificationChannel(channel);
    }

    @Override
    public void load() {
        createNotificationChannel(getContext());
        Intent intent = getActivity() != null ? getActivity().getIntent() : null;
        if (intent != null) handleIncomingIntent(intent);
        registerDecisionReceiver();
    }

    @Override
    protected void handleOnDestroy() {
        if (decisionReceiver != null) {
            try { getContext().unregisterReceiver(decisionReceiver); } catch (Exception ignored) { }
            decisionReceiver = null;
        }
        super.handleOnDestroy();
    }

    private void registerDecisionReceiver() {
        if (decisionReceiver != null) return;
        decisionReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                String decisionId = intent.getStringExtra("decisionId");
                String decision = intent.getStringExtra("decision");
                if (decisionId == null || decision == null) return;
                JSObject ret = new JSObject();
                ret.put("decisionId", decisionId);
                ret.put("decision", decision);
                notifyListeners("decisionMade", ret, true);
            }
        };
        IntentFilter filter = new IntentFilter(ClaudeActionReceiver.ACTION_DECISION_MADE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            getContext().registerReceiver(decisionReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
        } else {
            getContext().registerReceiver(decisionReceiver, filter);
        }
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        handleIncomingIntent(intent);
    }

    private void handleIncomingIntent(Intent intent) {
        String action = intent.getStringExtra(EXTRA_ACTION);
        if (action == null) return;

        String notifId = intent.getStringExtra(EXTRA_NOTIF_ID);
        String decisionId = intent.getStringExtra(EXTRA_DECISION_ID);
        String type = intent.getStringExtra(EXTRA_TYPE);

        if (notifId != null) {
            try {
                NotificationManagerCompat.from(getContext()).cancel(Math.abs(notifId.hashCode()));
            } catch (Exception ignored) { }
        }

        intent.removeExtra(EXTRA_ACTION);
        intent.removeExtra(EXTRA_NOTIF_ID);
        intent.removeExtra(EXTRA_DECISION_ID);
        intent.removeExtra(EXTRA_TYPE);

        pendingAction = action;
        pendingNotificationId = notifId;
        pendingDecisionId = decisionId;
        pendingType = type;

        JSObject ret = new JSObject();
        ret.put("action", action);
        ret.put("notificationId", notifId);
        ret.put("decisionId", decisionId);
        ret.put("type", type);
        notifyListeners("actionPerformed", ret, true);
    }

    @PluginMethod
    public void getInitialAction(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("action", pendingAction);
        ret.put("notificationId", pendingNotificationId);
        ret.put("decisionId", pendingDecisionId);
        ret.put("type", pendingType);
        pendingAction = null;
        pendingNotificationId = null;
        pendingDecisionId = null;
        pendingType = null;
        call.resolve(ret);
    }

    @PluginMethod
    public void showNotification(PluginCall call) {
        String type = call.getString("type", "claude-stopped");
        String title = call.getString("title", "Claude");
        String body = call.getString("body", "");
        String decisionId = call.getString("decisionId", null);
        String notificationId = call.getString("notificationId", null);
        if (notificationId == null || notificationId.isEmpty()) {
            notificationId = decisionId != null
                    ? decisionId
                    : Long.toString(System.currentTimeMillis());
        }
        showNotificationStatic(getContext(), type, title, body, notificationId, decisionId);
        call.resolve();
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        String notificationId = call.getString("notificationId", null);
        if (notificationId == null) {
            call.reject("notificationId obrigatório");
            return;
        }
        NotificationManagerCompat.from(getContext()).cancel(Math.abs(notificationId.hashCode()));
        call.resolve();
    }

    public static void showFromFcmData(Context context, Map<String, String> data) {
        String type = data.getOrDefault("type", "claude-stopped");
        String title = data.getOrDefault("title", "Claude");
        String body = data.getOrDefault("body", "");
        String decisionId = data.get("id");
        String notificationId = decisionId != null && !decisionId.isEmpty()
                ? decisionId
                : (data.getOrDefault("receivedAt", Long.toString(System.currentTimeMillis())));
        showNotificationStatic(context, type, title, body, notificationId, decisionId);
    }

    public static void showNotificationStatic(Context context,
                                              String type,
                                              String title,
                                              String body,
                                              String notificationId,
                                              String decisionId) {
        createNotificationChannel(context);

        boolean isAsking = "claude-asking".equals(type);
        int notifIdHash = Math.abs(notificationId.hashCode());

        PendingIntent tapPI = buildPendingIntent(
                context, ACTION_TAP, notificationId, decisionId, type, notifIdHash + 10);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(context.getApplicationInfo().icon)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setContentIntent(tapPI)
                .setAutoCancel(true);

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            // API < 26: canal não existe, seta som direto no builder
            Uri customSound = Uri.parse(
                    ContentResolver.SCHEME_ANDROID_RESOURCE + "://"
                    + context.getPackageName() + "/" + R.raw.notificacao);
            builder.setSound(customSound);
            builder.setDefaults(NotificationCompat.DEFAULT_VIBRATE);
        }

        if (isAsking && decisionId != null && !decisionId.isEmpty()) {
            PendingIntent denyPI = buildBroadcastPendingIntent(
                    context, ACTION_DENY, notificationId, decisionId, type, notifIdHash + 11);
            PendingIntent approvePI = buildBroadcastPendingIntent(
                    context, ACTION_APPROVE, notificationId, decisionId, type, notifIdHash + 12);
            builder.addAction(0, "No", denyPI);
            builder.addAction(0, "Yes", approvePI);
            builder.setOngoing(false);
            builder.setTimeoutAfter(60_000L);
        }

        NotificationManagerCompat.from(context).notify(notifIdHash, builder.build());
    }

    private static PendingIntent buildPendingIntent(Context context,
                                                    String action,
                                                    String notificationId,
                                                    String decisionId,
                                                    String type,
                                                    int requestCode) {
        Intent intent;
        try {
            Class<?> mainActivity = Class.forName(context.getPackageName() + ".MainActivity");
            intent = new Intent(context, mainActivity);
        } catch (ClassNotFoundException e) {
            intent = new Intent(Intent.ACTION_VIEW);
            intent.setPackage(context.getPackageName());
        }
        intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        intent.putExtra(EXTRA_ACTION, action);
        intent.putExtra(EXTRA_NOTIF_ID, notificationId);
        if (decisionId != null) intent.putExtra(EXTRA_DECISION_ID, decisionId);
        if (type != null) intent.putExtra(EXTRA_TYPE, type);

        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getActivity(context, requestCode, intent, flags);
    }

    private static PendingIntent buildBroadcastPendingIntent(Context context,
                                                             String action,
                                                             String notificationId,
                                                             String decisionId,
                                                             String type,
                                                             int requestCode) {
        Intent intent = new Intent(context, ClaudeActionReceiver.class);
        intent.setPackage(context.getPackageName());
        intent.putExtra("claude_action", action);
        intent.putExtra("claude_notification_id", notificationId);
        if (decisionId != null) intent.putExtra("claude_decision_id", decisionId);
        if (type != null) intent.putExtra("claude_event_type", type);

        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getBroadcast(context, requestCode, intent, flags);
    }
}
