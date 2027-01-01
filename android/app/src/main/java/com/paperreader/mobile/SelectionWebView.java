package com.paperreader.mobile;

import android.content.Context;
import android.graphics.Rect;
import android.view.ActionMode;
import android.view.Menu;
import android.view.MenuItem;
import android.view.View;
import android.webkit.WebView;
import android.widget.Toast;
import java.util.function.BooleanSupplier;

/** Delegates Chromium/System text selection, adding one application action. */
final class SelectionWebView extends WebView {
    private static final int ANNOTATE_ID=0x50720001;
    private final BooleanSupplier allowed;
    SelectionWebView(Context context,BooleanSupplier allowed){super(context);this.allowed=allowed;}
    @Override public ActionMode startActionMode(ActionMode.Callback callback){
        return super.startActionMode(wrap(callback));
    }
    @Override public ActionMode startActionMode(ActionMode.Callback callback,int type){
        return super.startActionMode(wrap(callback),type);
    }
    private ActionMode.Callback wrap(ActionMode.Callback callback){
        if(callback==null || callback instanceof SelectionCallback)return callback;
        return new SelectionCallback(callback);
    }
    private final class SelectionCallback extends ActionMode.Callback2 {
        private final ActionMode.Callback delegate;
        private boolean ended=false;
        SelectionCallback(ActionMode.Callback delegate){this.delegate=delegate;}
        private boolean addAction(Menu menu){
            if(!allowed.getAsBoolean())return false;
            if(menu.findItem(ANNOTATE_ID)!=null)return false;
            MenuItem item=menu.add(0,ANNOTATE_ID,0,"批注");
            item.setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS);
            return true;
        }
        @Override public boolean onCreateActionMode(ActionMode mode,Menu menu){
            boolean created=delegate.onCreateActionMode(mode,menu);
            if(created)addAction(menu);
            return created;
        }
        @Override public boolean onPrepareActionMode(ActionMode mode,Menu menu){
            boolean changed=delegate.onPrepareActionMode(mode,menu);
            return addAction(menu)||changed;
        }
        @Override public boolean onActionItemClicked(ActionMode mode,MenuItem item){
            if(item.getItemId()!=ANNOTATE_ID)return delegate.onActionItemClicked(mode,item);
            if(ended||!allowed.getAsBoolean())return true;
            evaluateJavascript("(typeof window.paperreaderAnnotateSelection==='function' && window.paperreaderAnnotateSelection())", result->{
                if(ended)return;
                if("true".equals(result))mode.finish();
                else Toast.makeText(getContext(),"请选择论文标题或正文",Toast.LENGTH_SHORT).show();
            });
            return true;
        }
        @Override public void onDestroyActionMode(ActionMode mode){
            ended=true;delegate.onDestroyActionMode(mode);
        }
        @Override public void onGetContentRect(ActionMode mode,View view,Rect outRect){
            if(delegate instanceof ActionMode.Callback2)
                ((ActionMode.Callback2)delegate).onGetContentRect(mode,view,outRect);
            else super.onGetContentRect(mode,view,outRect);
        }
    }
}
