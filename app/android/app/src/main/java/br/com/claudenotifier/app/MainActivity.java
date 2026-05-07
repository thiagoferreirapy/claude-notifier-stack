package br.com.claudenotifier.app;

import android.os.Bundle;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ClaudeNotificationPlugin.class);
        super.onCreate(savedInstanceState);
        ClaudeNotificationPlugin.createNotificationChannel(this);
        WebView webView = this.bridge.getWebView();
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
    }
}
