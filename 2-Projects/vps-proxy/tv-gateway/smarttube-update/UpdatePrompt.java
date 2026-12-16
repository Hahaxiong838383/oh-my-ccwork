package cn.hahaxiong.tvupdate;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.widget.Button;
import android.widget.Toast;

public final class UpdatePrompt extends Activity {
    private static final String BETA_PACKAGE = "org.smarttube.beta";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String installed = getIntent().getStringExtra("installed");
        String latest = getIntent().getStringExtra("latest");
        int installedCode = getIntent().getIntExtra("installedCode", 0);
        int latestCode = getIntent().getIntExtra("latestCode", 0);
        if (!validName(installed) || !validName(latest) || installedCode <= 0 || latestCode <= installedCode) {
            finish();
            return;
        }
        try {
            PackageInfo info = getPackageManager().getPackageInfo(BETA_PACKAGE, 0);
            long actualCode = Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
            if (!installed.equals(info.versionName) || installedCode != actualCode) {
                finish();
                return;
            }
        } catch (PackageManager.NameNotFoundException e) {
            finish();
            return;
        }

        if (installed.equals(latest)) {
            installed += "（构建 " + installedCode + "）";
            latest += "（构建 " + latestCode + "）";
        }
        AlertDialog dialog = new AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
                .setTitle("SmartTube Beta 有新版本")
                .setMessage("已安装 " + installed + "，最新版本 " + latest
                        + "。\n\n打开 SmartTube 后，可在「设置 → 关于 → 检查更新」继续。")
                .setNegativeButton("稍后", (ignored, which) -> finish())
                .setPositiveButton("打开 SmartTube", (ignored, which) -> openSmartTube())
                .setOnCancelListener(ignored -> finish())
                .create();
        dialog.setOnShowListener(ignored -> {
            Button later = dialog.getButton(AlertDialog.BUTTON_NEGATIVE);
            later.setFocusableInTouchMode(true);
            later.requestFocus();
        });
        dialog.show();
    }

    private static boolean validName(String name) {
        return name != null && name.matches("[0-9]{1,9}(?:\\.[0-9]{1,9}){1,3}");
    }

    private void openSmartTube() {
        Intent intent = getPackageManager().getLeanbackLaunchIntentForPackage(BETA_PACKAGE);
        if (intent != null) {
            try {
                startActivity(intent);
                finish();
                return;
            } catch (ActivityNotFoundException | SecurityException ignored) {
                // Package or enabled state can change while the prompt is open.
            }
        }
        Toast.makeText(this, "无法打开 SmartTube Beta", Toast.LENGTH_LONG).show();
        finish();
    }
}
