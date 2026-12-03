// Usage: node show-panel.mts <temporary Vite build> <screenshot directory>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import type { ServerOptions } from 'node:https';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import cdp from './cdp.js';
import { createIsolatedZmx } from '../../../tests/helpers/isolated-zmx.mts';
import { stopChild } from '../../../tests/helpers/stop-child.mts';

const require = createRequire(import.meta.url), root = path.resolve(import.meta.dirname, '../../..');
const [build, out] = process.argv.slice(2);
assert(build && out);
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'hare-show-')), home = path.join(dir,'alice');
const workspace = path.join(home,'training'), board = path.join(workspace,'board');
const file = (name: string, value: string) => fs.writeFileSync(path.join(workspace,name),value);
fs.mkdirSync(board,{recursive:true});
fs.mkdirSync(out,{recursive:true});
Object.assign(process.env, {HOME:home,HARE_HOME:path.join(home,'.hare'),DB_PATH:path.join(dir,'users.db'),
  CLAUDE_HOOKS_FEISHU_IPC_DIR:path.join(dir,'ipc'),JWT_SECRET:randomBytes(32).toString('hex')});
for(const key of ['TMUX','TMUX_PANE','ZMX_SESSION','CODEX_HOME','CLAUDE_CONFIG_DIR']) delete process.env[key];
const zmx = createIsolatedZmx(); assert(zmx);
zmx.useInProcess();
const log = fs.openSync(path.join(dir,'services.log'),'a');
const cleanup: Array<() => any> = [() => fs.rmSync(dir,{recursive:true,force:true}),()=>fs.closeSync(log),()=>zmx.kill()];
async function until<T>(fn:()=>Promise<T>|T, label:string, ms=15000):Promise<T> {
  const end = Date.now()+ms;
  while(Date.now()<end){const value=await fn(); if(value)return value; await cdp.sleep(35);}
  throw new Error('Timed out: '+label);
}
let diagnostic: (()=>Promise<unknown>)|undefined;
// Closed panels and unselected tabs stay mounted; only what is on screen counts.
const content=(kind='')=>"[...document.querySelectorAll('[data-show-content"+(kind&&'='+kind)+"]')].find(e=>getComputedStyle(e).visibility==='visible')";
try {
  const auth=require('../../../packages/server/auth'),tokens=require('../../../packages/server/machine-tokens'),owners=require('../../../packages/server/session-owners');
  const password=randomBytes(20).toString('hex');
  await auth.createUser('alice',password,'admin'); await auth.createUser('bob',password);
  await tokens.init(); await owners.init();
  const machineId='workbox', a='training', b='evaluation';
  for(const session of [a,b]) owners.setOwner(machineId,session,'alice');
  const token=tokens.redeemInvite(tokens.createInvite({machineId}).code).machineToken;
  async function startRelay(port:number) {
    const child=spawn(process.execPath,['-e',
      "const s=require('./packages/server/index').startServer({port:process.env.PORT,host:'127.0.0.1',useHttps:false});s.on('listening',()=>process.send(s.address().port));"],
      {cwd:root,env:{...process.env,PORT:String(port)},stdio:['ignore',log,log,'ipc']});
    cleanup.push(()=>stopChild(child));
    const result=await Promise.race([once(child,'message'),once(child,'exit').then(()=>{throw Error(fs.readFileSync(path.join(dir,'services.log'),'utf8'))})]);
    return {child,port:result[0] as number};
  }
  const relay=await startRelay(0), origin='http://127.0.0.1:'+relay.port;
  const login=await fetch(origin+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'alice',password})});
  assert.equal(login.status,200);
  const {token:jwt}=await login.json();
  const bobLogin=await fetch(origin+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'bob',password})});
  const bob=new (require('ws'))(origin.replace('http','ws')+'/ws?token='+encodeURIComponent((await bobLogin.json()).token));
  await once(bob,'open'); const foreign:any[]=[];
  bob.on('message',(raw:Buffer)=>foreign.push(JSON.parse(raw.toString())));
  cleanup.push(()=>bob.terminate());
  fs.mkdirSync(process.env.HARE_HOME!,{recursive:true});
  fs.writeFileSync(path.join(process.env.HARE_HOME!,'config.json'),JSON.stringify({machineId,centralServer:{enabled:true,url:origin.replace('http','ws')+'/ws',machineToken:token,machineId}}));
  fs.copyFileSync(path.join(import.meta.dirname,'show-board.html'),path.join(board,'index.html'));
  const data=(step:number)=>file('board/data.json',JSON.stringify({step,loss:[.94,.81,.85,.72,.65,.69,.57,.52,.59,.42,.43,.35,.40,.32,.29,.32,.22,.24,.19,.18]}));
  data(8000);
  file('report.md','# 训练小结\n\n验证准确率 93.7%。');
  const longPath='runs/'+'training-results-'.repeat(7)+'metrics.md';
  fs.mkdirSync(path.join(workspace,'runs'));
  file(longPath,'# 分阶段指标\n\n训练和验证数据统计。');
  file('links.txt',['report.md:4',longPath,'missing.md','https://workbox.feishu.cn/docx/Training',''].join('\n'));
  for (const session of [a,b]) {
    const fifo=path.join(dir,session+'.pipe');
    assert.equal(spawnSync('mkfifo',[fifo]).status,0);
    // The shell running in zmx launches every CLI from its own cwd and process tree.
    const rc=path.join(dir,session+'.rc');
    fs.writeFileSync(rc,[
      "PS1='alice@workbox $ '",
      'hare() { "$NODE_BIN" "$HARE_CLI" "$@"; }',
      'while IFS= read -r target && IFS= read -r title; do hare show "$target" --title "$title" --json > "$SHOW_REPLY.next" </dev/null; touch "$SHOW_REPLY.next"; mv "$SHOW_REPLY.next" "$SHOW_REPLY"; done <>"$SHOW_PIPE" &',
      'printf "\\033[2J\\033[H"',
      "printf '训练日志  ·  experiment 024\\n\\n  step     loss     accuracy\\n  4000     0.374    88.1%%\\n  6000     0.218    92.4%%\\n  8000     0.186    93.7%%\\n\\n报告已写入 board/index.html\\n'",
    ].join('\n'));
    zmx.start(session,['/bin/bash','--noprofile','--rcfile',rc,'-i'],{cwd:workspace,env:{
      SHOW_PIPE:fifo,SHOW_REPLY:path.join(dir,session+'.json'),NODE_BIN:process.execPath,HARE_CLI:path.join(root,'bin/cli.js'),
      USER:'alice',LOGNAME:'alice',SHELL:'/bin/bash',HISTFILE:'/dev/null',
    }});
  }
  const daemon=spawn(process.execPath,[path.join(root,'bin/cli.js'),'--daemon','start','--foreground'],{env:zmx.env(),stdio:['ignore',log,log]});
  cleanup.push(()=>stopChild(daemon));
  const {preview}=createRequire(path.join(root,'packages/server/frontend/package.json'))('vite');
  async function startFrontend(https?: ServerOptions) {
    const proxy=await preview({configFile:false,root:path.join(root,'packages/server/frontend'),build:{outDir:path.resolve(build)},
    plugins:[{name:'mobile',configurePreviewServer(s:any) { s.middlewares.use((req:any,_res:any,next:any)=>{if(req.url.split('?')[0]==='/m')req.url=req.url.replace('/m','/mobile.html');next()}); }}],
    preview:{host:'127.0.0.1',port:0,https,proxy:{'/api':{target:origin,changeOrigin:false},'/preview':{target:origin,changeOrigin:false},'/ws':{target:origin.replace('http','ws'),ws:true}}}});
    cleanup.push(()=>proxy.close());
    return (https?'https':'http')+'://127.0.0.1:'+proxy.httpServer.address().port;
  }
  const base=await startFrontend();
  const privateBoard=http.createServer((req,res)=>{
    if(req.url==='/' || req.url==='/data.json') {
      const json=req.url==='/data.json';
      res.setHeader('Content-Type',json?'application/json':'text/html; charset=utf-8');
      res.end(fs.readFileSync(path.join(board,json?'data.json':'index.html')));
    } else {res.writeHead(404);res.end();}
  });
  await once(privateBoard.listen(0,'127.0.0.1'),'listening');
  cleanup.push(()=>privateBoard[Symbol.asyncDispose]());
  const privateAddress=privateBoard.address();
  assert(privateAddress && typeof privateAddress==='object');
  const privateUrl='http://127.0.0.1:'+privateAddress.port+'/';
  const chrome=await cdp.launch(['--no-sandbox']); cleanup.push(()=>chrome.close());
  const wait=(p:any,expr:string,ms?:number)=>until(()=>p.evaluate('Boolean('+expr+')'),expr,ms);
  const change=(p:any,s:string)=>p.evaluate('location.hash='+JSON.stringify('open='+encodeURIComponent(machineId+'::'+s)));
  async function page(width:number,dark:boolean,frontend=base) {
    const mobile=width===390;
    const p=await chrome.newPage({width,height:mobile?844:900,scale:1,dark,mobile,isolated:true});
    await p.s('Network.setBypassServiceWorker',{bypass:true});
    if(frontend.startsWith('https:')) await p.s('Security.setIgnoreCertificateErrors',{ignore:true});
    await p.s('Page.addScriptToEvaluateOnNewDocument',{source:"window.addEventListener('message',e=>{if(e.data?.trainingStep)window.boardReady={step:e.data.trainingStep,time:Date.now()}})"});
    await p.goto(frontend+'/favicon-32.png',0);
    await p.evaluate('Object.assign(localStorage,'+JSON.stringify({token:jwt,'hare:locale':'zh-CN',theme:dark?'dark':'light',viewMode:'terminal'})+')');
    await p.goto(frontend+(mobile?'/m':'/')+'?open='+encodeURIComponent(machineId+'::'+a),0);
    diagnostic=async()=>({text:(await p.evaluate('document.body.innerText')).slice(-2300),logs:p.logs.slice(-5).map(l=>l.text.replace(/token=[^&\s]+/g,'token=…'))});
    await wait(p,"document.title.includes('training') && document.querySelector('.xterm-rows')"); return p;
  }
  async function show(target='board/',title='训练监控') {
    const reply=path.join(dir,a+'.json');
    fs.rmSync(reply,{force:true});
    await fs.promises.writeFile(path.join(dir,a+'.pipe'),target+'\n'+title+'\n');
    await until(()=>fs.existsSync(reply),'hare show result');
    const result=JSON.parse(fs.readFileSync(reply,'utf8')); assert(!result.error,JSON.stringify(result)); return result;
  }
  const p=await page(1440,false);
  async function terminalPoint(screen:any,needle:string) {
    const xy=await screen.evaluate(`(() => {
      const rows=[...document.querySelectorAll('.xterm-rows > div')].filter(e=>e.getClientRects().length);
      const row=rows.find(e=>e.textContent.includes(${JSON.stringify(needle)}));
      if(!row)return null;
      let offset=row.textContent.indexOf(${JSON.stringify(needle)})+2;
      const nodes=document.createTreeWalker(row,NodeFilter.SHOW_TEXT);
      for(let n=nodes.nextNode();n;n=nodes.nextNode()){
        if(offset>=n.length){offset-=n.length;continue;}
        const r=document.createRange();r.setStart(n,offset);r.setEnd(n,offset+1);const b=r.getBoundingClientRect();
        return {x:b.x+b.width/2,y:b.y+b.height/2};
      }
    })()`);
    assert(xy,'Cannot locate terminal text '+needle); return xy;
  }
  async function clickTerm(needle:string,click=true,modifiers=0) {
    const xy=await terminalPoint(p,needle);
    await p.s('Input.dispatchMouseEvent',{type:'mouseMoved',...xy,modifiers});
    if(click) {
      await wait(p,"document.querySelector('.xterm-cursor-pointer')",4000);
      for(const type of ['mousePressed','mouseReleased']) await p.s('Input.dispatchMouseEvent',{type,...xy,button:'left',clickCount:1,modifiers});
    }
  }
  await wait(p,"document.querySelector('.xterm-rows').innerText.includes('8000')");
  await p.evaluate("document.querySelector('.xterm-helper-textarea').focus()");
  await p.s('Input.insertText',{text:'printf %s pre'});
  const result=await show(), returned=fs.statSync(path.join(dir,a+'.json')).mtimeMs;
  assert.equal(result.displayed,true);
  bob.send(JSON.stringify({type:'show_history',machineId,sessionId:a,requestId:'foreign'}));
  await until(()=>foreign.some(m=>m.requestId==='foreign' || m.type==='pty_error'),'foreign history refusal');
  assert(!foreign.some(m=>m.type==='show_state'||m.type==='show_result'&&m.item));
  await wait(p,'window.boardReady?.step===8000');
  console.log('CLI exit to painted board (ms):',Math.round(await p.evaluate('window.boardReady.time')-returned));
  assert.equal(await p.evaluate("document.activeElement.classList.contains('xterm-helper-textarea')"),true);
  await p.s('Input.insertText',{text:'sent > input.txt'}); await p.s('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});
  await until(()=>fs.existsSync(path.join(workspace,'input.txt')),'typed command');
  assert.equal(fs.readFileSync(path.join(workspace,'input.txt'),'utf8'),'present');
  data(8001); await wait(p,'window.boardReady?.step===8001',10000);
  await p.shot(path.join(out,'desktop-1440-light.png'));
  const close=()=>p.clickEl('button[aria-label="收起右侧面板"]');
  await close(); await change(p,b); await wait(p,"document.title.includes('evaluation')");
  assert.equal((await show()).displayed,false); await wait(p,"document.querySelector('[data-show-badge]')");
  assert.equal(await p.evaluate("!!"+content()),false);
  await change(p,a); await wait(p,content('html')+" && !document.querySelector('[data-show-badge]')");
  await close(); await change(p,b); await wait(p,"document.title.includes('evaluation')"); await change(p,a); await wait(p,"document.title.includes('training')");
  assert.equal(await p.evaluate("!!"+content()),false);
  await stopChild(relay.child); await startRelay(relay.port);
  await p.goto(base+'/?open=workbox%3A%3Atraining',0);
  await wait(p,"document.title.includes('training') && document.querySelector('.xterm-rows')");
  await p.clickEl('button','文档'); await p.waitForEl('[data-session-show]');
  // Tabs survive a reload; the list is always the first one.
  await wait(p,content('html')); await p.clickEl('[data-tab=list]'); await p.clickEl('button','最近展示');
  await wait(p,"document.querySelector('.show-history')?.innerText.includes('训练监控')");
  await p.clickEl('button','最近展示'); await wait(p,"document.querySelector('[data-doc-path]')");
  await p.shot(path.join(out,'list-1440-light.png'));
  await p.clickEl('[data-doc-path="report.md"]'); await wait(p,content('md')+"?.innerText.includes('训练小结')");
  await p.clickEl('.sidebar-create-actions [aria-label="新建文件夹"]');
  await p.waitForEl('.folder-row [aria-label="项目面板"]');
  await p.clickEl('.folder-row [aria-label="项目面板"]');
  await wait(p,"document.querySelector('[data-tab]:not([data-tab=list])[aria-selected=true] [data-icon=folder]')");
  await cdp.sleep(300);
  await p.shot(path.join(out,'project-1440-light.png'));
  await p.clickEl('[aria-label="收起右侧面板"]');
  console.log('Focus, input bytes, automatic refresh, pending session, close and restart history passed');
  await show(base,'Hare'); await wait(p,"document.querySelector('.show-message[role=alert]')");
  console.log('Hare origin:',await p.evaluate("document.querySelector('.show-message').innerText"));
  await p.evaluate('delete window.boardReady');
  await show(privateUrl,'训练监控');
  await wait(p,"document.querySelector('.show-frame-notice a') && window.boardReady?.step===8001");
  assert.equal(await p.evaluate("document.querySelector('.show-frame-notice a').href"),privateUrl);
  await p.shot(path.join(out,'private-board-1440-light.png'));
  await p.clickEl('.show-frame-notice button');
  await wait(p,"!document.querySelector('.show-frame-notice') && document.querySelector('.show-frame')");
  if(process.env.FRAME_DENIED_URL) {
    await show(process.env.FRAME_DENIED_URL,'网页');
    await wait(p,"document.querySelector('.show-message[role=alert]')?.innerText.includes('嵌入') && document.querySelector('.show-message a')?.href==="+JSON.stringify(process.env.FRAME_DENIED_URL));
    console.log('External framing policy:',await p.evaluate("document.querySelector('.show-message').innerText"));
  }
  const nearFull="Array.from(document.querySelectorAll('.xterm-screen')).some(e=>e.getClientRects().length && e.clientWidth>innerWidth*0.7)";
  await close();
  await wait(p,nearFull);
  zmx.type(a,'cat links.txt');
  await wait(p,"document.querySelector('.xterm-rows').innerText.includes('missing.md')");
  await clickTerm('report.md:4');
  await wait(p,content('md')+"?.innerText.includes('训练小结')");
  // Resize in side-by-side mode before printing again. zmx and xterm now have to wrap the pathname.
  const terminalRows=()=>p.evaluate("[...document.querySelectorAll('.xterm-rows>div')].filter(e=>e.getClientRects().length).map(e=>e.textContent)");
  await wait(p,"Array.from(document.querySelectorAll('.xterm-screen')).some(e=>e.getClientRects().length && e.clientWidth>0 && e.clientWidth<innerWidth*.5)");
  zmx.type(a,'cat links.txt');
  await until(async()=>{const rows=await terminalRows(); return rows.some((r:string)=>r.includes('metrics.md'))&&!rows.some((r:string)=>r.includes(longPath));},'wrapped local path');
  await clickTerm('metrics.md');
  await wait(p,content('md')+"?.innerText.includes('分阶段指标')");
  await close();
  await wait(p,nearFull);
  const checked=onceProbe(p,'missing.md');
  await clickTerm('missing.md',false); const missing=await checked; assert.equal(missing.code,'file_not_found');
  assert.equal(await p.evaluate("!!document.querySelector('.xterm-cursor-pointer')"),false);
  await clickTerm('feishu.cn/docx');
  const feishuMessage=await until(()=>p.evaluate("document.querySelector('[data-feishu-embed] [role=alert]')?.innerText"),'Feishu embed response');
  console.log('Feishu:',feishuMessage);
  await close();
  await wait(p,nearFull);
  const before=(await p.s('Target.getTargets')).targetInfos.length;
  await clickTerm('report.md:4',true,2);
  const opened=await until(async()=>{const tabs=(await p.s('Target.getTargets')).targetInfos;return tabs.length>before&&tabs.find((v:any)=>v.url.includes('document=')&&v.url.includes('report.md'));},'Ctrl click opens document tab');
  await until(()=>JSON.parse(fs.readFileSync(path.join(dir,'session-shows.json'),'utf8')).sessions
    .find((s:any)=>s.machineId===machineId&&s.sessionId===a).entries[0].target===path.join(workspace,'report.md'),'Ctrl click moves document to front of recent history');
  await p.s('Target.closeTarget',{targetId:opened.targetId});
  console.log('Desktop pointer: relative, wrapped, missing paths, Ctrl tab, and Feishu link passed');
  await p.close();
  const desktop=await page(1440,false), laptop=await page(1280,false);
  for(const device of [desktop,laptop]) assert.equal(await device.evaluate('document.visibilityState'),'visible');
  await show('report.md','训练小结');
  for(const device of [desktop,laptop]) {
    await wait(device,content('md')+"?.innerText.includes('训练小结')");
    await device.clickEl('[aria-label="收起右侧面板"]');
    await change(device,b);
    await wait(device,"document.title.includes('evaluation')");
  }
  const phone=await page(390,false);
  assert.equal(await phone.evaluate("!!("+content()+" || document.querySelector('[data-show-banner],[data-show-badge]'))"),false);
  await change(desktop,a);
  await wait(desktop,"document.title.includes('training')");
  assert.equal((await show('report.md','训练小结')).displayed,true);
  await phone.waitForEl('[data-show-banner]');
  await wait(desktop,content('md')+"?.innerText.includes('训练小结')");
  await phone.clickEl('[data-show-banner] button[aria-label]');
  await desktop.clickEl('[aria-label="收起右侧面板"]');
  await change(desktop,b);
  await wait(desktop,"document.title.includes('evaluation')");
  assert.equal((await show()).displayed,false);
  await phone.waitForEl('[data-show-banner]');
  for(const device of [desktop,laptop]) await device.waitForEl('[data-show-badge]');
  await phone.clickEl('[data-show-banner] button[aria-label]');
  for(const device of [desktop,laptop]) {
    await wait(device,"!document.querySelector('[data-show-badge]')");
    await change(device,a);
    await wait(device,"document.title.includes('training')");
    assert.equal(await device.evaluate("!!"+content()),false);
    await device.close();
  }
  zmx.type(a,"clear; printf 'report.md:4\\n'");
  await wait(phone,"document.querySelector('.xterm-rows')?.innerText.includes('report.md:4')");
  for(const action of ['banner','terminal']) {
    const pending=show('report.md','训练小结');
    await phone.waitForEl('[data-show-banner]');
    if(action==='banner') await phone.clickEl('[data-show-banner] button','打开');
    else {
      const xy=await terminalPoint(phone,'report.md:4');
      await phone.s('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[xy]});
      await phone.s('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    }
    await wait(phone,content('md')+"?.innerText.includes('训练小结')");
    assert.equal((await pending).displayed,true,action);
    await phone.clickEl('.doc-tabs-back');
    await wait(phone,"!"+content()+" && !document.querySelector('[data-show-banner]')");
  }
  await phone.close();
  console.log('Two foreground desktops opened; fresh mobile session stayed closed; mobile dismissal cleared both desktop badges');
  zmx.type(a,"clear; printf '训练日志  ·  experiment 024\\n\\n  step     loss     accuracy\\n  4000     0.374    88.1%%\\n  6000     0.218    92.4%%\\n  8000     0.186    93.7%%\\n\\n报告已写入 board/index.html\\n'");
  for(const [width,dark] of [[1440,true],[1280,false],[1280,true],[390,false],[390,true]] as const) {
    const screen=await page(width,dark);
    await show();
    if(width===390) {
      await wait(screen,"document.querySelector('[data-show-banner]')");
      assert.equal(await screen.evaluate("!!"+content()),false);
      await screen.shot(path.join(out,'mobile-390-'+(dark?'dark':'light')+'-banner.png'));
      await screen.clickEl('[data-show-banner] button','打开');
    }
    await wait(screen,'window.boardReady?.step===8001');
    await screen.shot(path.join(out,(width===390?'mobile-':'desktop-')+width+'-'+(dark?'dark':'light')+'.png'));
    if(width===390){
      await screen.clickEl('.doc-tabs-back');
      await wait(screen,"document.querySelector('.xterm-rows') && !"+content());
      if(dark) {
        zmx.type(a,'cat links.txt');
        await wait(screen,"document.querySelector('.xterm-rows')?.innerText.includes('missing.md')");
        for(const [needle,kind] of [['report.md:4','md'],['feishu.cn/docx','feishu']]){
          const xy=await terminalPoint(screen,needle);
          await screen.s('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[xy]});
          await screen.s('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
          await wait(screen,content(kind));
          await screen.clickEl('.doc-tabs-back');
          await wait(screen,"document.querySelector('.xterm-rows') && !"+content());
        }
        console.log('Mobile touch: relative path and Feishu opened fullscreen then returned to terminal');
      }
    }
    await screen.close();
  }
  const keyFile=path.join(dir,'localhost.key'),certFile=path.join(dir,'localhost.crt');
  const cert=spawnSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj','/CN=localhost','-keyout',keyFile,'-out',certFile],{encoding:'utf8'});
  assert.equal(cert.status,0,cert.stderr);
  const secureBase=await startFrontend({key:fs.readFileSync(keyFile),cert:fs.readFileSync(certFile)});
  const securePage=await page(1280,true,secureBase);
  await show(privateUrl,'训练监控');
  await wait(securePage,"document.querySelector('.show-external-primary')");
  assert.equal(await securePage.evaluate("document.querySelector('.show-external-primary').href"),privateUrl);
  assert.equal(await securePage.evaluate("!!document.querySelector('.show-frame')"),false);
  await securePage.shot(path.join(out,'http-board-1280-dark.png'));
  await securePage.close();
} catch (err) {
  if(diagnostic) console.error(await diagnostic().catch(String));
  console.error(fs.readFileSync(path.join(dir,'services.log'),'utf8').split('\n').slice(-16).join('\n'));
  throw err;
} finally {for(const close of cleanup.reverse())await close();}

function onceProbe(p:any,target:string):Promise<any> {
  return new Promise((resolve,reject)=>{
    let id:string;
    const done=(value:any)=>{clearTimeout(timer);off();resolve(value)};
    const off=p.onEvent((method:string,params:any)=>{
      if(method!=='Network.webSocketFrameSent' && method!=='Network.webSocketFrameReceived')return;
      const m=JSON.parse(params.response.payloadData);
      if(m.type==='show_probe'&&m.target===target)id=m.requestId;
      if(id&&m.type==='show_result'&&m.requestId===id)done(m);
    });
    const timer=setTimeout(()=>{off();reject(Error('No terminal file probe for '+target))},5000);
  });
}
