"""Offline Bilibili integration checks with an isolated profile and simulated AI."""
import io
import json
import math
import os
from pathlib import Path
import shutil
import struct
import tempfile
import wave
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
origin = "https://www.bilibili.com"
video = origin + "/video/BV1qW4y1a7fU/"
fixture = """<!doctype html><meta charset="utf-8">
<div id="bilibili-player"><div class="bpx-player-container" style="position:relative;height:540px">
<div class="bpx-player-video-wrap"><video></video></div>
<div class="bpx-player-subtitle-wrap">CC</div>
<div class="bpx-player-control-bottom-right"></div>
</div></div>
<script>
const v=document.querySelector('video')
const pauses=[]
v.addEventListener('pause',()=>pauses.push(v.currentTime))
// Hold only the subtitle list. Playback remains free to advance if the extension is late.
const outstanding={}
const fetchNow=window.fetch.bind(window)
window.fetch=async (url,options)=>{
  if(String(url).startsWith('https://api.bilibili.com/x/player/v2?')){
    const cid=Number(new URL(url).searchParams.get('cid'))
    if(cid>=110 && (cid<240 || !outstanding[cid]))await new Promise(resolve=>outstanding[cid]=resolve)
  }
  return fetchNow(url,options)
}
window.player={getManifest:()=>{const p=Number(new URL(location.href).searchParams.get('p')||1)
 return {bvid:'BV1qW4y1a7fU',cid:p*10,p}}}
function nativeMenu(active=false){
 const el=document.createElement('div')
 el.className='bpx-player-ctrl-subtitle'
 el.innerHTML='<div class="bpx-player-ctrl-subtitle-major"><div class="bpx-player-ctrl-subtitle-language-item" data-lan="en-US">English(US)</div></div><div class="bpx-player-ctrl-subtitle-close-switch">关闭</div>'
 document.querySelector('#bilibili-player').append(el)
 const item=el.querySelector('[data-lan]')
 el.querySelector('.bpx-player-ctrl-subtitle-close-switch').onclick=()=>item.classList.remove('bpx-state-active')
 item.onclick=()=>{
   item.classList.add('bpx-state-active')
   const xhr=new XMLHttpRequest()
   xhr.open('GET','https://aisubtitle.hdslb.com/bfs/subtitle/'+window.player.getManifest().cid+'.json')
   xhr.send()
 }
 if(active)item.click()
}
fetch(location.search==='?p=10'?'/continuous':'/tone').then(r=>r.blob()).then(b=>{v.src=URL.createObjectURL(b);if(location.search!=='?p=17') v.play()})
</script>"""

audio = io.BytesIO()
with wave.open(audio, "wb") as w:
    w.setparams((1, 2, 16000, 0, "NONE", "NONE"))
    tone = b"".join(struct.pack("<h", int(8000 * math.sin(i * math.pi / 20))) for i in range(24000))
    w.writeframes((tone + bytes(32000)) * 20)

metadata, downloads = [], []
continuous = io.BytesIO()
with wave.open(continuous, "wb") as w:
    w.setparams((1, 2, 16000, 0, "NONE", "NONE"))
    w.writeframes(tone * 30)

