"""Run against dist in an offline Chromium profile with a controlled media clock."""

import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
build = Path(os.environ.get("EXTENSION_DIR", root / "dist")).resolve()
sol = "--sol" in sys.argv
url = "https://www.youtube.com/watch?v="
lesson = "PREFETCH001"
other = "PREFETCH002"
fixture = """<!doctype html><meta charset="utf-8">
<div id="movie_player" style="position:relative;width:920px;height:560px">
<video class="html5-main-video"></video><div class="ytp-right-controls"></div></div>
<script>
const v=document.querySelector("video")
const videoId=new URL(location.href).searchParams.get("v")
document.querySelector("#movie_player").getPlayerResponse=()=>({
  playabilityStatus:{status:'OK'},videoDetails:{videoId,title:videoId==='PREFETCH001'?'JavaScript tutorial':'Travel'},
  captions:{playerCaptionsTracklistRenderer:{captionTracks:[{
    baseUrl:location.origin+'/api/timedtext?v='+videoId,languageCode:'en',kind:'asr',vssId:'a.en'
  }]}}
})
</script>"""


def track(count):
    return {
        "events": [
            {
                "tStartMs": i * 3000,
                "dDurationMs": 3000,
                "segs": [{"utf8": "Wait 20 seconds." if i % 20 == 19 else f"Line {i}."}],
            }
            for i in range(count)
        ]
    }


def route(r):
    address = r.request.url
    if address.startswith("chrome-extension://"):
        return r.continue_()
    if address.startswith(url):
        return r.fulfill(body=fixture, content_type="text/html")
    if address.startswith("https://www.youtube.com/api/timedtext"):
        return r.fulfill(json=track(200 if lesson in address else 20))
    return r.abort()


mock = """async sol=>{
  self.requests=[]
  self.fetch=async(url,o)=>{
    const endpoint=sol?'https://api.openai.com/v1/responses':'https://api.deepseek.com/chat/completions'
    const payload=JSON.parse(o.body)
    if(url!==endpoint||o.headers.Authorization!=='Bearer sk-simulation-only'||
       payload.model!==(sol?'gpt-6.2-sol':'deepseek-flash'))
      throw Error('Unexpected request')
    const data=JSON.parse(sol?payload.input:payload.messages[1].content)
    const {rows}=data
    const type=!rows?'summary':rows[0].draft?'review':'draft'
    const req={type,ids:rows?.map(r=>r.id)}
    requests.push(req)
    if(self.hold===type) {
      self.hold=''
      self.signal=o.signal
      await new Promise(r=>{self.release=r;o.signal.addEventListener('abort',r,{once:true})})
    }
    req.aborted=o.signal.aborted
    const answer=!rows?{summary:'Subtitle cache',terms:[]}:{groups:rows.map(r=>({
      first:r.id,last:r.id,zh:r.text==='Wait 20 seconds.'?(r.draft?'等待 20 秒。':'等待 20 毫秒。'):'第'+r.id+'行。'
    })),terms:[]}
    const text=JSON.stringify(answer)
    if(sol)return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text}]}]})
    return Response.json({choices:[{message:{content:text}}]})
  }
  const provider=sol?{provider:'openai',openaiModel:'gpt-6.2-sol',openaiKey:'sk-simulation-only'}:{key:'sk-simulation-only'}
  await chrome.storage.local.set({...provider,context:true,asr:false,sync:false})
}"""

