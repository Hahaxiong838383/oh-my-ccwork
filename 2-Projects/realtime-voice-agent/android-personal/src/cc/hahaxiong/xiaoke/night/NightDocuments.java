package cc.hahaxiong.xiaoke.night;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.pdf.PdfRenderer;
import android.graphics.pdf.content.PdfPageTextContent;
import android.net.Uri;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import android.widget.ImageView;

import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/** A single immutable selection in this Activity. Text goes to the private room only after confirmation. */
final class NightDocuments {
    static final int REQUEST = 4107;
    private final Activity activity;
    private final WebView web;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private volatile boolean picking;
    private volatile boolean closed;
    private int pickerTicket;
    private String pickerId;
    private final AtomicInteger generation=new AtomicInteger();
    // Accessed on the single file worker.
    private ParcelFileDescriptor selected;
    private String version = "";

    NightDocuments(Activity activity, WebView web) {this.activity=activity;this.web=web;}
    boolean isPicking() {return picking;}

    @JavascriptInterface public void choose(String id) {
        if (id==null || !id.matches("[a-f0-9]{32}")) return;
        final int ticket=generation.incrementAndGet();
        activity.runOnUiThread(() -> {
            if (closed || generation.get()!=ticket) return;
            if (picking) {emit(ticket,id,"error",JSONObject.quote("上一次选取尚未结束，请返回后重试。"));return;}
            if (Build.VERSION.SDK_INT < 35) {emit(ticket,id,"error",JSONObject.quote("此设备的 PDF 文本读取需要 Android 15 或更新版本。")); return;}
            Intent open=new Intent(Intent.ACTION_OPEN_DOCUMENT);
            open.addCategory(Intent.CATEGORY_OPENABLE);
            open.setType("application/pdf");
            pickerTicket=ticket;pickerId=id;picking=true;
            try {activity.startActivityForResult(open,REQUEST);}
            catch (RuntimeException e) {picking=false;pickerId=null;emit(ticket,id,"error",JSONObject.quote("无法打开系统文件选择器。"));}
        });
    }
    void result(int resultCode, Intent data) {
        if (!picking) return;
        final int ticket=pickerTicket;
        final String id=pickerId;
        picking=false;pickerId=null;
        if (closed || generation.get()!=ticket) return;
        Uri uri=data==null?null:data.getData();
        if (resultCode!=Activity.RESULT_OK || uri==null || !"content".equals(uri.getScheme())) {
            emit(ticket,id,"cancelled","null");return;
        }
        io.execute(() -> {
            ParcelFileDescriptor copy=null;
            try {
                String name="选中的文件.pdf";
                try(Cursor c=activity.getContentResolver().query(uri,new String[]{OpenableColumns.DISPLAY_NAME},null,null,null)) {
                    if(c!=null && c.moveToFirst() && !c.isNull(0)) name=c.getString(0);
                }
                name=name.substring(0,Math.min(160,name.length()));
                MessageDigest sha=MessageDigest.getInstance("SHA-256");
                File file=File.createTempFile("night-doc-",null,activity.getCacheDir());
                try {
                    try (InputStream input=activity.getContentResolver().openInputStream(uri);
                         FileOutputStream out=new FileOutputStream(file)) {
                        copy=ParcelFileDescriptor.open(file,ParcelFileDescriptor.MODE_READ_ONLY);
                        if(!file.delete()) throw new IOException();
                        if(input==null) throw new IOException();
                        byte[] buffer=new byte[16384]; int n,total=0;
                        while((n=input.read(buffer))!=-1){
                            total+=n;
                            if(total>12*1024*1024 || generation.get()!=ticket) throw new IOException();
                            out.write(buffer,0,n);sha.update(buffer,0,n);
                        }
                    }
                } finally {if(file.exists()) file.delete();}
                StringBuilder digest=new StringBuilder();
                for(byte b:sha.digest()) digest.append(String.format(java.util.Locale.ROOT,"%02x",b & 255));
                String hash=digest.toString();
                JSONObject payload=new JSONObject().put("name",name).put("version",hash);
                JSONArray pages=new JSONArray();
                try(PdfRenderer pdf=new PdfRenderer(ParcelFileDescriptor.dup(copy.getFileDescriptor()))){
                    if(pdf.getPageCount()<1 || pdf.getPageCount()>150) throw new IOException();
                    int bytes=0;
                    for(int i=0;i<pdf.getPageCount();i++){
                        if(generation.get()!=ticket) return;
                        try(PdfRenderer.Page page=pdf.openPage(i)){
                            StringBuilder pageText=new StringBuilder();
                            for(PdfPageTextContent block:page.getTextContents()){
                                String text=block.getText();
                                bytes+=text.getBytes(StandardCharsets.UTF_8).length+1;
                                if(bytes>240000)throw new IOException();
                                if(pageText.length()>0)pageText.append('\n');
                                pageText.append(text);
                            }
                            pages.put(pageText.toString());
                        }
                    }
                }
                if(generation.get()!=ticket) return;
                closeFile(); selected=copy; copy=null; version=hash;
                emit(ticket,id,"preview",payload.put("pages",pages).toString());
            } catch(Exception e) {
                emit(ticket,id,"error",JSONObject.quote("无法读取这份 PDF。请选可读取的 PDF，最多 150 页、12 MB。"));
            } finally {if(copy!=null)try{copy.close();}catch(IOException ignored){}}
        });
    }
    @JavascriptInterface public void showPage(String expected, int number) {
        if(closed || number<1 || number>150 || expected==null) return;
        io.execute(()->{
            if (!expected.equals(version) || selected==null){emit(generation.get(),null,"pageError",JSONObject.quote("引用的文件版本已关闭。"));return;}
            int ticket=generation.get();
            try(PdfRenderer pdf=new PdfRenderer(ParcelFileDescriptor.dup(selected.getFileDescriptor()));
                PdfRenderer.Page page=pdf.openPage(number-1)){
                float scale=Math.min(1200f/Math.max(1,page.getWidth()),1800f/Math.max(1,page.getHeight()));
                Bitmap bmp=Bitmap.createBitmap(Math.max(1,(int)(page.getWidth()*scale)),Math.max(1,(int)(page.getHeight()*scale)),Bitmap.Config.ARGB_8888);
                bmp.eraseColor(Color.WHITE);
                page.render(bmp,null,null,PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
                activity.runOnUiThread(()->{
                    if(closed || ticket!=generation.get() || activity.isFinishing()){bmp.recycle();return;}
                    ImageView pageView=new ImageView(activity);
                    pageView.setAdjustViewBounds(true);pageView.setImageBitmap(bmp);
                    AlertDialog dialog=new AlertDialog.Builder(activity).setTitle("原文 · 第 "+number+" 页").setView(pageView).setPositiveButton("关闭",null).create();
                    dialog.setOnDismissListener(ignored->{pageView.setImageDrawable(null);bmp.recycle();});
                    dialog.show();
                });
            }catch(Exception e){emit(ticket,null,"pageError",JSONObject.quote("无法打开引用页。"));}
        });
    }
    @JavascriptInterface public void clear() {
        if(closed)return;
        generation.incrementAndGet();io.execute(this::closeFile);
    }
    void close() {if(closed)return;closed=true;generation.incrementAndGet();io.execute(this::closeFile);io.shutdown();}
    private void closeFile() {
        if(selected!=null)try{selected.close();}catch(IOException ignored){}
        selected=null;version="";
    }
    private void emit(int ticket,String id,String type,String json){
        activity.runOnUiThread(()->{
            if(!closed && generation.get()==ticket)web.evaluateJavascript("window.NightDocuments?.nativeEvent("+JSONObject.quote(type)+",JSON.parse("+JSONObject.quote(json)+"),"+(id==null?"null":JSONObject.quote(id))+")",null);
        });
    }
}
