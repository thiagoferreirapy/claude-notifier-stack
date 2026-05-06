package br.com.claudenotifier.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;

import androidx.core.app.NotificationManagerCompat;

import org.json.JSONObject;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public class ClaudeActionReceiver extends BroadcastReceiver {

    private static final String TAG = "ClaudeAction";
    public static final String ACTION_DECISION_MADE = "br.com.claudenotifier.app.DECISION_MADE";

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getStringExtra("claude_action");
        String decisionId = intent.getStringExtra("claude_decision_id");
        String notifId = intent.getStringExtra("claude_notification_id");

        if (notifId != null) {
            try {
                NotificationManagerCompat.from(context).cancel(Math.abs(notifId.hashCode()));
            } catch (Exception ignored) { }
        }

        if (decisionId == null
                || (!ClaudeNotificationPlugin.ACTION_APPROVE.equals(action)
                && !ClaudeNotificationPlugin.ACTION_DENY.equals(action))) {
            return;
        }

        SharedPreferences prefs = context.getSharedPreferences("CapacitorStorage", Context.MODE_PRIVATE);
        String jwt = prefs.getString("auth_jwt", null);
        String serverUrl = prefs.getString("server_url", null);
        if (jwt == null || serverUrl == null) {
            Log.w(TAG, "JWT ou server_url ausentes — abortando decisão");
            return;
        }

        String decision = ClaudeNotificationPlugin.ACTION_APPROVE.equals(action) ? "approve" : "deny";

        // Broadcast in-process pro plugin atualizar a UI se o app estiver aberto
        Intent forward = new Intent(ACTION_DECISION_MADE);
        forward.setPackage(context.getPackageName());
        forward.putExtra("decisionId", decisionId);
        forward.putExtra("decision", decision);
        context.sendBroadcast(forward);

        // HTTP POST async — goAsync mantém o receiver vivo até finish()
        final PendingResult pending = goAsync();
        final String fServerUrl = serverUrl.replaceAll("/+$", "");
        final String fJwt = jwt;
        final String fDecisionId = decisionId;
        final String fDecision = decision;

        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(fServerUrl + "/decide");
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setRequestProperty("Authorization", "Bearer " + fJwt);
                conn.setDoOutput(true);
                conn.setConnectTimeout(10_000);
                conn.setReadTimeout(15_000);

                String body = new JSONObject()
                        .put("id", fDecisionId)
                        .put("decision", fDecision)
                        .toString();

                try (OutputStream os = conn.getOutputStream()) {
                    os.write(body.getBytes(StandardCharsets.UTF_8));
                }

                int code = conn.getResponseCode();
                Log.d(TAG, "/decide id=" + fDecisionId + " " + fDecision + " -> HTTP " + code);
            } catch (Exception e) {
                Log.e(TAG, "decide falhou", e);
            } finally {
                if (conn != null) conn.disconnect();
                pending.finish();
            }
        }).start();
    }
}
