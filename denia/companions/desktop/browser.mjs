// Dedicated contexts with no saved profiles. The editor is entirely offline.
// Optional browsing is restricted to reviewed, exact, static HTTPS pages.
import fs from 'node:fs';
import {randomBytes} from 'node:crypto';
import {chromium} from 'playwright-core';
import {safeText} from '../../src/sensitive.js';

const html=fs.readFileSync(new URL('./editor.html',import.meta.url),'utf8');
const allowedKeys=['Enter','Tab','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Backspace'];
const deny=()=>{throw Error('ACTION_DENIED');};
const check=x=>{if(!x) deny();};
const plain=(s,n)=>typeof s==='string'&&s.length<=n&&safeText(s)===s&&!/[\p{C}]/u.test(s);
const controls={title:'标题',body:'正文',save:'另存副本',blank:'新建'};
export function browserSession(db,options) {
  const {headless=true,pages=[]}=options;
  check(typeof headless==='boolean'&&Array.isArray(pages)&&pages.length<=20);
  for (const raw of pages) {
    const url=new URL(raw);
    check(raw===url.href&&url.protocol==='https:'&&/^[a-z][a-z0-9.-]{2,128}\.[a-z]{2,20}$/.test(url.hostname)
      &&!url.username&&!url.password&&!url.hash&&!url.port&&!url.search&&plain(raw,400));
  }
  const apps=new Map();
  let browser,task,closed=false,opening;
  async function closeWindows() {
    await Promise.all([...apps.values()].map(e=>e.context.close().catch(()=>{})));
    apps.clear();task=null;
  }
  async function launch() {
    if (!browser?.isConnected()) {
      const env={};
      for (const k of ['HOME','PATH','TEMP','TMP','TMPDIR','SystemRoot','WINDIR','LANG','DISPLAY','XAUTHORITY',
        'XDG_RUNTIME_DIR','WAYLAND_DISPLAY','FONTCONFIG_PATH','LOCALAPPDATA']) if (process.env[k]) env[k]=process.env[k];
      opening=chromium.launch({headless,env,timeout:20000,chromiumSandbox:pages.length>0,
        handleSIGTERM:false,handleSIGHUP:false,handleSIGINT:false,args:['--disable-background-networking','--disable-dev-shm-usage']});
      browser=await opening;
      if (closed) {await browser.close();deny();}
    }
    return browser;
  }
  async function open(app) {
    check(!apps.has(app));
    const context=await (await launch()).newContext({javaScriptEnabled:app==='editor',serviceWorkers:'block',
      offline:app==='editor'||!pages.length,acceptDownloads:false,permissions:[],
      locale:'zh-CN',viewport:{width:1024,height:660}});
    try {
      context.setDefaultTimeout(3500);
      await context.route('**/*',route=>{
        const req=route.request();
        if (app==='reader' && req.isNavigationRequest() && !req.redirectedFrom() &&
            req.method()==='GET'&&pages.includes(req.url())) return route.continue();
        return route.abort();
      });
      const page=await context.newPage();
      page.on('popup',popup=>popup.close().catch(()=>{}));
      page.on('dialog',dialog=>dialog.dismiss().catch(()=>{}));
      const state={context,page,watch:false};
      if (app==='editor') {
        await page.setContent(html);
        await page.exposeFunction('deniaEditor',async action=>{
          if (apps.get('editor')!==state || !['save','blank'].includes(action)) return '';
          if (action==='blank') return '本机文稿';
          const [title,body]=await Promise.all([page.inputValue('#title'),page.inputValue('#body')]);
          if (!plain(title,100)||safeText(body)!==body||body.length>16000||!body.trim()) return '正文无效';
          const id=randomBytes(8).toString('hex');
          if (db.prepare('SELECT count(*) n FROM documents').get().n>=200) return '本机文稿已满';
          db.prepare('INSERT INTO documents VALUES (?,?,?,?)').run(id,title,body,Date.now());
          return '已保存 '+id;
        });
        await page.evaluate(()=>{
          for (const id of ['save','blank']) document.getElementById(id).addEventListener('click',async()=>{
            const status=document.getElementById('state');
            status.textContent='处理中…';
            if (id==='blank') for (const key of ['title','body']) document.getElementById(key).value='';
            status.textContent=await window.deniaEditor(id);
          });
        });
      } else await page.setContent('<title>Denia</title><p>等待打开获准的网页。</p>');
      apps.set(app,state);
      return state;
    } catch (e) {await context.close();throw e;}
  }
  async function run({type,params,task:current}) {
    check(!closed && params && typeof params==='object' && !Array.isArray(params));
    const {app,control}=params;
    check(['editor','reader'].includes(app));
    const fields={open_url:['url'],open_doc:['control'],ui_type:['control','text'],ui_click:['control'],
      mouse:['x','y'],key:['key']};
    const known=['open_app','close_app','watch_app','watch_status','screenshot','ui_snapshot'];
    check(known.includes(type)||Object.hasOwn(fields,type));
    const args=fields[type]??[];
    check(Object.keys(params).length===args.length+1 && args.every(key=>Object.hasOwn(params,key)));
    if (task!==current) {
      check(type==='open_app');
      await closeWindows();
      task=current;
    }
    if (type==='open_app') {await open(app);return {message:'应用已打开 '+app};}
    const state=apps.get(app);
    if (type==='watch_status'&&(!state||state.page.isClosed())) return {state:'closed',message:'已关闭'};
    check(state&&!state.page.isClosed());
    const {page}=state;
    if (type==='close_app') {
      await state.context.close();apps.delete(app);return {message:'应用已关闭'};
    }
    if (type==='watch_app') state.watch=true;
    if (type==='watch_app'||type==='watch_status')
      return {state:'running',message:state.watch?'观察中 '+safeText((await page.title()).slice(0,120)):'未启用观察'};
    if (type==='screenshot') {
      const image=await page.screenshot({type:'png',timeout:5000});
      check(image.length<=400000);
      return {bytes:image.toString('base64')};
    }
    if (type==='ui_snapshot') {
      if (app==='editor') {
        const title=await page.inputValue('#title'),body=await page.inputValue('#body');
        return {message:safeText(JSON.stringify({controls,title,body:body.slice(0,1500),state:await page.innerText('#state')}))};
      }
      return {message:safeText((await page.innerText('body')).slice(0,2500))};
    }
    if (type==='open_url') {
      check(app==='reader' && pages.includes(params.url));
      const response=await page.goto(params.url,{timeout:15000,waitUntil:'domcontentloaded'});
      check(response?.ok() && page.url()===params.url);
      return {message:'已打开 '+safeText((await page.title()).slice(0,120))};
    }
    check(app==='editor');
    if (type==='open_doc') {
      check(/^[\da-f]{16}$/.test(control));
      const item=db.prepare('SELECT title,body FROM documents WHERE id=?').get(control);
      check(item);
      await page.fill('#title',item.title);await page.fill('#body',item.body);
      await page.evaluate(id=>document.getElementById('state').textContent='副本 '+id,control);
      return {message:'已打开副本 '+control};
    }
    if (type==='ui_type') {
      check(['title','body'].includes(control)&&plain(params.text,control==='title'?100:500));
      await page.fill('#'+control,params.text);
      return {message:'已填写 '+controls[control]};
    }
    if (type==='ui_click') {
      check(Object.hasOwn(controls,control));
      await page.click('#'+control);
    } else if (type==='key') {
      check(allowedKeys.includes(params.key));await page.keyboard.press(params.key);
    } else if (type==='mouse') {
      const {x,y}=params;
      check(Number.isInteger(x)&&Number.isInteger(y)&&x>=0&&y>=0&&x<1024&&y<660);
      await page.mouse.click(x,y);
    } else deny();
    await page.getByText('处理中…',{exact:true}).waitFor({state:'hidden',timeout:2500});
    return {message:await page.innerText('#state')};
  }
  return {run,closeWindows,async close(){
    closed=true;
    await closeWindows();
    await opening?.catch(()=>{});
    await browser?.close();
  }};
}