with sync_playwright() as pw, tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:

    def launch():
        return pw.chromium.launch_persistent_context(
            str(Path(folder) / "profile"),
            headless=True,
            executable_path=os.environ.get("CHROMIUM"),
            args=[
                "--disable-extensions-except=" + str(build),
                "--load-extension=" + str(build),
                "--host-resolver-rules=MAP * ~NOTFOUND",
            ],
        )

    if sol:
        # Seed the optional origin only in the temporary profile. Test with the real manifest.
        build = shutil.copytree(build, Path(folder) / "extension")
        manifest = build / "manifest.json"
        original = manifest.read_bytes()
        conf = json.loads(original)
        api = "https://api.openai.com/*"
        conf["optional_host_permissions"].remove(api)
        conf["host_permissions"].append(api)
        manifest.write_text(json.dumps(conf), encoding="utf8")
        seed = launch()
        if not seed.service_workers:
            seed.wait_for_event("serviceworker")
        seed.close()
        manifest.write_bytes(original)
    ctx = launch()
    ctx.route("**/*", route)
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
    ev = worker.evaluate
    ev(mock, sol)
    tab = ctx.pages[0]
    target = ev("async()=> (await chrome.tabs.query({active:true}))[0].id")
    popup = ctx.new_page()
    popup.add_init_script("chrome.tabs.query=async()=>[{id:" + str(target) + "}]")
    popup.goto(worker.url.replace("background.js", "popup.html"))
    options = ctx.new_page()
    options.goto(worker.url.replace("background.js", "options.html"))
    options.click("[data-panel=playback]")
    tab.bring_to_front()

    def info():
        return ev("id=>chrome.tabs.sendMessage(id,{type:'info'})", target)

    def saved():
        return ev("""async()=>{const db=await new Promise(resolve=>{
            const req=indexedDB.open('shuangmu-subtitles');req.onsuccess=()=>resolve(req.result)})
            const req=db.transaction('lines').objectStore('lines').getAll()
            return new Promise(resolve=>req.onsuccess=()=>{db.close();resolve(req.result)})
        }""")

    def until(check, timeout=8):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if check():
                return
            tab.wait_for_timeout(75)
        raise AssertionError((info(), ev("requests.slice(-4)")))

    def load(video, start=0):
        tab.goto(url + video)
        ev(
            """([id,start,length])=>chrome.scripting.executeScript({
          target:{tabId:id},args:[start,length],func:(start,length)=>{
            const v=document.querySelector('video')
            Object.defineProperties(v,{paused:{get:()=>!!v.dataset.paused},duration:{value:length},
              readyState:{value:4},currentTime:{get:()=>Number(v.dataset.time||start)}})
          }
        })""",
            [target, start, 600 if video == lesson else 60],
        )
        tab.locator(".sm-layer .zh").wait_for(state="visible", timeout=5000)

    def jump(t):
        tab.evaluate(
            """t=>{v.dataset.time=t;v.dispatchEvent(new Event('seeking'))
          v.dispatchEvent(new Event('seeked'))}""",
            t,
        )

    def click_whole(label):
        button = popup.locator("#cacheWhole:enabled", has_text=label)
        button.wait_for(timeout=4000)
        button.evaluate("b=>b.click()")

    def check_popup(state, ready):
        popup.locator("#cacheState", has_text=f"{ready} / 200").wait_for(timeout=4000)
        assert popup.locator("#cacheMeter").evaluate("el=>[el.value,el.max]") == [ready, 200]
        assert popup.locator("#cacheControls").evaluate("el=>el.scrollWidth<=el.clientWidth")
        if sol:
            box = popup.locator("body").bounding_box()
            bottom = popup.locator("#cacheProgress").bounding_box()
            box["height"] = bottom["y"] + bottom["height"] - box["y"] + 8
            popup.screenshot(clip=box, path=root / ".work" / f"smart-cache-{state}.png")

    load(lesson)
    if sol:
        popup.locator("#videoTools summary").wait_for()
        popup.locator("body").screenshot(path=root / ".work" / "compact-popup.png")
    popup.locator("#videoTools summary").click()
    assert options.locator("#smartCache").is_checked()
    until(lambda: info()["cache"]["ready"] == 20)
    tab.wait_for_timeout(300)
    assert info()["cache"]["ready"] == 20
    assert ev("requests[0].ids") == [0, 1, 2, 3]
    tab.evaluate("v.dataset.time=60")
    until(lambda: info()["cache"]["ready"] == 60)
    tab.wait_for_timeout(300)
    assert info()["cache"]["ready"] == 60
    assert ev("requests.filter(r=>r.type==='draft').at(-1).ids.length") == 20
    check_popup("auto", 60)
    print("First minute, then two-minute rolling window OK")

    jump(300)
    until(lambda: ev("requests.some(r=>r.type==='draft'&&r.ids[0]===100)"))
    assert len(ev("requests.find(r=>r.type==='draft'&&r.ids[0]===100).ids")) == 4
    until(lambda: info()["cache"]["ready"] == 100)
    tab.evaluate("v.dataset.paused='1'")
    ev("self.hold='draft'; self.release=null")
    click_whole("缓存整片")
    until(lambda: ev("!!self.release"))
    check_popup("whole", 100)
    click_whole("停止整片缓存")
    until(lambda: ev("self.signal.aborted"))
    before = ev("requests.length")
    tab.wait_for_timeout(450)
    assert ev("requests.length") == before
    assert not info()["cache"]["whole"]
    click_whole("缓存整片")
    until(lambda: info()["cache"]["ready"] == 200)
    popup.locator("#cacheWhole:disabled", has_text="已缓存整片").wait_for(timeout=4000)
    check_popup("complete", 200)
    records = saved()
    assert len(records) == 200
    assert all(not r.get("review") for r in records)
    assert all(r["zh"] == "等待 20 秒。" for r in records[19::20])
    ids = ev("requests.filter(r=>r.type==='draft'&&!r.aborted).flatMap(r=>r.ids)")
    assert sorted(ids) == list(range(200))
    assert ev("requests.filter(r=>r.type==='review').length") == 10
    before = ev("requests.length")
    load(lesson, 599)
    tab.wait_for_timeout(500)
    assert ev("requests.length") == before
    assert tab.locator(".sm-layer .zh").inner_text() == "等待 20 秒。"
    print("Jump priority, pause, stop, gap filling, tutorial corrections and replay OK")

    ev("self.hold='review'; self.release=null")
    load(other)
    until(lambda: ev("!!self.release"))
    until(lambda: len(saved()) == 220)
    record = next(r for r in saved() if r["video"] == other and r["start"] == 57)
    assert record["review"] and record["zh"] == "等待 20 毫秒。"
    before = ev("requests.length")
    load(other)
    until(lambda: ev("requests.length") > before)
    until(lambda: not info()["cache"]["reviews"] and not info()["cache"]["writes"])
    assert ev("n=>requests.slice(n).map(r=>r.type)", before) == ["review"]
    updated = next(r for r in saved() if r["video"] == other and r["start"] == 57)
    assert updated["expires"] == record["expires"] and updated["zh"] == "等待 20 秒。"
    assert not updated.get("review")
    print("Reload during ordinary review resumes only the unfinished check OK")

    # Turning checks off intentionally dismisses an unfinished ordinary check.
    popup.evaluate("id=>chrome.runtime.sendMessage({type:'cacheClear',id})", other)
    ev("self.hold='review'; self.release=null")
    load(other)
    until(lambda: ev("!!self.release"))
    until(lambda: len(saved()) == 220)
    options.click("[data-panel=translation]")
    options.locator("#smartReview").uncheck()
    until(lambda: ev("self.signal.aborted"))
    options.locator("#smartReview").check()
    popup.wait_for_function(
        "async()=>(await chrome.storage.local.get('smartReview')).smartReview===true"
    )
    before = ev("requests.length")
    load(other)
    tab.wait_for_timeout(350)
    assert ev("requests.length") == before
    print("Re-enabling ordinary checks does not revive a dismissed check on replay")

    # A jump into the middle of a slow, minute-long batch must request a
    # small batch at the new position, even when the old request was in flight.
    popup.evaluate("id=>chrome.runtime.sendMessage({type:'cacheClear',id})", lesson)
    ev("self.requests=[]")
    load(lesson)
    until(lambda: info()["cache"]["ready"] == 20)
    ev("self.hold='draft'; self.release=null")
    tab.evaluate("v.dataset.time=60")
    until(lambda: ev("!!self.release"))
    assert ev("requests.at(-1).ids.length") == 20
    jump(90)
    until(lambda: ev("self.signal.aborted"))
    until(lambda: ev("requests.some(r=>r.type==='draft'&&r.ids[0]===30)"))
    assert ev("requests.find(r=>r.type==='draft'&&r.ids[0]===30).ids") == [30, 31, 32, 33]
    jump(420)
    until(lambda: ev("requests.some(r=>r.type==='draft'&&r.ids.includes(199)&&r.aborted===false)"))
    until(lambda: sum(r["video"] == lesson and r["start"] >= 420 for r in saved()) == 60)
    assert info()["cache"]["ready"] < 200
    print("In-flight seek and automatic finishing within the last three minutes OK")

    options.click("[data-panel=playback]")
    options.locator("#smartCache").uncheck()
    popup.wait_for_function(
        "async()=>(await chrome.storage.local.get('smartCache')).smartCache===false"
    )
    options.reload()
    options.wait_for_function("()=>document.querySelector('#smartCache').onchange && !document.querySelector('#smartCache').checked")
    popup.evaluate("()=>chrome.runtime.sendMessage({type:'cacheClear'})")
    load(lesson)
    until(lambda: info()["cache"]["ready"] == 28)
    popup.locator("#cacheState", has_text="28 / 200").wait_for(timeout=4000)
    tab.evaluate("v.dataset.paused='1'")
    ev("self.hold='draft'; self.release=null")
    click_whole("缓存整片")
    until(lambda: ev("!!self.release"))
    popup.evaluate("id=>chrome.runtime.sendMessage({type:'cacheClear',id})", lesson)
    until(lambda: info()["cache"]["cleared"] and ev("self.signal.aborted"))
    tab.wait_for_timeout(500)
    assert not saved() and not info()["cache"]["whole"]
    print("Smart setting persists, manual mode works independently and clear stops work OK")
    ctx.close()
