(() => {
  'use strict';
  const get=id=>document.getElementById(id);
  const status=text=>{get('pdf-status').textContent=text;};
  let pending=null, selected=null, transfer=null, revision=0;
  let pickerId=null;
  const uid=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)), b=>b.toString(16).padStart(2,'0')).join('');
  function controls(){
    get('pdf-confirm').hidden=!pending;
    get('pdf-clear').hidden=!(pending || selected);
    get('pdf-select').disabled=!!transfer || !!pickerId;
    get('pdf-confirm').disabled=!!transfer;
  }
  function nativeClear(){window.NightPdf?.clear();}
  function reset(){
    ++revision;
    if(transfer)transfer.finish(null);
    selected=null;pending=null;pickerId=null;nativeClear();controls();status('');
  }
  function request(id,send){
    return new Promise(resolve=>{
      const timer=setTimeout(()=>finish(null),8000);
      function finish(data){clearTimeout(timer);transfer=null;controls();resolve(data);}
      transfer={id,finish};controls();
      send().then(sent=>{if(!sent && transfer?.id===id)finish(null);},()=>{if(transfer?.id===id)finish(null);});
    });
  }
  function chunks(text){
    const result=[];let chars='',bytes=0;
    for(const char of text){
      const code=char.codePointAt(0);
      const n=code<128?1:code<2048?2:code<65536?3:4;
      if(bytes+n>5600){result.push(chars);chars='';bytes=0;}
      chars+=char;bytes+=n;
    }
    if(chars)result.push(chars);
    return result;
  }
  async function clear(){
    if(transfer)return false;
    if(selected){
      const id=uid();
      const reply=await request(id,()=>Voice.sendInputFrame({type:'document_clear',id}));
      if(!reply?.cleared){status('取消选择尚未收到服务端确认，请重试或结束通话。');return false;}
    }
    reset();return true;
  }
  get('pdf-select').onclick=async()=>{
    if(!window.NightPdf || !window.Voice?.documentReady()){status('请先在手机上开启通话或文字会话。');return;}
    if((selected || pending) && !await clear())return;
    if(pickerId)return;
    const id=uid();
    pickerId=id;controls();
    const ready=await Voice.prepareDocumentPicker('pdf');
    if(pickerId!==id)return;
    if(!ready || !Voice.documentReady()){
      pickerId=null;controls();status('暂时无法暂停采集，请稍后选择。');return;
    }
    window.NightPdf.choose(id);
  };
  get('pdf-clear').onclick=()=>void clear();
  get('pdf-confirm').onclick=async()=>{
    if(!pending || transfer)return;
    if(!Voice.documentReady()){status('通话连接中断，恢复后请再次确认发送。');return;}
    const file=pending,id=uid(),serial=revision;
    const parts=chunks(JSON.stringify(file));
    if(parts.length>180){status('文件可读文字过多，请选择较短的 PDF。');return;}
    status('正在将所选文件的文字发送至本通私人服务…');
    const reply=await request(id,async()=>{
      for(const [index,chunk] of parts.entries()){
        if(serial!==revision || transfer?.id!==id || !await Voice.sendInputFrame({type:'document_chunk',id,index,total:parts.length,chunk}))return false;
      }
      return Voice.sendInputFrame({type:'document_commit',id});
    });
    if(serial!==revision)return;
    // A lost ACK can follow a completed server write. Keep a local reference so that Cancel
    // requests revocation even in that case, or let the owner retry the same immutable file.
    selected={version:file.version,name:file.name};
    if(reply?.version!==file.version){status('服务端尚未确认文件，可重试或取消选择。');controls();return;}
    pending=null;controls();status(file.name+' · 已接入本通，可语音或打字提问。');
  };
  window.NightDocuments={
    isPicking:()=>!!pickerId,
    finish(reason){
      const hadFile=!!(pickerId || pending || selected || transfer);
      reset();
      if(hadFile && reason)status('本通话已结束。如需继续使用文件，请在新通话重新选择。');
    },
    nativeEvent(type,data,id){
      if(type==='pageError'){status(String(data));return;}
      if(!pickerId || id!==pickerId)return;
      pickerId=null;
      if(type==='preview' && /^[a-f0-9]{64}$/.test(data?.version) && Array.isArray(data.pages)){
        pending=data;
        const preview=data.pages.find(page=>typeof page==='string' && page.trim()) || '未提取到文字，可能是扫描件。';
        status(data.name+' · '+data.pages.length+' 页\n'+preview.slice(0,140));
      }else if(type==='error')status(String(data));
      else if(type==='cancelled')status('已取消选取。');
      controls();
    },
    citation(doc,list){
      if(doc?.cleared){reset();return false;}
      if(!selected || doc?.version!==selected.version || !Number.isInteger(doc.page) || !doc.quote)return false;
      const row=document.createElement('li'),button=document.createElement('button');
      button.type='button';button.className='mode-chip';button.textContent=selected.name+' · 第 '+doc.page+' 页';
      button.onclick=()=>window.NightPdf?.showPage(doc.version,doc.page);
      row.appendChild(button);list.appendChild(row);return true;
    },
  };
  Voice.registerOutputHandler('document_result',f=>{if(transfer?.id===f.id)transfer.finish(f.ok?f.document:null);});
  controls();
})();