def route(r):
    url = r.request.url
    if url.startswith("chrome-extension://"):
        return r.continue_()
    if url == origin + "/continuous":
        return r.fulfill(body=continuous.getvalue(), content_type="audio/wav")
    if url == origin + "/tone":
        return r.fulfill(body=audio.getvalue(), content_type="audio/wav")
    if url.startswith(video):
        return r.fulfill(body=fixture, content_type="text/html")
    headers = {"Access-Control-Allow-Origin": origin, "Access-Control-Allow-Credentials": "true"}
    if url.startswith("https://api.bilibili.com/x/player/v2?"):
        from urllib.parse import parse_qs, urlparse
        cid = int(parse_qs(urlparse(url).query)["cid"][0])
        metadata.append(cid)
        tracks = [{"id_str":"1","lan":"zh-CN","lan_doc":"中文"}]
        if cid == 10:
            tracks.append({"id_str":"2","lan":"en","lan_doc":"英语","subtitle_url":"//subtitle.bilibili.com/test"})
        if cid >= 40:
            tracks = []
        if cid == 80:
            tracks = [{"id_str":"8","lan":"en","lan_doc":"英语","subtitle_url":"//subtitle.bilibili.com/later"}]
        if cid == 90:
            tracks = [{"id_str":"9","lan":"en","lan_doc":"英语","subtitle_url":"//subtitle.bilibili.com/slow"}]
        if cid >= 110:
            tracks = [{"id_str":str(cid),"lan":"en","lan_doc":"英语","subtitle_url":"//subtitle.bilibili.com/start"}]
        if cid in (310,320,330,340):
            tracks[0]["subtitle_url"] = "//subtitle.bilibili.com/retry"
            if metadata.count(cid)>1:
                if cid==310: return r.fulfill(status=403,headers=headers)
                if cid==320: tracks[0]['id_str']='replaced'
        if cid == 180:
            tracks[0]["subtitle_url"] = "//subtitle.bilibili.com/intro"
        if cid in (210,220):
            tracks[0]["subtitle_url"] = "//subtitle.bilibili.com/tutorial"
        if cid == 200:
            tracks[0]["subtitle_url"] = "//subtitle.bilibili.com/sentences"
        if cid in (270,290):
            tracks = [{"id_str":"3","lan":"ai-en","lan_doc":"English","type":1},
                      {"id_str":"2","lan":"en-US","lan_doc":"English(US)","subtitle_url":""}]
        if cid == 240:
            tracks = []
        if cid == 250:
            tracks = [{"id_str":"4","lan":"en-US","lan_doc":"English(US)","subtitle_url":""},
                      {"id_str":"5","lan":"ai-en","lan_doc":"English","type":1,
                       "subtitle_url":"//subtitle.bilibili.com/start"}]
        if cid == 260 and metadata.count(cid)==1:
            tracks = []
        if cid == 280 and metadata.count(cid)<=2:
            tracks = []
        info = dict(cid=cid, asr_language={10:"en",20:"ja",30:"zh",150:"zh"}.get(cid,""),
                    need_login_subtitle=cid==50, subtitle={"subtitles":tracks})
        return r.fulfill(json={"code":0,"data":info},headers=headers)
    if url.startswith("https://aisubtitle.hdslb.com/bfs/subtitle/"):
        if url.endswith("secondary.json"):
            return r.fulfill(json={"body":[{"from":0,"to":45,"content":"中文字幕"}]},
                             headers={"Access-Control-Allow-Origin":"*"})
        return r.fulfill(json={"body":[{"from":0,"to":45,"content":"Native English "+url.split("/")[-1]}]},
                         headers={"Access-Control-Allow-Origin":"*"})
    if url == "https://subtitle.bilibili.com/tutorial":
        return r.fulfill(json={"body":[{"from":0,"to":2,"content":"Python programming tutorial."},
                                       {"from":2,"to":9,"content":"Don't set retries to 0."}]},
                         headers={"Access-Control-Allow-Origin":"*"})
    if url == "https://subtitle.bilibili.com/sentences":
        return r.fulfill(json={"body":[{"from":0,"to":8,"content":"Open the file. Save the file."}]},
                         headers={"Access-Control-Allow-Origin":"*"})
    if url == "https://subtitle.bilibili.com/intro":
        return r.fulfill(json={"body":[{"from":9,"to":45,"content":"After intro."}]},
                         headers={"Access-Control-Allow-Origin":"*"})
    if url == "https://subtitle.bilibili.com/start":
        return r.fulfill(json={"body":[{"from":0,"to":45,"content":"Opening."}]},
                         headers={"Access-Control-Allow-Origin":"*"})
    if url == "https://subtitle.bilibili.com/retry":
        return r.fulfill(json={"body":[{"from":0,"to":10,"content":"Start."},
                                       {"from":10,"to":32,"content":"Retry."},
                                       {"from":32,"to":48,"content":"Next."}]},
                         headers={"Access-Control-Allow-Origin":"*"})
    if url == "https://subtitle.bilibili.com/slow":
        return r.fulfill(json={"body":[{"from":0,"to":10,"content":"First."},
                                       {"from":10,"to":32,"content":"Second."},
                                       {"from":32,"to":49,"content":"Third."}]},
                         headers={"Access-Control-Allow-Origin":"*"})
    if url == "https://subtitle.bilibili.com/later":
        downloads.append(url)
        return r.fulfill(json={"body":[{"from":0,"to":15,"content":"Good."},
                                       {"from":15,"to":40,"content":"Bad."}]},
                         headers={"Access-Control-Allow-Origin":"*"})
    if url == "https://subtitle.bilibili.com/test":
        downloads.append(url)
        if len(downloads) == 1:
            return r.fulfill(status=503,headers={"Access-Control-Allow-Origin":"*"})
        return r.fulfill(json={"body":[{"from":0,"to":45,"content":"Hello there!"}]},
                         headers={"Access-Control-Allow-Origin":"*"})
    return r.abort()

