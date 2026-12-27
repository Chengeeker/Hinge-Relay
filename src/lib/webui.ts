export const WEB_UI_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export const WEB_UI_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Hinge Relay</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7fb;--card:#fff;--text:#18181b;--muted:#636674;--border:#e4e6ee;--primary:#3b5bdb;--ok:#12b886;--warn:#f59f00;--danger:#e03131;--chip:#eef2ff}
@media(prefers-color-scheme:dark){:root{--bg:#0f1117;--card:#171a23;--text:#eceef4;--muted:#9aa0b2;--border:#262b38;--primary:#748ffc;--ok:#20c997;--warn:#fcc419;--danger:#ff6b6b;--chip:#1f2740}}
*{box-sizing:border-box}
body{margin:0;padding:24px 16px;background:var(--bg);color:var(--text);font:14px/1.55 system-ui,-apple-system,"Segoe UI","PingFang SC",sans-serif}
main{max-width:860px;margin:0 auto;display:grid;gap:16px}
.card{background:var(--card);border:1px solid var(--border);border-radius:16px;padding:20px}
h1{margin:0 0 4px;font-size:22px;display:flex;align-items:center;gap:10px}
h2{margin:0 0 12px;font-size:16px}
.muted{color:var(--muted);font-size:13px}
.dot{width:10px;height:10px;border-radius:99px;background:var(--ok);display:inline-block}
.dot.off{background:var(--muted)}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:12px}
.chip{background:var(--chip);color:var(--primary);border-radius:99px;padding:3px 10px;font-size:12px;font-weight:600}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-top:12px}
.stat{border:1px solid var(--border);border-radius:12px;padding:12px}
.stat b{display:block;font-size:18px;margin-top:2px}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
input{flex:1;min-width:200px;padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:transparent;color:var(--text);font:inherit}
button{padding:9px 14px;border-radius:10px;border:1px solid var(--border);background:var(--card);color:var(--text);font:inherit;font-weight:600;cursor:pointer}
button.primary{background:var(--primary);border-color:var(--primary);color:#fff}
button.danger{color:var(--danger);border-color:var(--danger)}
button:disabled{opacity:.55;cursor:default}
table{width:100%;border-collapse:collapse;margin-top:8px}
th,td{text-align:left;padding:10px 8px;border-bottom:1px solid var(--border);font-size:13px;vertical-align:middle}
th{color:var(--muted);font-weight:600}
.status{margin-top:10px;font-size:13px;white-space:pre-wrap;word-break:break-all}
.err{color:var(--danger)}
.ok{color:var(--ok)}
.hidden{display:none}
code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}
.box{margin-top:10px;padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:var(--bg);word-break:break-all;font:12px/1.5 ui-monospace,Consolas,monospace}
</style>
</head>
<body>
<main>
  <section class="card">
    <h1><span class="dot" id="healthDot"></span> Hinge Relay</h1>
    <div class="muted">自托管零知识加密中转服务 · 文件 / 实时状态 / 信令 / 桌面远控</div>
    <div class="grid">
      <div class="stat"><span class="muted">服务端版本</span><b id="ver">检查中…</b></div>
      <div class="stat"><span class="muted">协议版本</span><b id="apiVer">—</b></div>
      <div class="stat"><span class="muted">默认保留期</span><b id="ttl">—</b></div>
      <div class="stat"><span class="muted">服务器时间</span><b id="srvTime">—</b></div>
    </div>
    <div class="chips" id="caps"></div>
  </section>

  <section class="card">
    <h2>管理员面板</h2>
    <div id="loginBox">
      <p class="muted" style="margin:0 0 10px">可直接从电脑或手机 Hinge 的「设置 → Cloud Relay → 打开管理面板」一键免密进入；也可输入部署时的 <code>RELAY_ADMIN_TOKEN</code>。凭据仅保存在当前页面内存中，刷新即清空。</p>
      <div class="row">
        <input id="adminInput" type="password" placeholder="粘贴 RELAY_ADMIN_TOKEN" autocomplete="off">
        <button class="primary" id="unlockBtn">解锁管理</button>
      </div>
    </div>
    <div id="adminPanel" class="hidden">
      <div class="row" style="justify-content:space-between;margin-bottom:10px">
        <div class="row">
          <button class="primary" id="refreshBtn">刷新设备</button>
          <button id="inviteBtn">生成一次性授权码</button>
          <button id="cleanupBtn">清理过期对象</button>
        </div>
        <button id="lockBtn">锁定并清空令牌</button>
      </div>
      <div id="inviteBox" class="hidden">
        <div class="muted">可选：填入本地 <code>Relay 加密密钥</code>（仅在浏览器内拼装完整 <code>hinge-relay-setup://v2/</code> 导入包，不会上传到服务器）：</div>
        <div class="row" style="margin-top:6px">
          <input id="keyInput" type="password" placeholder="可选：32 字节 Base64URL 加密密钥" autocomplete="off">
          <button id="copyInviteBtn">复制结果</button>
        </div>
        <div class="box" id="inviteOut"></div>
      </div>
      <div style="overflow-x:auto;margin-top:8px">
        <table>
          <thead><tr><th>状态</th><th>设备</th><th>平台 / 版本</th><th>注册时间</th><th>操作</th></tr></thead>
          <tbody id="deviceRows"></tbody>
        </table>
      </div>
    </div>
    <div class="status" id="msg"></div>
  </section>
