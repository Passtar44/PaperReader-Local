package com.paperreader.mobile;

import android.content.Context;
import android.webkit.WebResourceResponse;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;

final class ReaderShell {
    private final Context context;
    private final File root;
    private final String origin;
    private final String builtInVersion;
    ReaderShell(Context c,String origin){
        context=c;this.origin=origin;root=new File(c.getNoBackupFilesDir(),"reader-shell");root.mkdirs();
        String v="";
        try{v=new String(read(c.getAssets().open("reader/VERSION"),128),StandardCharsets.UTF_8).trim();}catch(IOException ignored){}
        builtInVersion=v;
        // A newer APK must never boot an older cached UI shell. Retire
        // only the static-shell pointer, not WebView documents or note data.
        android.content.SharedPreferences meta=c.getSharedPreferences("reader_shell_meta",Context.MODE_PRIVATE);
        if(!builtInVersion.equals(meta.getString("bundled_version",""))){
            try{writePointer("");meta.edit().putString("bundled_version",builtInVersion).apply();}catch(IOException ignored){}
        }
    }
    private static String relative(String path){return "/".equals(path)?"index.html":(path!=null&&path.startsWith("/")?path.substring(1):"");}
    private static boolean allowed(String n){
        return Arrays.asList("index.html","app.js","app.css","vendor/katex/katex.min.js","vendor/katex/katex.min.css").contains(n)||n.matches("vendor/katex/fonts/KaTeX_[A-Za-z0-9-]+\\.woff2");
    }
    boolean supports(String path){return allowed(relative(path));}
    File snapshot(){
        try{String v=new String(read(new FileInputStream(new File(root,"active")),128),StandardCharsets.UTF_8).trim();
            if(v.matches("[a-f0-9]{64}")){File d=new File(root,v);if(new File(d,"index.html").isFile()&&new File(d,"app.js").isFile()&&new File(d,"app.css").isFile())return d;}}
        catch(IOException ignored){}
        return null;
    }
    WebResourceResponse response(String path,File snap){
        String n=relative(path);if(!allowed(n))return null;
        try{
            InputStream in=snap!=null?new FileInputStream(new File(snap,n)):context.getAssets().open("reader/"+n);
            String mime=n.endsWith(".html")?"text/html":n.endsWith(".css")?"text/css":n.endsWith(".js")?"application/javascript":"font/woff2";
            Map<String,String> h=new HashMap<>();
            h.put("Cache-Control","no-store");h.put("X-Content-Type-Options","nosniff");h.put("Referrer-Policy","no-referrer");h.put("X-Frame-Options","DENY");
            h.put("Content-Security-Policy","default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
            return new WebResourceResponse(mime,n.endsWith(".woff2")?null:"utf-8",200,"OK",h,in);
        }catch(IOException e){return null;}
    }
    // Return 1 if a new complete shell is ready, 0 if already current,
    // -1 for a transient/integrity failure so the caller can retry shortly.
    synchronized int update(){
        File tmp=null;
        try{
            JSONObject manifest=new JSONObject(new String(fetch("/shell-manifest",50000),StandardCharsets.UTF_8));
            String version=manifest.getString("version");if(!version.matches("[a-f0-9]{64}"))return -1;
            File current=snapshot();String existing=current==null?builtInVersion:current.getName();
            if(version.equals(existing))return 0;
            if(version.equals(builtInVersion)){writePointer("");return 1;}
            JSONObject files=manifest.getJSONObject("files");if(files.length()<3||files.length()>100)return -1;
            if(!files.has("index.html")||!files.has("app.js")||!files.has("app.css"))return -1;
            File dest=new File(root,version);
            if(dest.isDirectory()&&new File(dest,"app.js").isFile()){writePointer(version);return 1;}
            tmp=new File(root,"incoming-"+UUID.randomUUID());if(!tmp.mkdir())return -1;
            int total=0;Iterator<String> it=files.keys();
            while(it.hasNext()){
                String name=it.next(),digest=files.getString(name);
                if(!allowed(name)||!digest.matches("[a-f0-9]{64}"))throw new IOException("manifest invalid");
                // Reuse verified unchanged static assets from the selected snapshot
                // or APK. Only actually changed files cross the remote tunnel.
                byte[] body=existingBytes(current,name,digest);
                if(body==null)body=fetch(name.equals("index.html")?"/":"/"+name,1800000);
                total+=body.length;if(total>3500000)throw new IOException("shell too large");
                if(!digest.equals(sha256(body)))throw new IOException("shell digest changed");
                File f=new File(tmp,name);f.getParentFile().mkdirs();try(FileOutputStream out=new FileOutputStream(f)){out.write(body);}
            }
            if(!tmp.renameTo(dest))return -1;
            tmp=null;writePointer(version);return 1;
        }catch(Exception ignored){return -1;}finally{if(tmp!=null)remove(tmp);}
    }
    private byte[] existingBytes(File current,String name,String digest){
        if(current!=null)try{byte[] b=read(new FileInputStream(new File(current,name)),1800000);if(digest.equals(sha256(b)))return b;}catch(Exception ignored){}
        try{byte[] b=read(context.getAssets().open("reader/"+name),1800000);if(digest.equals(sha256(b)))return b;}catch(Exception ignored){}
        return null;
    }
    private static String sha256(byte[] body)throws Exception{
        byte[] hash=MessageDigest.getInstance("SHA-256").digest(body);StringBuilder hex=new StringBuilder();
        for(byte b:hash)hex.append(String.format(Locale.ROOT,"%02x",b&255));return hex.toString();
    }
    private void writePointer(String v)throws IOException{
        File tmp=new File(root,"pointer.tmp");try(FileOutputStream out=new FileOutputStream(tmp)){out.write(v.getBytes(StandardCharsets.UTF_8));}
        if(!tmp.renameTo(new File(root,"active"))){tmp.delete();throw new IOException("shell pointer update failed");}
    }
    private byte[] fetch(String path,int max)throws IOException{
        HttpURLConnection c=(HttpURLConnection)new URL(origin+path).openConnection(Proxy.NO_PROXY);c.setConnectTimeout(1800);c.setReadTimeout(8000);c.setInstanceFollowRedirects(false);
        try{if(c.getResponseCode()!=200)throw new IOException("shell unavailable");return read(c.getInputStream(),max);}finally{c.disconnect();}
    }
    private static byte[] read(InputStream src,int max)throws IOException{
        try(InputStream in=src){ByteArrayOutputStream out=new ByteArrayOutputStream();byte[] b=new byte[8192];int n;while((n=in.read(b))!=-1){if(out.size()+n>max)throw new IOException("limit");out.write(b,0,n);}return out.toByteArray();}
    }
    private static void remove(File f){File[] children=f.listFiles();if(children!=null)for(File c:children)remove(c);f.delete();}
}
