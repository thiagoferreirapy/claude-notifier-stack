package br.com.claudenotifier.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.util.Log;

import androidx.core.app.NotificationManagerCompat;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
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
            try {
                String body = new JSONObject()
                        .put("id", fDecisionId)
                        .put("decision", fDecision)
                        .toString();

                int code = postDecide(fServerUrl, fJwt, body);
                Log.d(TAG, "/decide id=" + fDecisionId + " " + fDecision + " -> HTTP " + code);

                if (code == 401) {
                    // JWT expirado — tenta refresh e repete
                    Log.d(TAG, "JWT expirado, tentando refresh...");
                    String newJwt = tryRefresh(fServerUrl, prefs);
                    if (newJwt != null) {
                        int retryCode = postDecide(fServerUrl, newJwt, body);
                        Log.d(TAG, "/decide retry -> HTTP " + retryCode);
                    } else {
                        Log.w(TAG, "Refresh falhou — decisão não enviada");
                    }
                }
            } catch (Exception e) {
                Log.e(TAG, "decide falhou", e);
            } finally {
                pending.finish();
            }
        }).start();
    }

    private int postDecide(String serverUrl, String jwt, String body) throws Exception {
        HttpURLConnection conn = null;
        try {
            URL url = URI.create(serverUrl + "/decide").toURL();
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Authorization", "Bearer " + jwt);
            conn.setDoOutput(true);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(15000);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.getBytes(StandardCharsets.UTF_8));
            }
            return conn.getResponseCode();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String tryRefresh(String serverUrl, SharedPreferences prefs) {
        String refreshToken = prefs.getString("auth_refresh", null);
        if (refreshToken == null) {
            Log.w(TAG, "refresh token ausente no storage");
            return null;
        }

        HttpURLConnection conn = null;
        try {
            URL url = URI.create(serverUrl + "/auth/refresh").toURL();
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setDoOutput(true);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(15000);

            String body = new JSONObject()
                    .put("refreshToken", refreshToken)
                    .toString();

            try (OutputStream os = conn.getOutputStream()) {
                os.write(body.getBytes(StandardCharsets.UTF_8));
            }

            if (conn.getResponseCode() != 200) {
                Log.w(TAG, "refresh retornou HTTP " + conn.getResponseCode());
                return null;
            }

            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(
                    new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
            }

            JSONObject resp = new JSONObject(sb.toString());
            if (!resp.optBoolean("ok", false)) return null;

            String newToken = resp.optString("token", null);
            String newRefresh = resp.optString("refreshToken", null);
            if (newToken == null || newToken.isEmpty()) return null;

            prefs.edit()
                    .putString("auth_jwt", newToken)
                    .putString("auth_refresh",
                            (newRefresh != null && !newRefresh.isEmpty()) ? newRefresh : refreshToken)
                    .apply();

            Log.d(TAG, "JWT renovado via refresh");
            return newToken;
        } catch (Exception e) {
            Log.e(TAG, "tryRefresh falhou", e);
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