</main>
<script>
(()=>{
let adminToken="",lastInvite=null;
const $=id=>document.getElementById(id);
const setMsg=(t,cls="")=>{const el=$("msg");el.textContent=t;el.className="status "+cls;};
const fmtTime=s=>s?new Date(s*1000).toLocaleString():"—";
async function api(path,opt={}){
  const headers={"Content-Type":"application/json",...(opt.headers||{})};
  if(adminToken)headers["Authorization"]="Bearer "+adminToken;
  const res=await fetch(path,{...opt,headers});
  if(res.status===204)return null;
  const data=await res.json().catch(()=>({}));
  if(!res.ok)throw new Error(data.error||("HTTP "+res.status));
  return data;
}
async function loadHealth(){
  try{
    const h=await api("/v1/health");
    $("ver").textContent=h.relayVersion||"—";
    $("apiVer").textContent="v"+(h.apiVersion??"—");
    $("ttl").textContent=(h.maxTtlHours??"—")+" 小时";
    $("srvTime").textContent=fmtTime(h.serverTime);
    const caps=$("caps");caps.textContent="";
    (h.capabilities||[]).forEach(c=>{const s=document.createElement("span");s.className="chip";s.textContent=c;caps.appendChild(s);});
  }catch(e){
    $("healthDot").className="dot off";
    $("ver").textContent="异常";
    setMsg("无法读取 /v1/health："+e.message,"err");
  }
}
function renderDevices(items){
  const tb=$("deviceRows");tb.textContent="";
  if(!items.length){
    const tr=document.createElement("tr"),td=document.createElement("td");
    td.colSpan=5;td.className="muted";td.textContent="暂无已注册设备";tr.appendChild(td);tb.appendChild(tr);return;
  }
  items.forEach(d=>{
    const tr=document.createElement("tr");
    const st=document.createElement("td");
    const dot=document.createElement("span");dot.className="dot"+(d.online?"":" off");
    st.appendChild(dot);st.appendChild(document.createTextNode(d.online?" 在线":" 离线"));
    const nm=document.createElement("td");nm.textContent=d.name||"Hinge device";
    const idSub=document.createElement("div");idSub.className="muted";
    const code=document.createElement("code");code.textContent=(d.relayDeviceId||"").slice(0,12)+"…";idSub.appendChild(code);nm.appendChild(idSub);
    const pf=document.createElement("td");pf.textContent=(d.platform||"?")+" · "+(d.clientVersion||"?");
    const tm=document.createElement("td");tm.textContent=fmtTime(d.registeredAt);
    const op=document.createElement("td");
    const btn=document.createElement("button");btn.className="danger";btn.textContent="吊销";
    btn.onclick=async()=>{
      if(!confirm("确认吊销设备「"+(d.name||d.relayDeviceId)+"」？吊销后其令牌立即失效。"))return;
      try{await api("/v1/admin/devices/"+encodeURIComponent(d.relayDeviceId),{method:"DELETE"});setMsg("已吊销设备。","ok");await loadDevices();}
      catch(e){setMsg("吊销失败："+e.message,"err");}
    };
    op.appendChild(btn);
    tr.append(st,nm,pf,tm,op);tb.appendChild(tr);
  });
}
async function loadDevices(){
  const data=await api("/v1/admin/devices");
  renderDevices(data.items||[]);
}
function b64url(str){
  const bytes=new TextEncoder().encode(str);let bin="";
  bytes.forEach(b=>bin+=String.fromCharCode(b));
  return btoa(bin).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"");
}
function updateInviteOut(){
  if(!lastInvite)return;
  const k=$("keyInput").value.trim();
  const exp=fmtTime(lastInvite.expiresAt);
  if(k){
    const bundle="hinge-relay-setup://v2/"+b64url(JSON.stringify({endpoint:location.origin,key:k,inviteCode:lastInvite.inviteCode,expiresAt:lastInvite.expiresAt}));
    $("inviteOut").textContent=bundle;
  }else{
    $("inviteOut").textContent="授权码（有效期至 "+exp+"，单次使用）：\\n"+lastInvite.inviteCode;
  }
}
$("unlockBtn").onclick=async()=>{
  const v=$("adminInput").value.trim();if(!v)return setMsg("请输入 RELAY_ADMIN_TOKEN","err");
  adminToken=v;
  try{
    await loadDevices();
    $("adminInput").value="";$("loginBox").classList.add("hidden");$("adminPanel").classList.remove("hidden");
    setMsg("已解锁管理面板。","ok");
  }catch(e){adminToken="";setMsg("解锁失败："+e.message,"err");}
};
$("refreshBtn").onclick=async()=>{try{await loadDevices();setMsg("设备列表已刷新。","ok");}catch(e){setMsg(e.message,"err");}};
$("inviteBtn").onclick=async()=>{
  try{
    lastInvite=await api("/v1/admin/invites",{method:"POST",body:JSON.stringify({ttlSeconds:600})});
    $("inviteBox").classList.remove("hidden");updateInviteOut();
    setMsg("已生成一次性授权码（10 分钟有效、仅可使用一次）。","ok");
  }catch(e){setMsg("生成失败："+e.message,"err");}
};
$("keyInput").oninput=updateInviteOut;
$("copyInviteBtn").onclick=async()=>{
  try{await navigator.clipboard.writeText($("inviteOut").textContent);setMsg("已复制到剪贴板。","ok");}
  catch{setMsg("复制失败，请手动全选复制。","err");}
};
$("cleanupBtn").onclick=async()=>{
  try{await api("/v1/admin/cleanup",{method:"POST"});setMsg("已执行一轮过期对象清理。","ok");}
  catch(e){setMsg("清理失败："+e.message,"err");}
};
$("lockBtn").onclick=()=>{
  adminToken="";lastInvite=null;$("keyInput").value="";$("deviceRows").textContent="";
  $("inviteBox").classList.add("hidden");$("adminPanel").classList.add("hidden");$("loginBox").classList.remove("hidden");
  setMsg("已锁定并清空内存中的令牌。");
};
async function tryTicketLogin(){
  const m=/^#ticket=([A-Za-z0-9_-]{32,128})$/.exec(location.hash||"");
  if(!m)return;
  history.replaceState(null,"",location.pathname+location.search);
  setMsg("正在使用 Hinge 一次性票据登录管理面板…");
  try{
    const res=await fetch("/v1/admin/exchange",{method:"POST",headers:{"Authorization":"Bearer "+m[1]}});
    const data=await res.json().catch(()=>({}));
    if(!res.ok||!data.sessionToken)throw new Error(data.error||("HTTP "+res.status));
    adminToken=data.sessionToken;
    await loadDevices();
    $("loginBox").classList.add("hidden");$("adminPanel").classList.remove("hidden");
    setMsg("已通过 Hinge 一键免密进入管理面板（30 分钟有效）。","ok");
  }catch(e){adminToken="";setMsg("一次性票据登录失败："+e.message,"err");}
}
loadHealth();
tryTicketLogin();
})();
</script>
</body>
</html>
`;
