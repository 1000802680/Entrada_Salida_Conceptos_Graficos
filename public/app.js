const app = document.querySelector('#app');
const toastNode = document.querySelector('#toast');
const state = { token: localStorage.getItem('attendance_token'), user: null, tab: 'scan', workers: [], events: [], users: [], report: [], scanner: null };
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtTime = value => value ? new Intl.DateTimeFormat('es-CO',{timeZone:'America/Bogota',hour:'2-digit',minute:'2-digit'}).format(new Date(value)) : '—';
const fmtDate = value => value ? new Intl.DateTimeFormat('es-CO',{timeZone:'America/Bogota',year:'numeric',month:'short',day:'numeric'}).format(new Date(`${value}T12:00:00-05:00`)) : '—';
function toast(message){toastNode.textContent=message;toastNode.classList.add('show');setTimeout(()=>toastNode.classList.remove('show'),2800)}
async function api(path, options={}){
  const headers={'content-type':'application/json',...(state.token?{authorization:`Bearer ${state.token}`}:{})};
  const response=await fetch(`/api/${path}`,{...options,headers:{...headers,...options.headers}});
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(data.error||'No se pudo completar la solicitud.');
  return data;
}
function setSession(data){state.token=data.token;state.user=data.user;localStorage.setItem('attendance_token',data.token)}
function logout(){state.token=null;state.user=null;localStorage.removeItem('attendance_token');stopScanner();render()}
async function render(){
  try{
    if(!state.token){const status=await api('health');renderAuth(status.setupAvailable);return}
    state.user=await api('me');
    renderDashboard();
  }catch(error){if(state.token){logout();renderAuth(false)}else renderAuth(false)}
}
async function renderAuth(forceSetup){
  let setup=forceSetup;
  if(setup===undefined){try{await api('health');setup=false}catch{setup=false}}
  app.innerHTML=`<section class="auth-wrap"><div class="auth-card"><div class="brand-mark">✓</div><div class="eyebrow">Control de asistencia</div><h1>${setup?'Crear entidad':'Bienvenido'}</h1><p class="muted">${setup?'Registra la entidad y su cuenta administradora para iniciar.':'Inicia sesión para registrar asistencia y consultar el panel.'}</p><div id="auth-error"></div><form id="auth-form" class="form">${setup?'<label class="field">Clave inicial<input name="setupKey" type="password" required autocomplete="off" placeholder="La clave configurada en Cloudflare"></label>':''}${setup?'<label class="field">Nombre de la entidad<input name="entityName" required autocomplete="organization" placeholder="Ej. Taller Central"></label>':''}${setup?'<label class="field">Tu nombre<input name="name" required autocomplete="name" placeholder="Nombre del administrador"></label>':''}<label class="field">Correo electrónico<input name="email" type="email" required autocomplete="username" placeholder="nombre@empresa.com"></label><label class="field">Contraseña<input name="password" type="password" required minlength="${setup?10:1}" autocomplete="${setup?'new-password':'current-password'}" placeholder="${setup?'Mínimo 10 caracteres':'Tu contraseña'}"></label><button class="primary full">${setup?'Crear administrador':'Iniciar sesión'}</button></form>${setup?'<p class="notice">La clave inicial está en Cloudflare. Guarda tu contraseña en un lugar seguro.</p>':''}</div></section>`;
  document.querySelector('#auth-form').addEventListener('submit',async e=>{e.preventDefault();const body=Object.fromEntries(new FormData(e.currentTarget));const error=document.querySelector('#auth-error');try{const result=await api(setup?'setup':'login',{method:'POST',body:JSON.stringify(body)});setSession(result);render()}catch(err){error.innerHTML=`<div class="error">${esc(err.message)}</div>`}});
}
async function loadData(){
  const [workers,events,report,users]=await Promise.all([api('workers'),api('events'),api('export'),state.user.role==='admin'?api('users'):Promise.resolve([])]);
  state.workers=workers;state.events=events;state.report=report;state.users=users;
}
async function renderDashboard(){
  try{if(state.user.role==='admin')await loadData();else{state.events=await api('events');state.workers=[];state.users=[];state.report=[]}}catch(error){app.innerHTML=`<div class="auth-wrap"><div class="auth-card"><h1>No se pudo cargar</h1><p class="error">${esc(error.message)}</p><button class="primary" onclick="location.reload()">Reintentar</button></div></div>`;return}
  const isAdmin=state.user.role==='admin';
  const tabs=isAdmin?[['scan','Registrar'],['workers','Trabajadores'],['report','Reporte'],['users','Usuarios']]:[['scan','Registrar']];
  app.innerHTML=`<div class="app-shell"><header class="topbar"><div class="brand"><div class="brand-mark">✓</div><div><div class="brand-name">Control de asistencia</div><div class="brand-sub">${esc(state.user.entityName)}</div></div></div><div class="user-actions"><span class="user-name">${esc(state.user.name)}</span><button class="link-button" id="logout">Cerrar sesión</button></div></header><div class="content"><div class="page-heading"><div><h1>${state.tab==='scan'?'Registro diario':state.tab==='workers'?'Trabajadores':state.tab==='report'?'Horas trabajadas':'Usuarios del sistema'}</h1><p>${state.tab==='scan'?'Escanea el QR para registrar la entrada o la salida.':state.tab==='report'?'Consulta las jornadas y descarga el reporte.':'Administra el acceso y la información de tu equipo.'}</p></div></div><nav class="tabs">${tabs.map(([key,label])=>`<button class="tab ${state.tab===key?'active':''}" data-tab="${key}">${label}</button>`).join('')}</nav><div id="view">${renderView()}</div></div></div>`;
  document.querySelector('#logout').onclick=logout;
  document.querySelectorAll('[data-tab]').forEach(button=>button.onclick=()=>{state.tab=button.dataset.tab;stopScanner();renderDashboard()});
  bindView();
}
function renderView(){
  if(state.tab==='scan')return `<div class="scan-layout"><section class="panel"><div class="panel-head"><div><h2>Escáner de QR</h2><p>Permite el acceso a la cámara cuando el navegador lo solicite.</p></div></div><div id="reader" class="scanner-box"><div class="scanner-placeholder"><strong>Listo para escanear</strong>Presiona “Activar cámara” o escribe el código manualmente.</div></div><div class="scanner-controls"><button class="primary" id="start-scan">Activar cámara</button><button class="secondary" id="stop-scan" disabled>Detener</button></div><div class="manual-row"><input id="manual-token" placeholder="Código del QR" autocomplete="off"><button class="secondary" id="manual-submit">Registrar</button></div><p class="notice">El primer escaneo registra entrada; el segundo, salida.</p></section><section class="panel"><div class="panel-head"><div><h2>Actividad reciente</h2><p>Últimos registros realizados por el equipo.</p></div></div>${eventTable(state.events.slice(0,8))}</section></div>`;
  if(state.tab==='workers')return `<div class="columns"><section class="panel"><div class="panel-head"><div><h2>Agregar trabajador</h2><p>El QR se genera después de guardar.</p></div></div><form id="worker-form" class="form"><label class="field">Nombre completo<input name="name" required maxlength="120" placeholder="Nombre y apellidos"></label><label class="field">Número de cédula<input name="cedula" required maxlength="30" inputmode="numeric" placeholder="Número de documento"></label><button class="primary">Guardar trabajador</button></form></section><section class="panel"><div class="panel-head"><div><h2>Equipo registrado</h2><p>${state.workers.length} personas activas</p></div><input class="search" id="worker-search" placeholder="Buscar por nombre o cédula"></div><div id="worker-table">${workerTable(state.workers)}</div></section></div>`;
  if(state.tab==='report')return `<section class="panel"><div class="panel-head"><div><h2>Resumen por jornada</h2><p>Horas calculadas entre entrada y salida, en hora de Colombia.</p></div><div class="download-row"><input class="search" id="report-search" placeholder="Buscar"><button class="secondary" id="download-csv">Descargar CSV</button></div></div>${reportTable(state.report)}</section>`;
  return `<section class="panel"><div class="panel-head"><div><h2>Crear cuenta de operador</h2><p>Los operadores pueden escanear QR y ver los registros.</p></div></div><form id="user-form" class="form inline"><label class="field">Nombre<input name="name" required placeholder="Nombre del operador"></label><label class="field">Correo<input name="email" type="email" required placeholder="operador@empresa.com"></label><label class="field">Contraseña<input name="password" type="password" required minlength="10" placeholder="Mínimo 10 caracteres"></label><button class="primary">Crear usuario</button></form><div style="margin-top:26px"><h2>Usuarios activos</h2>${userTable(state.users)}</div></section>`;
}
function eventTable(events){if(!events.length)return '<div class="empty">Todavía no hay registros de asistencia.</div>';return `<div class="table-wrap"><table><thead><tr><th>Persona</th><th>Cédula</th><th>Evento</th><th>Hora</th><th>Registró</th></tr></thead><tbody>${events.map(e=>`<tr><td>${esc(e.workerName)}</td><td>${esc(e.cedula)}</td><td><span class="badge">${esc(e.type)}</span></td><td>${fmtTime(e.occurredAt)}</td><td>${esc(e.operatorName)}</td></tr>`).join('')}</tbody></table></div>`}
function workerTable(workers){if(!workers.length)return '<div class="empty">Agrega la primera persona del equipo.</div>';return `<div class="table-wrap"><table><thead><tr><th>Nombre</th><th>Cédula</th><th>QR</th></tr></thead><tbody>${workers.map(w=>`<tr><td>${esc(w.name)}</td><td>${esc(w.cedula)}</td><td><button class="secondary show-qr" data-id="${esc(w.id)}">Ver / imprimir</button></td></tr>`).join('')}</tbody></table></div>`}
function userTable(users){if(!users.length)return '<div class="empty">Aún no hay operadores.</div>';return `<div class="table-wrap"><table><thead><tr><th>Nombre</th><th>Correo</th><th>Rol</th></tr></thead><tbody>${users.map(u=>`<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td><span class="badge">${esc(u.role==='admin'?'Administrador':'Operador')}</span></td></tr>`).join('')}</tbody></table></div>`}
function reportTable(report){if(!report.length)return '<div class="empty">No hay datos para mostrar.</div>';return `<div class="table-wrap"><table id="report-table"><thead><tr><th>Fecha</th><th>Trabajador</th><th>Cédula</th><th>Entrada</th><th>Salida</th><th>Horas</th><th>Estado</th></tr></thead><tbody>${report.map(r=>`<tr><td>${fmtDate(r.date)}</td><td>${esc(r.name)}</td><td>${esc(r.cedula)}</td><td>${fmtTime(r.entry)}</td><td>${fmtTime(r.exit)}</td><td>${r.hours===''?'—':Number(r.hours).toFixed(2)}</td><td><span class="badge ${r.status==='Completo'?'':'incomplete'}">${esc(r.status)}</span></td></tr>`).join('')}</tbody></table></div>`}
function bindView(){
  if(state.tab==='scan'){
    document.querySelector('#start-scan').onclick=startScanner;document.querySelector('#stop-scan').onclick=stopScanner;
    document.querySelector('#manual-submit').onclick=()=>submitScan(document.querySelector('#manual-token').value);
    document.querySelector('#manual-token').addEventListener('keydown',e=>{if(e.key==='Enter')submitScan(e.currentTarget.value)});
  }
  if(state.tab==='workers'){
    document.querySelector('#worker-form').onsubmit=async e=>{e.preventDefault();try{const result=await api('workers',{method:'POST',body:JSON.stringify(Object.fromEntries(new FormData(e.currentTarget)))});toast('Trabajador guardado.');state.workers.unshift(result);renderDashboard()}catch(err){toast(err.message)}};
    document.querySelector('#worker-search').oninput=e=>{const q=e.target.value.toLowerCase();document.querySelector('#worker-table').innerHTML=workerTable(state.workers.filter(w=>`${w.name} ${w.cedula}`.toLowerCase().includes(q)));bindQrButtons()};bindQrButtons();
  }
  if(state.tab==='users')document.querySelector('#user-form').onsubmit=async e=>{e.preventDefault();try{await api('users',{method:'POST',body:JSON.stringify(Object.fromEntries(new FormData(e.currentTarget)))});toast('Cuenta creada.');renderDashboard()}catch(err){toast(err.message)}};
  if(state.tab==='report'){
    document.querySelector('#download-csv').onclick=downloadCsv;
    document.querySelector('#report-search').oninput=e=>{document.querySelectorAll('#report-table tbody tr').forEach(row=>row.hidden=!row.innerText.toLowerCase().includes(e.target.value.toLowerCase()))};
  }
}
function bindQrButtons(){document.querySelectorAll('.show-qr').forEach(b=>b.onclick=()=>showQr(b.dataset.id))}
async function showQr(workerId){try{const info=await api(`workers/${workerId}/qr`);const modal=document.createElement('div');modal.className='qr-modal';modal.innerHTML=`<section class="qr-card"><div class="eyebrow">Código personal</div><h2>${esc(info.name)}</h2><p class="muted">Cédula ${esc(info.cedula)}</p><div id="qrcode"></div><div class="modal-actions"><button class="primary" id="print-qr">Imprimir</button><button class="secondary" id="close-qr">Cerrar</button></div></section>`;document.body.append(modal);if(window.QRCode)new QRCode(modal.querySelector('#qrcode'),{text:info.token,width:220,height:220,correctLevel:QRCode.CorrectLevel.M});else modal.querySelector('#qrcode').textContent=info.token;modal.querySelector('#close-qr').onclick=()=>modal.remove();modal.onclick=e=>{if(e.target===modal)modal.remove()};modal.querySelector('#print-qr').onclick=()=>window.print()}catch(e){toast(e.message)}}
async function startScanner(){
  if(!window.Html5Qrcode){toast('No cargó el lector QR. Puedes ingresar el código manualmente.');return}
  try{state.scanner=new Html5Qrcode('reader');await state.scanner.start({facingMode:'environment'},{fps:10,qrbox:{width:230,height:230}},async decoded=>{await stopScanner();await submitScan(decoded)},()=>{});document.querySelector('#start-scan').disabled=true;document.querySelector('#stop-scan').disabled=false}catch(e){toast('No se pudo activar la cámara. Revisa los permisos del navegador.')}}
