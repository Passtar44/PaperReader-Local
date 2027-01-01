package com.paperreader.mobile;

import android.app.Activity;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.ActivityNotFoundException;
import android.app.AlertDialog;
import android.speech.RecognizerIntent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.net.ConnectivityManager;
import android.net.Network;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.text.InputType;
import android.util.Base64;
import android.view.View;
import android.view.WindowManager;
import android.view.WindowInsets;
import android.view.inputmethod.InputMethodManager;
import android.webkit.*;
import android.widget.*;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.concurrent.*;
import java.util.regex.*;

public final class MainActivity extends Activity {
    private static final int PORT=8787, PICK_FILE=901, SPEAK=902, MIC_PERMISSION=903, NATIVE_MIC_PERMISSION=904;
    private static final String ORIGIN="http://127.0.0.1:"+PORT;
    private static final String KEY_ALIAS="paperreader-pair-v1";
    private static final Pattern PUBLIC=Pattern.compile("nodekey:[0-9a-f]{64}");
    private static final Pattern ADDRESS=Pattern.compile("tc[A-Za-z0-9_-]{60,3000}");
    private final ExecutorService workers=Executors.newFixedThreadPool(5);
    private final Handler ui=new Handler(Looper.getMainLooper());
    private volatile Process tunnel;
    private volatile boolean connecting=false;
    private volatile int generation=0;
    private boolean connectionWanted=false, foreground=false, probeRunning=false;
    private boolean needsReaderReload=false, readerOpened=false, settingsRequested=false, networkChangedWhilePaused=false;
    private ConnectivityManager connectivity;
    private Network defaultNetwork;
    private boolean networkCallbackRegistered=false;
    private final Runnable networkWake=this::onNetworkWake;
    private final ConnectivityManager.NetworkCallback networkCallback=new ConnectivityManager.NetworkCallback(){
        @Override public void onAvailable(Network network){ui.post(()->networkChanged(network));}
        @Override public void onLost(Network network){ui.post(()->{if(network.equals(defaultNetwork))networkChanged(null);});}
    };
    private long nextRetryAt=0;
    private final ReconnectPolicy retryPolicy=new ReconnectPolicy();
    private final Runnable heartbeat=this::connectionTick;
    private TextView status,publicKeyView;
    private EditText addressField;
    private LinearLayout setup;
    private LinearLayout outer,header;
    private int insetLeft,insetTop,insetRight,insetBottom;
    private ScrollView setupScroll;
    private Button connectButton;
    private ProgressBar progress;
    private TextView detail,recoveryBanner;
    private WebView reader;
    private ReaderShell readerShell;
    private volatile boolean offlineShell=false,transportVerified=false;
    private volatile File shellSnapshot;
    private volatile long lastShellCheck=0;
    private volatile boolean shellUpdating=false,shellUpdatePending=false;
    private boolean shellApplyRunning=false;
    private final Runnable shellApply=this::maybeApplyShell;
    private SharedPreferences prefs;
    private File privateKey;
    private ValueCallback<Uri[]> filePicker;
    private PermissionRequest pendingMic;
    private String pendingNativeTicket;
    private String voiceTicket=null,pendingVoiceText=null;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        if(state!=null)voiceTicket=state.getString("voiceTicket");
        prefs=getSharedPreferences("paperreader_pair",MODE_PRIVATE);
        privateKey=new File(getNoBackupFilesDir(),"client.private.json");
        readerShell=new ReaderShell(this,ORIGIN);makeUi();
        registerNetworkWatcher();
        try {
            String saved=decryptAddress();
            if(saved!=null) addressField.setText(saved);
        }catch(Exception ignored){ setStatus("无法读取旧配对，请重新输入主机配对码。"); }
        String publicKey=prefs.getString("public","");
        if(privateKey.isFile()&&PUBLIC.matcher(publicKey).matches()) {
            publicKeyView.setText(publicKey);
            if(ADDRESS.matcher(addressField.getText().toString().trim()).matches()){showCachedReader();ui.postDelayed(this::connect,150);}
        } else { generateKey(); }
    }
    private TextView text(String s,int size,int color) {
        TextView t=new TextView(this);t.setText(s);t.setTextSize(size);t.setTextColor(color);
        return t;
    }
    private int dp(int n){return (int)(n*getResources().getDisplayMetrics().density+.5);}
    private Button button(String s,View.OnClickListener callback){
        Button b=new Button(this);b.setText(s);b.setOnClickListener(callback);return b;
    }
    private void makeUi(){
        LinearLayout root=new LinearLayout(this);outer=root;root.setOrientation(1);root.setBackgroundColor(Color.rgb(248,248,245));
        root.setPadding(dp(16),dp(12),dp(16),dp(8));
        root.setOnApplyWindowInsetsListener((view,insets)->{
            if(android.os.Build.VERSION.SDK_INT>=30){android.graphics.Insets x=insets.getInsets(WindowInsets.Type.systemBars());insetLeft=x.left;insetTop=x.top;insetRight=x.right;insetBottom=x.bottom;}
            else {insetTop=insets.getSystemWindowInsetTop();insetBottom=insets.getSystemWindowInsetBottom();}
            applyPadding();
            return insets;
        });
        header=new LinearLayout(this);header.setOrientation(1);root.addView(header);
        TextView title=text("PaperReader · 连接设置",24,0xff283530);
        title.setTypeface(Typeface.DEFAULT,Typeface.BOLD);header.addView(title);
        status=text("阅读器未连接",13,0xff4a6459);header.addView(status);
        LinearLayout bar=new LinearLayout(this);
        bar.addView(button("返回阅读",v->{if(tunnel!=null&&tunnel.isAlive()&&!connecting)showReader(false);else notice("请先连接阅读器。");}),new LinearLayout.LayoutParams(0,-2,1));
        bar.addView(button("断开",v->disconnect(true)),new LinearLayout.LayoutParams(0,-2,1));
        header.addView(bar);
        setupScroll=new ScrollView(this);setupScroll.setFillViewport(true);root.addView(setupScroll,new LinearLayout.LayoutParams(-1,0,1));
        setup=new LinearLayout(this);setup.setOrientation(1);setupScroll.addView(setup);
        setup.addView(text("1. 本机公开设备密钥（需在电脑端批准）",15,0xff283530));
        publicKeyView=text("正在准备本机密钥…",13,0xff3a4c43);publicKeyView.setTypeface(Typeface.MONOSPACE);publicKeyView.setTextIsSelectable(true);
        setup.addView(publicKeyView);setup.addView(button("复制公开密钥",v->{
            String pk=publicKeyView.getText().toString();
            if(PUBLIC.matcher(pk).matches()){
                ((ClipboardManager)getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(ClipData.newPlainText("PaperReader public key",pk));
                Toast.makeText(this,"已复制公开密钥；不含私钥",Toast.LENGTH_SHORT).show();
            } else Toast.makeText(this,"公钥尚未准备好",Toast.LENGTH_SHORT).show();
        }));
        setup.addView(text("2. 电脑批准后，在这里粘贴专用私密配对码",15,0xff283530));
        addressField=new EditText(this);addressField.setSingleLine();addressField.setHint("tc…");
        addressField.setInputType(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_VARIATION_PASSWORD|InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        setup.addView(addressField);
        connectButton=button("连接并打开阅读器",v->connect());setup.addView(connectButton);
        progress=new ProgressBar(this,null,android.R.attr.progressBarStyleHorizontal);progress.setIndeterminate(true);progress.setVisibility(View.GONE);setup.addView(progress);
        detail=text("连接状态将在这里显示。",15,0xff226b51);detail.setTextIsSelectable(true);setup.addView(detail);
        setup.addView(button("清除主机配对码",v->{disconnect(false);prefs.edit().remove("address").apply();addressField.setText("");setStatus("已清除主机配对码。设备公钥未改变。");}));
        setup.addView(text("不创建系统 VPN，不需要额外 Tailscale App。只有电脑上的专用阅读器端口可达。配对与阅读记录保留，网络恢复后会自动重连。",13,0xff63756c));
        reader=new SelectionWebView(this,()->reader!=null&&reader.getVisibility()==View.VISIBLE&&reader.getUrl()!=null&&allowed(Uri.parse(reader.getUrl())));
        WebSettings w=reader.getSettings();
        w.setJavaScriptEnabled(true);w.setDomStorageEnabled(true);
        w.setUserAgentString(w.getUserAgentString()+" PaperReaderAndroid/0.2.9");
        w.setAllowFileAccess(false);w.setAllowContentAccess(false);w.setAllowFileAccessFromFileURLs(false);w.setAllowUniversalAccessFromFileURLs(false);
        w.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);w.setJavaScriptCanOpenWindowsAutomatically(false);
        w.setSupportMultipleWindows(false);w.setSafeBrowsingEnabled(true);
        w.setCacheMode(WebSettings.LOAD_NO_CACHE);
        WebView.setWebContentsDebuggingEnabled(false);
        android.webkit.CookieManager.getInstance().setAcceptThirdPartyCookies(reader,false);
        reader.setWebViewClient(new WebViewClient(){
            @Override public boolean shouldOverrideUrlLoading(WebView view,WebResourceRequest req){
                if(req.isForMainFrame()&&"paperreader://connection/settings".equals(req.getUrl().toString())){showSettings();return true;}
                Uri u=req.getUrl();
                if(req.isForMainFrame()&&"paperreader".equals(u.getScheme())&&"reference".equals(u.getHost())&&"/open".equals(u.getPath())){
                    openReference(u.getQueryParameter("url"));return true;
                }
                // Dedicated recorder/input service is disabled. The Android
                // keyboard remains an ordinary independent text input method.
                if("paperreader".equals(u.getScheme())&&("voice".equals(u.getHost())||"audio".equals(u.getHost())))return true;
                return !allowed(u);
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view,WebResourceRequest req){
                if(allowed(req.getUrl())){
                    if(offlineShell&&"GET".equals(req.getMethod())&&readerShell.supports(req.getUrl().getPath())){
                        WebResourceResponse local=readerShell.response(req.getUrl().getPath(),shellSnapshot);if(local!=null)return local;
                    }
                    return null;
                }
                return new WebResourceResponse("text/plain","utf-8",403,"Blocked",java.util.Collections.emptyMap(),new ByteArrayInputStream(new byte[0]));
            }
            @Override public void onPageFinished(WebView view,String url){
                if(allowed(Uri.parse(url))){workers.submit(()->android.webkit.CookieManager.getInstance().flush());deliverVoice();if(transportVerified)notifyReaderRestored();}
            }
            @Override public void onReceivedError(WebView view,WebResourceRequest req,WebResourceError e){
                if(req.isForMainFrame()&&connectionWanted){
                    if(!offlineShell){showCachedReader();}else needsReaderReload=true;
                    recovery(true,"连接中断，正在自动重试…");
                    scheduleHeartbeat(100);
                }
            }
        });
        reader.setWebChromeClient(new WebChromeClient(){
            @Override public void onPermissionRequest(PermissionRequest request){request.deny();}
            @Override public void onPermissionRequestCanceled(PermissionRequest request){
                ui.post(()->{if(pendingMic==request)pendingMic=null;});
            }
            @Override public boolean onShowFileChooser(WebView web,ValueCallback<Uri[]> cb,FileChooserParams params){
                if(web.getUrl()==null||!allowed(Uri.parse(web.getUrl()))){cb.onReceiveValue(null);return true;}
                if(filePicker!=null)filePicker.onReceiveValue(null);
                filePicker=cb;
                Intent chooser=new Intent(Intent.ACTION_OPEN_DOCUMENT);
                chooser.setType("*/*");chooser.addCategory(Intent.CATEGORY_OPENABLE);
                chooser.putExtra(Intent.EXTRA_MIME_TYPES,new String[]{"application/pdf","text/markdown","text/plain","application/octet-stream"});
                chooser.putExtra(Intent.EXTRA_ALLOW_MULTIPLE,false);
                try{startActivityForResult(chooser,PICK_FILE);}catch(ActivityNotFoundException e){filePicker.onReceiveValue(null);filePicker=null;notice("未找到文件选择器。");}
                return true;
            }
        });
        recoveryBanner=text("",13,0xff80540d);
        recoveryBanner.setPadding(dp(12),dp(5),dp(12),dp(5));recoveryBanner.setGravity(android.view.Gravity.CENTER);
        recoveryBanner.setBackgroundColor(0xffffefcd);recoveryBanner.setVisibility(View.GONE);
        root.addView(recoveryBanner,new LinearLayout.LayoutParams(-1,-2));
        reader.setVisibility(View.GONE);root.addView(reader,new LinearLayout.LayoutParams(-1,0,1));
        setContentView(root);
    }
    private void openReference(String raw){
        if(raw==null||raw.length()>3000)return;
        Uri u=Uri.parse(raw);String host=u.getHost();
        if(!"https".equals(u.getScheme())||host==null||u.getUserInfo()!=null||
           host.equalsIgnoreCase("localhost")||host.endsWith(".local")||host.matches("[0-9.]+")||host.contains(":"))return;
        try{startActivity(new Intent(Intent.ACTION_VIEW,u).addCategory(Intent.CATEGORY_BROWSABLE));}
        catch(ActivityNotFoundException e){notice("未找到系统浏览器，可使用复制文献链接。");}
    }

    private void launchVoice(String ticket){
        voiceTicket=ticket;
        Intent i=new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL,RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        i.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE,true);
        i.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS,1);
        i.putExtra(RecognizerIntent.EXTRA_PROMPT,"说出你的审阅意见");
        try{startActivityForResult(i,SPEAK);}catch(ActivityNotFoundException e){
            voiceTicket=null;notice("本机没有系统语音识别，请使用输入法麦克风或键盘。");
        }
    }
    private void deliverVoice(){
        if(voiceTicket==null||pendingVoiceText==null||reader==null)return;
        final String ticket=voiceTicket;
        final String script="typeof window.paperreaderVoiceResult==='function'&&window.paperreaderVoiceResult("+
            org.json.JSONObject.quote(ticket)+","+org.json.JSONObject.quote(pendingVoiceText)+")";
        reader.evaluateJavascript(script,result->{
            if("true".equals(result)&&ticket.equals(voiceTicket)){voiceTicket=null;pendingVoiceText=null;}
        });
    }
    @Override protected void onActivityResult(int requestCode,int resultCode,Intent data){
        super.onActivityResult(requestCode,resultCode,data);
        if(requestCode==PICK_FILE&&filePicker!=null){
            Uri u=resultCode==RESULT_OK&&data!=null?data.getData():null;
            filePicker.onReceiveValue(u!=null&&"content".equals(u.getScheme())?new Uri[]{u}:null);filePicker=null;
        }else if(requestCode==SPEAK){
            if(resultCode==RESULT_OK&&data!=null){
                java.util.ArrayList<String> got=data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
                if(got!=null&&!got.isEmpty()&&got.get(0)!=null){
                    pendingVoiceText=got.get(0);if(pendingVoiceText.length()>2000)pendingVoiceText=pendingVoiceText.substring(0,2000);
                    deliverVoice();
                }
            }else{voiceTicket=null;pendingVoiceText=null;}
        }
    }

    @Override protected void onSaveInstanceState(Bundle out){out.putString("voiceTicket",voiceTicket);super.onSaveInstanceState(out);}
    private void applyPadding(){
        if(outer==null)return;
        boolean reading=reader!=null&&reader.getVisibility()==View.VISIBLE;
        outer.setPadding(insetLeft+(reading?0:dp(16)),insetTop+(reading?0:dp(12)),
            insetRight+(reading?0:dp(16)),insetBottom+(reading?0:dp(8)));
    }
    private void showSettings(){
        settingsRequested=true;
        reader.setVisibility(View.GONE);header.setVisibility(View.VISIBLE);setupScroll.setVisibility(View.VISIBLE);applyPadding();
    }
    private void showCachedReader(){
        offlineShell=true;shellSnapshot=readerShell.snapshot();needsReaderReload=false;readerOpened=true;settingsRequested=false;
        setupScroll.setVisibility(View.GONE);header.setVisibility(View.GONE);reader.setVisibility(View.VISIBLE);applyPadding();
        reader.loadUrl(ORIGIN+"/");
    }
    private void showReader(boolean reload){
        settingsRequested=false;
        setupScroll.setVisibility(View.GONE);header.setVisibility(View.GONE);reader.setVisibility(View.VISIBLE);applyPadding();
        if(reload||needsReaderReload||!readerOpened){

            if(!transportVerified){showCachedReader();return;}
            offlineShell=false;needsReaderReload=false;readerOpened=true;
            reader.loadUrl(ORIGIN+"/");
        }else{
            // Transport recovery must not destroy a live WebView or its unsaved composer.
            notifyReaderRestored();maybeApplyShell();
        }
    }
    private void notifyReaderRestored(){
        if(reader==null||!readerOpened||reader.getUrl()==null||!allowed(Uri.parse(reader.getUrl())))return;
        reader.evaluateJavascript("if(typeof window.paperreaderTransportRestored==='function')window.paperreaderTransportRestored();",null);
    }
    private void recovery(boolean on,String message){
        if(recoveryBanner!=null)recoveryBanner.setVisibility(View.GONE);
        // The reading page already exposes a small status indicator. Never resize
        // or reload the manuscript for a temporary transport failure.
        if(on&&reader!=null&&reader.getVisibility()==View.VISIBLE&&reader.getUrl()!=null&&allowed(Uri.parse(reader.getUrl())))
            reader.evaluateJavascript("typeof window.paperreaderTransportLost==='function'&&window.paperreaderTransportLost()",null);
    }
    private void registerNetworkWatcher(){
        try{
            connectivity=(ConnectivityManager)getSystemService(CONNECTIVITY_SERVICE);
            if(connectivity==null)return;
            defaultNetwork=connectivity.getActiveNetwork();
            connectivity.registerDefaultNetworkCallback(networkCallback);
            networkCallbackRegistered=true;
        }catch(RuntimeException ignored){networkCallbackRegistered=false;}
    }
    private void networkChanged(Network network){
        if(java.util.Objects.equals(defaultNetwork,network))return;
        defaultNetwork=network;
        networkChangedWhilePaused=true;
        ui.removeCallbacks(networkWake);
        if(foreground&&connectionWanted)ui.postDelayed(networkWake,300);
    }
    private void onNetworkWake(){
        if(!foreground||!connectionWanted)return;
        networkChangedWhilePaused=false;
        // The existing Tailcat process handles network changes itself. Do not kill
        // an in-progress handshake or live session on a transient callback.
        retryPolicy.networkChanged();scheduleHeartbeat(1200);
    }
    @Override protected void onResume(){
        super.onResume();foreground=true;maybeApplyShell();
        if(networkChangedWhilePaused)onNetworkWake();
        else{scheduleHeartbeat(tunnel!=null&&tunnel.isAlive()?800:150);}
    }
    @Override protected void onPause(){
        foreground=false;ui.removeCallbacks(heartbeat);ui.removeCallbacks(networkWake);ui.removeCallbacks(shellApply);

        if(reader!=null)reader.evaluateJavascript("typeof window.paperreaderPauseRecording==='function'&&window.paperreaderPauseRecording()",null);
        workers.submit(()->android.webkit.CookieManager.getInstance().flush());super.onPause();
    }
    private void scheduleHeartbeat(long delay){
        ui.removeCallbacks(heartbeat);
        if(foreground&&connectionWanted)ui.postDelayed(heartbeat,delay);
    }
    private void connectionTick(){
        if(!foreground||!connectionWanted)return;
        if(networkCallbackRegistered&&defaultNetwork==null){
            recovery(true,"等待网络恢复…");scheduleHeartbeat(1000);return;
        }
        if(connecting){scheduleHeartbeat(500);return;}
        Process p=tunnel;
        if(p==null||!p.isAlive()){
            long remaining=nextRetryAt-SystemClock.elapsedRealtime();
            if(remaining<=0)startConnection(true);
            scheduleHeartbeat(Math.min(1000,Math.max(100,remaining)));return;
        }
        if(!probeRunning){
            probeRunning=true;final int id=generation;
            workers.submit(()->{
                boolean ok=verifyReader(1800,4000);
                ui.post(()->{
                    if(id!=generation||!connectionWanted)return;
                    probeRunning=false;
                    if(ok){
                        boolean recovered=retryPolicy.recovering();
                        transportVerified=true;retryPolicy.healthy();nextRetryAt=0;recovery(false,"");refreshShellInBackground();
                        if(needsReaderReload&&reader.getVisibility()==View.VISIBLE)showReader(true);
                        else if(recovered&&reader.getVisibility()==View.VISIBLE)notifyReaderRestored();
                        setStatus("已连接 · 专用加密隧道");
                        scheduleHeartbeat(10000);
                    }else{
                        // A short timeout after switching apps is not a dead tunnel.
                        if(retryPolicy.failedProbe(SystemClock.elapsedRealtime())){
                            transportVerified=false;recovery(true,"网络变化，正在自动恢复连接…");stopTransport();
                            nextRetryAt=SystemClock.elapsedRealtime()+retryPolicy.nextDelayMs();
                            setStatus("连接中断，正在自动恢复…");
                            scheduleHeartbeat(100);
                        }else scheduleHeartbeat(1800);
                    }
                });
            });
        }
        scheduleHeartbeat(10000);
    }
    private void refreshShellInBackground(){
        if(shellUpdating||!foreground||!transportVerified)return;
        long now=SystemClock.elapsedRealtime();
        if(lastShellCheck>0&&now-lastShellCheck<45000){maybeApplyShell();return;}
        lastShellCheck=now;shellUpdating=true;
        workers.submit(()->{
            int result=readerShell.update();
            ui.post(()->{
                shellUpdating=false;
                if(result<0){lastShellCheck=0;return;} // retry at the next normal healthy probe
                if(result>0){shellUpdatePending=true;maybeApplyShell();}
            });
        });
    }
    private void maybeApplyShell(){
        ui.removeCallbacks(shellApply);
        if(!shellUpdatePending||!foreground||shellApplyRunning||reader==null||reader.getVisibility()!=View.VISIBLE||reader.getUrl()==null||!allowed(Uri.parse(reader.getUrl())))return;
        // A page already fetched directly from the live host does not need
        // to be reloaded just because the offline static cache was refreshed.
        if(!offlineShell){shellUpdatePending=false;return;}
        File next=readerShell.snapshot();
        if(java.util.Objects.equals(next,shellSnapshot)){shellUpdatePending=false;return;}
        shellApplyRunning=true;
        reader.evaluateJavascript("(typeof window.paperreaderPrepareUiUpdate==='function' && window.paperreaderPrepareUiUpdate())",value->{
            shellApplyRunning=false;
            if(!foreground||!shellUpdatePending)return;
            if("true".equals(value)){
                shellUpdatePending=false;shellSnapshot=next;offlineShell=true;
                // Same origin; never clear localStorage, IndexedDB, cookies,
                // pairing, note outbox or reading positions.
                reader.loadUrl(ORIGIN+"/");
            }else ui.postDelayed(shellApply,1500);
        });
    }
    private boolean verifyReader(int connectTimeout,int readTimeout){
        try{
            HttpURLConnection h=(HttpURLConnection)new URL(ORIGIN+"/health").openConnection(Proxy.NO_PROXY);
            h.setConnectTimeout(connectTimeout);h.setReadTimeout(readTimeout);h.setInstanceFollowRedirects(false);
            try{
                if(h.getResponseCode()!=200)return false;
                String body=new String(readBounded(h.getInputStream(),256),StandardCharsets.UTF_8);
                return body.contains("paperreader-private-v1");
            }finally{h.disconnect();}
        }catch(IOException e){return false;}
    }
    @Override public void onBackPressed(){if(reader!=null&&reader.getVisibility()==View.VISIBLE){showSettings();return;}if(tunnel!=null&&tunnel.isAlive()&&!connecting){showReader(false);return;}super.onBackPressed();}
    private boolean allowed(Uri u){return u!=null&&"http".equals(u.getScheme())&&"127.0.0.1".equals(u.getHost())&&u.getPort()==PORT&&u.getUserInfo()==null;}
    private void setStatus(String v){ui.post(()->{if(status!=null)status.setText(v);if(detail!=null)detail.setText(v);});}
    private void working(boolean on) {ui.post(()->{
        if(connectButton!=null){connectButton.setEnabled(true);connectButton.setText(on?"立即重试":"连接并打开阅读器");}
        if(progress!=null)progress.setVisibility(on?View.VISIBLE:View.GONE);
    });}
    private void notice(String s){setStatus(s);ui.post(()->Toast.makeText(this,s,Toast.LENGTH_SHORT).show());}
    private ProcessBuilder command(String... args){
        java.util.ArrayList<String> a=new java.util.ArrayList<>();
        a.add(new File(getApplicationInfo().nativeLibraryDir,"libtailcat_exec.so").getAbsolutePath());
        java.util.Collections.addAll(a,args);
        ProcessBuilder b=new ProcessBuilder(a).redirectErrorStream(true);
        b.directory(getNoBackupFilesDir());
        b.environment().put("HOME",getNoBackupFilesDir().getAbsolutePath());
        b.environment().put("XDG_CONFIG_HOME",getNoBackupFilesDir().getAbsolutePath());
        return b;
    }
    private static byte[] readBounded(InputStream s,int max)throws IOException{
        ByteArrayOutputStream b=new ByteArrayOutputStream();byte[] buf=new byte[1024];
        try(InputStream in=s){int n;while(b.size()<max&&(n=in.read(buf,0,Math.min(buf.length,max-b.size())))!=-1)b.write(buf,0,n);}
        return b.toByteArray();
    }
    private void generateKey(){
        workers.submit(()->{
            if(privateKey.exists()){setStatus("设备密钥已存在但公开密钥缓存异常。请联系电脑端重新配对。");return;}
            Process p=null;
            try{
                p=command("genkey","--client","--key="+privateKey.getAbsolutePath()).start();
                final Process running=p;
                Future<String> output=workers.submit(()->new String(readBounded(running.getInputStream(),16384),StandardCharsets.UTF_8));
                if(!p.waitFor(15,TimeUnit.SECONDS)){p.destroyForcibly();throw new IOException("key timeout");}
                String out=output.get(3,TimeUnit.SECONDS);Matcher m=PUBLIC.matcher(out);
                if(p.exitValue()!=0||!m.find()||!privateKey.isFile())throw new IOException("key generator failed");
                String pk=m.group();privateKey.setReadable(false,false);privateKey.setWritable(false,false);privateKey.setReadable(true,true);privateKey.setWritable(true,true);
                prefs.edit().putString("public",pk).apply();
                ui.post(()->publicKeyView.setText(pk));setStatus("本机已生成设备密钥，请复制公钥到电脑端批准。");
            }catch(Exception e){setStatus("设备密钥生成失败：请真机验证原生二进制兼容性。");}
            finally{if(p!=null&&p.isAlive())p.destroyForcibly();}
        });
    }
    private SecretKey aesKey()throws Exception{
        KeyStore store=KeyStore.getInstance("AndroidKeyStore");store.load(null);
        if(store.containsAlias(KEY_ALIAS))return (SecretKey)store.getKey(KEY_ALIAS,null);
        KeyGenerator gen=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");
        gen.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return gen.generateKey();
    }
    private void saveAddress(String s)throws Exception{
        Cipher c=Cipher.getInstance("AES/GCM/NoPadding");c.init(Cipher.ENCRYPT_MODE,aesKey());
        byte[] iv=c.getIV(), enc=c.doFinal(s.getBytes(StandardCharsets.UTF_8));
        byte[] all=new byte[iv.length+enc.length];System.arraycopy(iv,0,all,0,iv.length);System.arraycopy(enc,0,all,iv.length,enc.length);
        prefs.edit().putString("address",Base64.encodeToString(all,Base64.NO_WRAP)).apply();
    }
    private String decryptAddress()throws Exception{
        String v=prefs.getString("address",null);if(v==null)return null;
        byte[] raw=Base64.decode(v,Base64.NO_WRAP);if(raw.length<28)throw new IOException("bad pairing");
        Cipher c=Cipher.getInstance("AES/GCM/NoPadding");c.init(Cipher.DECRYPT_MODE,aesKey(),new GCMParameterSpec(128,raw,0,12));
        return new String(c.doFinal(raw,12,raw.length-12),StandardCharsets.UTF_8);
    }
    private void connect(){
        if(connecting)stopTransport();
        connectionWanted=true;retryPolicy.healthy();nextRetryAt=0;
        startConnection(false);scheduleHeartbeat(1000);
    }
    private void startConnection(boolean automatic){
        if(connecting){if(!automatic)notice("正在连接，请稍等。");return;}
        final String addr=addressField.getText().toString().trim();
        if(!ADDRESS.matcher(addr).matches()){connectionWanted=false;notice("E01：配对码格式不正确，请完整粘贴tc开头的主机配对码。");return;}
        if(!privateKey.isFile()||!PUBLIC.matcher(prefs.getString("public","")).matches()){connectionWanted=false;notice("E02：本机设备密钥尚未准备好。");return;}
        stopTransport();connecting=true;final int id=++generation;
        if(automatic)recovery(true,"正在重新建立加密连接…");
        ((InputMethodManager)getSystemService(INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(addressField.getWindowToken(),0);
        working(true);setStatus("已开始连接（1/4），正在保存配对信息…");
        workers.submit(()->{
            Process p=null;
            String stage="E03：本机配对保存失败";
            try{
                saveAddress(addr);
                if(id!=generation)return;
                stage="E04：本机8787端口被占用，请先退出旧连接";
                setStatus("连接中（2/4）：检查本机专用端口…");
                try(ServerSocket ss=new ServerSocket()){ss.bind(new InetSocketAddress("127.0.0.1",PORT));}
                stage="E05：内置Tailcat进程无法启动";
                p=command("forward","--key="+privateKey.getAbsolutePath(),"--bind=127.0.0.1",addr,PORT+":"+PORT).start();
                if(id!=generation){p.destroyForcibly();return;}tunnel=p;
                final Process running=p;CountDownLatch ready=new CountDownLatch(1);
                final java.util.concurrent.atomic.AtomicReference<String> reason=new java.util.concurrent.atomic.AtomicReference<>("");
                workers.submit(()->{
                    try(BufferedReader br=new BufferedReader(new InputStreamReader(running.getInputStream(),StandardCharsets.UTF_8))){
                        String l;while((l=br.readLine())!=null){
                            String lower=l.toLowerCase(java.util.Locale.ROOT);
                            if(l.startsWith("# forwarding 127.0.0.1:"+PORT+" ->"))ready.countDown();
                            else if(lower.contains("permission denied"))reason.set("系统权限限制");
                            else if(lower.contains("address already in use"))reason.set("本地端口占用");
                            else if(lower.contains("no such host")||lower.contains("dns"))reason.set("域名解析失败");
                            else if(lower.contains("timeout")||lower.contains("deadline exceeded"))reason.set("网络超时");
                        }
                    }catch(IOException ignored){}
                });
                stage="E06：内置进程未建立本机监听";
                long waitUntil=System.nanoTime()+TimeUnit.SECONDS.toNanos(5);
                while(running.isAlive()&&System.nanoTime()<waitUntil&&!ready.await(200,TimeUnit.MILLISECONDS)){}
                if(ready.getCount()!=0||!running.isAlive()){
                    if(!reason.get().isEmpty())stage+="（"+reason.get()+"）";
                    throw new IOException("forward unavailable");
                }
                setStatus("连接中（3/4）：本地隧道已启动，正在与家中电脑握手…");
                boolean ok=false;stage="E07：电脑端加密握手或阅读器请求未成功";
                for(int i=0;i<2&&id==generation&&!ok;i++){
                    setStatus("连接中（3/4）：正在检测电脑端，第"+(i+1)+"/2次…");
                    ok=verifyReader(1800,5000);
                    if(!ok&&i<1)Thread.sleep(250);
                }
                if(!ok||id!=generation||!running.isAlive()){
                    if(!reason.get().isEmpty())stage+="（"+reason.get()+"）";
                    throw new IOException("reader not verified");
                }
                connecting=false;
                working(false);
                setStatus("连接完成（4/4）：正在打开阅读器…");
                ui.post(()->{
                    if(id!=generation||!connectionWanted)return;
                    transportVerified=true;retryPolicy.healthy();nextRetryAt=0;recovery(false,"");refreshShellInBackground();
                    if(!automatic||!readerOpened||!settingsRequested)showReader(needsReaderReload||!readerOpened);
                    scheduleHeartbeat(1000);
                });
                setStatus("已连接 · 专用加密隧道");
                running.waitFor();
                stage="E10：远程隧道已结束";
            }catch(Exception e){/* Details are intentionally not logged: no keys or addresses. */}
            finally{
                if(p!=null&&p.isAlive())p.destroyForcibly();
                final String failure=stage;
                ui.post(()->{
                    if(id!=generation)return;
                    tunnel=null;connecting=false;working(false);
                    if(connectionWanted){
                        nextRetryAt=SystemClock.elapsedRealtime()+retryPolicy.nextDelayMs();
                        setStatus(failure+"，正在自动重试。");
                        recovery(true,"连接中断，正在自动重试…");
                        scheduleHeartbeat(200);
                    }
                });
            }
        });
    }
    private void stopTransport(){
        generation++;connecting=false;probeRunning=false;transportVerified=false;
        Process p=tunnel;tunnel=null;if(p!=null)p.destroyForcibly();
        working(false);
    }
    private void disconnect(boolean show){
        connectionWanted=false;ui.removeCallbacks(heartbeat);ui.removeCallbacks(networkWake);stopTransport();
        recovery(false,"");
        if(reader!=null){reader.stopLoading();if(header!=null&&setupScroll!=null)showSettings();}
        if(show)setStatus("已断开。本机配对信息保留。");
    }
    @Override protected void onDestroy(){ui.removeCallbacks(shellApply);if(networkCallbackRegistered&&connectivity!=null){try{connectivity.unregisterNetworkCallback(networkCallback);}catch(RuntimeException ignored){}networkCallbackRegistered=false;}disconnect(false);workers.shutdownNow();if(filePicker!=null)filePicker.onReceiveValue(null);if(pendingMic!=null)pendingMic.deny();if(reader!=null)reader.destroy();super.onDestroy();}
}