with sync_playwright() as pw, tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
    build = Path(folder)/"build"
    shutil.copytree(root/"dist",build)
    def start():
        extra = {"executable_path":os.environ["CHROMIUM"]} if "CHROMIUM" in os.environ else {}
        return pw.chromium.launch_persistent_context(str(Path(folder)/"profile"), headless=True,
            args=["--disable-extensions-except="+str(build),"--load-extension="+str(build),
                  "--autoplay-policy=no-user-gesture-required","--host-resolver-rules=MAP * ~NOTFOUND"], **extra)
    # Headless Chrome cannot click native permission dialogs. Seed the origin
    # in a disposable copy, then restore the production manifest before tests.
    manifest = build/"manifest.json"
    original = manifest.read_bytes()
    conf = json.loads(original)
    conf["optional_host_permissions"].remove(origin+"/*")
    conf["host_permissions"].append(origin+"/*")
    manifest.write_text(json.dumps(conf),encoding="utf8")
    ctx=start()
    if not ctx.service_workers:
        ctx.wait_for_event("serviceworker")
    ctx.close()
    manifest.write_bytes(original)
    ctx=start()
    ctx.route("**/*",route)
    sw=ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
    sw.evaluate("""async()=>{
      self.asr=0; self.trans=0
      self.fetch=async(url,o)=>{
       if(url.endsWith('/asr')){
         self.asr++
         if(self.sizes)self.sizes.push(o.body.get('file').size)
         return Response.json({text:self.voice||'This is a spoken sentence.'})
       }
       self.trans++
       const rows=JSON.parse(JSON.parse(o.body).messages[1].content).rows
       if(rows[0].draft){
         self.reviewRows=rows
         // As with fetch, navigating away must release the held review slot.
         o.signal.throwIfAborted()
         await new Promise(resolve=>{
           self.finishReview=resolve
           o.signal.addEventListener('abort',resolve,{once:true})
         })
         o.signal.throwIfAborted()
         const groups=[{first:0,last:0,zh:'不要将 retries 设为 0。'}]
         return Response.json({choices:[{message:{content:JSON.stringify({groups})}}]})
       }
       if(rows[0].text==='Start.' && self.expireTracks) {
         self.realClock=Date.now
         Date.now=()=>self.realClock()+31000
       }
       if(rows[0].text==='Start.' && self.limited) {
         self.limited.push(Date.now())
         if(self.limited.length===1)return new Response('',{status:429,headers:{'Retry-After':'2'}})
       }
       if(rows[0].text==='Retry.' && self.offline) {
         self.failures++
         return new Response('',{status:503})
       }
       if(rows[0].text==='Bad.')return Response.json({choices:[]})
       if(rows[0].text==='Second.' && !self.retried){
         self.retried=true
         return new Response('',{status:503})
       }
       if(['First.','Second.','Third.','After intro.'].includes(rows[0].text)){
         self.line=rows[0].text
         await new Promise(resolve=>{self.release=resolve;if(self.line==='Second.')self.releaseSecond=resolve})
       }
       const groups=rows.map(r=>({first:r.id,last:r.id,zh:r.text==='Open the file.'?'打开文件。':
         r.text==='Save the file.'?'保存文件。':'你好'}))
       return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({groups})}}]})
      }
      await chrome.storage.local.set({key:'sk-simulation-only',context:false,sync:false, 'visionGrant:deepseek':'youtube-only'})
    }""")
    page=ctx.pages[0]
    page.goto(video)
    popup=ctx.new_page()
    popup.goto("chrome-extension://"+sw.url.split("/")[2]+"/options.html")
    assert popup.evaluate("chrome.runtime.sendMessage({type:'biliPermission'})")=={}
    page.bring_to_front()
    def message(kind="info", **kwargs):
        return sw.evaluate("""async data=>{
         const [tab]=await chrome.tabs.query({url:'https://www.bilibili.com/*'})
         if(!tab)return null
         const info=await chrome.tabs.sendMessage(tab.id,{type:'info'}).catch(()=>null)
         return info && data.type!=='info'?chrome.tabs.sendMessage(tab.id,{id:info.id,...data}):info
        }""",dict(type=kind,**kwargs))
    def until(predicate,timeout=10000):
        for _ in range(timeout//200):
            if predicate():
                return
            page.wait_for_timeout(200)
        raise AssertionError((message(),counts()))
    def counts():
        return sw.evaluate("[self.asr,self.trans]")
    def change(part):
        page.evaluate("n=>history.pushState({},'', '?p='+n)",part)
        until(lambda:(message() or {}).get("id","").endswith(":"+str(part)))
    def records():
        return popup.evaluate("""async()=>{const db=await new Promise(res=>{const req=indexedDB.open('shuangmu-subtitles');req.onsuccess=()=>res(req.result)})
          return new Promise(res=>{const req=db.transaction('lines').objectStore('lines').getAll()
           req.onsuccess=()=>{db.close();res(req.result)}})}""")
    until(lambda: (message() or {}).get("status")=="ready")
    assert not message()["scope"]
    assert counts()==[0,1]
    assert page.locator(".sm-translate").count()==1
    until(lambda:page.locator(".sm-layer .zh").inner_text()=="你好")
    assert len(downloads)==2 and metadata==[10,10],(downloads,metadata)
    # A brief player-state gap and a seek must keep the already loaded track.
    page.evaluate("""() => {
      const saved = window.player.getManifest
      window.player.getManifest = () => {window.missed=true;window.player.getManifest=saved;return {cid:999}}
    }""")
    until(lambda:page.evaluate("!!window.missed"))
    page.evaluate("document.querySelector('video').currentTime=5")
    page.wait_for_timeout(1700)
    assert message()["status"]=="ready" and len(downloads)==2,(message(),metadata)
    assert counts()==[0,1]
    change(2)
    message("avoid",value=True)
    until(lambda:any(row.get("originalOnly") for row in records()))
    first=next(row for row in records() if row.get("originalOnly"))
    assert counts()==[1,1],counts()
    assert page.locator(".sm-layer .zh").text_content()==""
    until(lambda:"spoken" in page.locator(".sm-layer .orig").text_content(),2000)
    message("avoid",value=False)
    page.evaluate("t=>document.querySelector('video').currentTime=t",first["start"]+.1)
    until(lambda:counts()[1]==2)
    until(lambda:any(row["start"]==first["start"] and row["video"]==first["video"] and row["zh"] and row["expires"]==first["expires"] for row in records()))
    assert counts()[0]==1,counts()
    change(3)
    until(lambda:message()["status"]=="chinese")
    assert counts()==[1,2]
    prior = message()["instance"]
    page.evaluate("window.player.track={getAudioId:()=>2,getAudioList:()=>[{id:1,lang:'ja'},{id:2,lang:'zh'}]}")
    until(lambda:message()["instance"]!=prior and message()["status"]=="chinese")
    assert counts()==[1,2]
    page.evaluate("delete window.player.track")
    sw.evaluate("self.voice='这是一个中文测试视频'")
    change(4)
    until(lambda:message()["status"]=="chinese")
    page.wait_for_timeout(2800)
    assert counts()==[2,2],counts()
    change(5)
    until(lambda:message()["status"]=="biliLogin")
    assert counts()==[2,2]
    # A disabled ASR switch prevents even the language probe.
    sw.evaluate("chrome.storage.local.set({asr:false})")
    change(6)
    until(lambda:message()["status"]=="none")
    assert counts()==[2,2]
    sw.evaluate("self.voice='[Music]';chrome.storage.local.set({asr:true})")
    until(lambda:message()["status"]=="probe")
    page.wait_for_timeout(2800)
    assert counts()==[3,2]
    sw.evaluate("self.voice='Here is an English lesson.'")
    message("toggle",value=True)
    until(lambda:counts()[1]==3)
    assert counts()==[4,3]
    change(7)
    until(lambda:counts()[1]==4)
    assert counts()==[5,4]
    # The URL changes several seconds before the player switches to the new CID.
    page.evaluate("""() => {
      const saved = window.player.getManifest
      window.player.getManifest = () => ({p:7,cid:70,bvid:'BV1qW4y1a7fU'})
      history.pushState({},'', '?p=8')
      document.querySelector('video').currentTime=0
      setTimeout(()=>{window.player.getManifest=saved},4200)
    }""")
    until(lambda:counts()[1]==7)
    page.wait_for_timeout(400)
    assert metadata.count(80)==1 and len(downloads)==3,metadata
    assert message()["status"]=="ready" and counts()==[5,7]
    assert "失败" not in page.locator(".sm-layer aside").first.text_content()
    page.evaluate("document.querySelector('video').currentTime=18")
    until(lambda:message()["status"]=="format")
    page.evaluate("document.querySelector('video').currentTime=5")
    until(lambda:message()["status"]=="ready")
    assert "失败" not in page.locator(".sm-layer aside").first.text_content()
    assert counts()==[5,7]
    # Do not stop for prefetch. Stop when the second batch actually falls due.
    popup.select_option('#originalFamily','Georgia')
    popup.wait_for_function("async()=>(await chrome.storage.local.get('fonts')).fonts?.families?.original==='Georgia'")
    sw.evaluate("chrome.storage.local.set({sync:true,mode:'only'})")
    page.goto(video+"?p=9")
    until(lambda:sw.evaluate("self.line==='First.'"))
    assert page.evaluate("v.paused") and message()["status"]=="syncing"
    page.evaluate("v.playbackRate=5")
    sw.evaluate("self.release()")
    until(lambda:sw.evaluate("self.retried===true"))
    assert not page.evaluate("v.paused")
    until(lambda:page.evaluate("v.paused"))
    assert 9.8 <= page.evaluate("v.currentTime") <= 11.5
    assert message()["status"]=="syncing"
    stopped=page.evaluate("window.heldAt=performance.now();v.currentTime")
    panel=page.locator('.sm-progress')
    assert panel.is_visible() and '等待自动重试' in panel.inner_text()
    assert page.locator('.sm-layer .orig').text_content()==''
    page.wait_for_timeout(2000)
    assert panel.is_visible() and '正在翻译字幕' in panel.inner_text()
    assert '点击播放可跳过等待' in panel.inner_text() and '67%' in panel.inner_text()
    assert panel.locator('progress').evaluate('el=>el.value')==67
    if os.environ.get('WAIT_SCREENSHOT'):
        panel.screenshot(path=os.environ['WAIT_SCREENSHOT'])
    assert page.evaluate("v.paused") and message()["status"]=="syncing"
    assert abs(page.evaluate("v.currentTime")-stopped)<0.05
    assert sw.evaluate("self.line==='Second.'")
    until(lambda:not page.evaluate("v.paused"),4200)
    assert 4600 < page.evaluate("performance.now()-window.heldAt") < 5550
    assert page.locator('.sm-layer .orig').inner_text()=='Second.'
    assert 'Georgia' in page.locator('.sm-layer .orig').evaluate('el=>getComputedStyle(el).fontFamily')
    sw.evaluate("chrome.storage.local.set({mode:'zh'})")
    message('mode',mode='zh')
    until(lambda:sw.evaluate("self.line==='Third.'"))
    assert not page.evaluate("v.paused") and not panel.is_visible()
    until(lambda:page.evaluate("v.paused"))
    assert 31.8 <= page.evaluate("v.currentTime") <= 33.5
    sw.evaluate("self.releaseSecond()")
    page.wait_for_timeout(350)
    assert page.evaluate("v.paused") and panel.is_visible()
    assert page.locator('.sm-layer .orig').inner_text()=='Third.'
    page.evaluate("v.play()")
    page.wait_for_timeout(450)
    assert not page.evaluate("v.paused") and not panel.is_visible()
    sw.evaluate("self.release()")
    # Real media capture, through the background message size check and WAV encoder.
    sw.evaluate("self.sizes=[]")
    page.goto(video+"?p=10")
    until(lambda:sw.evaluate("self.sizes.length===1"),12000)
    assert sw.evaluate("self.sizes")==[192044]
    until(lambda:sw.evaluate("self.sizes.length>=2"),40000)
    assert sw.evaluate("self.sizes")==[192044,192044],sw.evaluate("self.sizes")
    until(lambda:message()["status"]=="speaking")
    assert not page.evaluate("v.paused")
    assert page.evaluate("pauses.every(time=>time<1)"), page.evaluate("pauses")
    assert not panel.is_visible()
    print("Captured 6s probe and 6s regular WAV, no mid-speech pauses")

    # Stop before metadata arrives, even with a cached first line or a reused video.
    def waiting_for_list(cid):
        until(lambda:page.evaluate("cid=>!!outstanding[cid]",cid))
        page.wait_for_timeout(450)
        state=page.evaluate("()=>[v.paused,v.currentTime,pauses]")
        assert state[0] and message()["status"]=="syncing",(cid,state,message())
        assert "正在检查字幕" in panel.inner_text() and "0%" in panel.inner_text()
        return state
    def release_list(cid):
        page.evaluate("cid=>outstanding[cid]()",cid)
    def playing_with_captions():
        until(lambda:message()["status"]=="ready" and page.evaluate("!v.paused"))
        until(lambda:page.locator(".sm-layer .zh").inner_text()=="你好")

    # Delay prefs until after history restoration and the first second of playback.
    sw.evaluate("""()=>{
      const execute=chrome.scripting.executeScript.bind(chrome.scripting)
      chrome.scripting.executeScript=async opts=>{
        if(opts.injectImmediately)await new Promise(resolve=>setTimeout(resolve,1600))
        return execute(opts)
      }
      self.restoreExecute=()=>{chrome.scripting.executeScript=execute}
    }""")
    page.goto(video+"?p=23")
    page.wait_for_function("v.readyState>=3")
    page.evaluate("v.currentTime=8")
    page.wait_for_function("v.currentTime>8.4")
    landed=waiting_for_list(230)
    assert abs(landed[1]-8)<.1,landed
    page.evaluate("v.play().catch(()=>{})")
    page.wait_for_timeout(250)
    assert page.evaluate("v.paused && Math.abs(v.currentTime-8)<.1")
    release_list(230)
    playing_with_captions()
    sw.evaluate("self.restoreExecute()")
    print("Delayed startup rewound to restored playback position once")
    page.goto(video+"?p=11")
    assert waiting_for_list(110)[1] < .15
    release_list(110)
    playing_with_captions()
    paid=counts()
    page.reload()
    first=waiting_for_list(110)
    assert first[1] < .15,first
    # Restoring a saved playback position must not release the startup wait.
    page.evaluate("v.currentTime=8")
    page.wait_for_timeout(300)
    assert page.evaluate("v.paused && Math.abs(v.currentTime-8)<.05")
    release_list(110)
    playing_with_captions()
    assert counts()==paid
    # The same video element is still playing when history.pushState changes P.
    before=page.evaluate("()=>{const t=v.currentTime;history.pushState({},'', '?p=12');return t}")
    advanced=waiting_for_list(120)[1]-before
    assert 0 <= advanced < .15,advanced
    change(13)
    waiting_for_list(130)
    release_list(120)
    page.wait_for_timeout(300)
    assert page.evaluate("v.paused") and counts()==paid
    release_list(130)
    playing_with_captions()
    assert counts()==[paid[0],paid[1]+1]
    change(14)
    waiting_for_list(140)
    # Site retries playback without any user input. A real play shortcut must still skip.
    page.evaluate("v.play().catch(()=>{})")
    page.wait_for_timeout(350)
    assert page.evaluate("v.paused") and panel.is_visible()
    pause_count=page.evaluate("pauses.length")
    page.evaluate("window.addEventListener('keydown',e=>{if(e.code==='Space')v.play()},{once:true})")
    page.keyboard.press("Space")
    release_list(140)
    playing_with_captions()
    assert page.evaluate("!v.paused") and page.evaluate("pauses.length")==pause_count
    change(15)
    waiting_for_list(150)
    release_list(150)
    until(lambda:message()["status"]=="chinese" and page.evaluate("!v.paused"))
    # Bilibili can run a long synchronous task after starting an already buffered
    # video. Its queued play event can arrive many frames too late.
    page.goto(video+"?p=17")
    until(lambda:page.evaluate("v.readyState>=3 && !!document.querySelector('.sm-translate')"))
    page.evaluate("v.currentTime=5")
    until(lambda:page.evaluate("!v.seeking && v.readyState>=3"))
    assert page.evaluate("v.paused && !outstanding[170]")
    page.evaluate("""()=>{const playing=v.play();const start=performance.now()
        while(performance.now()-start<650){} return playing}""")
    startup=waiting_for_list(170)
    assert abs(startup[1]-5) < .15, startup
    assert page.evaluate("!Object.hasOwn(v,'play')")
    release_list(170)
    playing_with_captions()
    print(f"Media advancement at reload {first[1]:.3f}s, part switch {advanced:.3f}s, busy page {startup[1]-5:.3f}s")
    # A silent opening must not release the wait while the first batch is pending.
    page.goto(video+"?p=18")
    waiting_for_list(180)
    release_list(180)
    until(lambda:sw.evaluate("self.line==='After intro.'"))
    page.wait_for_timeout(300)
    assert page.evaluate("v.paused") and "67%" in panel.inner_text()
    sw.evaluate("self.release()")
    until(lambda:page.evaluate("!v.paused"))
    # The next URL can become visible before the site replaces the media source.
    change(19)
    waiting_for_list(190)
    page.evaluate("""async()=>{
        window.oldList=outstanding[190]
        delete outstanding[190]
        v.src=URL.createObjectURL(await (await fetch('/tone')).blob())
        v.play().catch(()=>{})
    }""")
    assert waiting_for_list(190)[1] < .15
    page.evaluate("oldList()")
    page.wait_for_timeout(250)
    assert page.evaluate("v.paused")
    release_list(190)
    playing_with_captions()
    # Prefetch should not hold the safe first sentence. Only the due suspect line can pause.
    for part in [21,22]:
        sw.evaluate("self.finishReview=null")
        page.goto(video+f"?p={part}")
        waiting_for_list(part*10)
        release_list(part*10)
        until(lambda:sw.evaluate("!!self.finishReview"))
        assert message()['technical'] and message()['tutorial']=='auto'
        assert sw.evaluate("self.reviewRows.map(r=>r.text)")==["Don't set retries to 0."]
        until(lambda:page.evaluate("!v.paused && v.currentTime>0.3"))
        assert not panel.is_visible()
        until(lambda:page.evaluate("v.paused"))
        assert 1.89<=page.evaluate('v.currentTime')<=2.3
        assert '正在校对字幕' in panel.inner_text() and '75%' in panel.inner_text()
        if part==22:
            page.evaluate('v.play()')
            page.wait_for_timeout(400)
            assert page.evaluate("!v.paused") and not panel.is_visible()
        sw.evaluate("self.finishReview()")
        until(lambda:page.evaluate('!v.paused') and page.locator('.sm-layer .zh').inner_text()=='不要将 retries 设为 0。')
    print('Bilibili selective proofread hold, automatic resume and skip OK')
    sw.evaluate("chrome.storage.local.set({sync:false})")
    page.goto(video+"?p=16")
    until(lambda:page.evaluate("!!outstanding[160] && v.currentTime>.3"))
    assert page.evaluate("pauses.length===0")
    release_list(160)
    playing_with_captions()
    print("Bilibili startup, reload, rapid part changes, skip and sync-off OK")
    paid=counts()
    page.goto(video+"?p=20")
    until(lambda:page.evaluate("!!outstanding[200]"))
    release_list(200)
    until(lambda:page.locator(".sm-layer .zh").inner_text()=="打开文件。")
    assert page.locator(".sm-layer .orig").inner_text()=="Open the file."
    page.evaluate("v.currentTime=4.2")
    until(lambda:page.locator(".sm-layer .zh").inner_text()=="保存文件。")
    assert page.locator(".sm-layer .orig").inner_text()=="Save the file."
    assert counts()==[paid[0],paid[1]+1]
    print("Bilibili single sentence display OK")
    # CC can arrive independently of /x/player/v2. Do not send audio even
    # when metadata has no URL, or is initially empty on a part change.
    before_asr = counts()[0]
    for part in (27,24,25,26,28,29):
        page.goto(video+"?p="+str(part))
        until(lambda:page.evaluate("cid=>!!outstanding[cid]",part*10))
        if part==29:
            message("toggle",value=False)
        if part in (27,29):
            page.evaluate("nativeMenu(true)")
            page.wait_for_function("performance.getEntriesByType('resource').some(e=>e.name.includes('/bfs/subtitle/'))")
        if part==27:
            page.evaluate("""()=>{const xhr=new XMLHttpRequest()
              xhr.open('GET','https://aisubtitle.hdslb.com/bfs/subtitle/secondary.json')
              xhr.send()}""")
            page.wait_for_function("performance.getEntriesByType('resource').some(e=>e.name.endsWith('secondary.json'))")
        release_list(part*10)
        if part==29:
            message("toggle",value=True)
        if part==24:
            page.evaluate("setTimeout(()=>nativeMenu(),350)")
        until(lambda:message()["status"]=="ready",15000)
        assert counts()[0]==before_asr,counts()
        if part in (27,24,29):
            assert message()["source"]=="English(US)",message()
            assert str(part*10) in page.locator(".sm-layer .orig").inner_text()
            assert page.locator('[data-lan].bpx-state-active').count()==int(part!=24)
        if part==25:
            assert message()["selected"]=="5",message()
        if part==26:
            assert metadata.count(260)==2
        if part==28:
            assert metadata.count(280)>=3
    print("Bilibili native CC, delayed menu, automatic English fallback and ASR guard OK")
    sw.evaluate("chrome.storage.local.set({sync:true})")
    # Expire the worker's 30 s source cache, preserving the same CID and audio.
    for part,status,reads in [(31,'biliLogin',2),(32,'read',4)]:
        before=counts()
        sw.evaluate("self.expireTracks=true")
        page.goto(video+f"?p={part}")
        waiting_for_list(part*10)
        release_list(part*10)
        until(lambda:message()['status']==status)
        page.wait_for_timeout(1600)
        assert metadata.count(part*10)==reads, metadata
        assert counts()==[before[0],before[1]+1], counts()
        assert not page.evaluate("v.paused")
        sw.evaluate("Date.now=self.realClock;self.expireTracks=false")
    print("Login stopped immediately, stale track bounded at two rechecks")
    sw.evaluate("self.offline=true;self.failures=0")
    page.goto(video+'?p=33')
    waiting_for_list(330)
    release_list(330)
    until(lambda:sw.evaluate('self.failures===3'))
    page.evaluate('v.currentTime=33')
    until(lambda:page.locator('.sm-layer .orig').inner_text()=='Next.' and page.locator('.sm-layer .zh').inner_text()=='你好')
    assert sw.evaluate('self.failures')==3
    sw.evaluate("self.offline=false")
    print("Three failures did not block next batch")
    # An explicit full pass can fill only the failed gap behind a paused playhead.
    page.evaluate("v.pause()")
    before = counts()
    cache = message()["cache"]
    assert cache["failed"] == 1 and cache["available"] and cache["ready"] == 2, cache
    message("cacheWhole", enabled=True, token=cache["token"])
    until(lambda: message()["cache"]["ready"] == 3 and not message()["cache"]["whole"])
    assert counts() == [before[0], before[1]+1] and page.evaluate("v.paused")
    assert not message()["cache"]["failed"]
    print("Paused Bilibili full pass recovered only the missing subtitle")
    sw.evaluate("self.limited=[]")
    page.goto(video+'?p=34')
    waiting_for_list(340)
    release_list(340)
    until(lambda:sw.evaluate('self.limited.length===1') and not page.evaluate("v.paused"))
    until(lambda:page.locator('.sm-layer .zh').inner_text()=='你好')
    times=sw.evaluate("self.limited")
    assert len(times)==2 and times[1]-times[0]>=2000, times
    assert not page.evaluate("v.paused")
    print("Rate limit released playback, retried after",times[1]-times[0],"ms")
    page.evaluate("history.pushState({},'', '/bangumi/play/ep123')")
    until(lambda:page.locator(".sm-layer").count()==0)
    page.evaluate("history.pushState({},'', '/video/BV1qW4y1a7fU/')")
    until(lambda:page.locator(".sm-translate").count()==1)
    assert popup.evaluate("chrome.runtime.sendMessage({type:'biliPermission'})")=={}
    assert page.locator(".sm-translate").count()==1
    assert popup.evaluate("chrome.permissions.remove({origins:['https://www.bilibili.com/*']})")
    until(lambda:page.locator(".sm-layer").count()==0)
    assert not sw.evaluate("chrome.scripting.getRegisteredContentScripts()")
    popup.reload()
    popup.click('[data-panel=playback]')
    popup.wait_for_function("!!document.querySelector('#bili').onchange", timeout=4000)
    popup.evaluate("()=>{chrome.permissions.request=async()=>false}")
    popup.locator('#bili').click()
    until(lambda:not popup.locator('#bili').is_checked())
    assert "网站权限未变更" in popup.locator("body").inner_text()
    assert page.locator(".sm-translate").count()==0
    ctx.close()
    manifest.write_text(json.dumps(conf),encoding="utf8")
    ctx=start()
    if not ctx.service_workers:
        ctx.wait_for_event("serviceworker")
    ctx.close()
    manifest.write_bytes(original)
    ctx=start()
    ctx.route("**/*",route)
    sw=ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
    sw.evaluate("chrome.storage.local.set({auto:false})")
    page=ctx.pages[0]
    page.goto(video)
    until(lambda:page.locator(".sm-translate").count()==1)
    registered=sw.evaluate("chrome.scripting.getRegisteredContentScripts()")
    assert {(x["world"],x["runAt"],x["js"][0]) for x in registered}=={
        ("ISOLATED","document_start","player.js"),("MAIN","document_start","biliPreload.js")}
    ctx.close()
    print("Bilibili smoke OK")