async function stopScanner(){if(state.scanner){try{if(state.scanner.isScanning)await state.scanner.stop();state.scanner.clear()}catch{}state.scanner=null}const stop=document.querySelector('#stop-scan'),start=document.querySelector('#start-scan');if(stop)stop.disabled=true;if(start)start.disabled=false}
async function submitScan(token){if(!token.trim())return toast('Escribe o escanea el código QR.');try{const event=await api('scan',{method:'POST',body:JSON.stringify({token:token.trim()})});toast(`${event.workerName}: ${event.type} registrada a las ${fmtTime(event.occurredAt)}.`);await renderDashboard()}catch(e){toast(e.message)}}
function downloadCsv(){const rows=state.report.map(r=>[r.date,r.name,r.cedula,r.entry?fmtTime(r.entry):'',r.exit?fmtTime(r.exit):'',r.hours===''?'':Number(r.hours).toFixed(2),r.status]);const formulaSafe=value=>{const text=String(value??'');return /^[\s\u0000-\u001f]*[=+\-@]/.test(text)?`'${text}`:text};const data=[['Fecha','Trabajador','Cédula','Entrada','Salida','Horas','Estado'],...rows].map(row=>row.map(v=>`"${formulaSafe(v).replace(/"/g,'""')}"`).join(';')).join('\r\n');const blob=new Blob(['\ufeff'+data],{type:'text/csv;charset=utf-8'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='reporte-asistencia.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),0)}
render();

