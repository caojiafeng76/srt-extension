"""Exercise actual decoded frames and extension routing. All model endpoints are mocked."""
from pathlib import Path
from tempfile import TemporaryDirectory
from playwright.sync_api import sync_playwright
import os, base64, shutil, json

root=Path(__file__).resolve().parents[1]
ext=root/'dist'
fixture="""<!doctype html><div id="movie_player"><video muted width="640" height="360"></video><div class="ytp-right-controls"></div></div>
<script>
const movie=document.querySelector('#movie_player'),v=document.querySelector('video')
movie.getPlayerResponse=()=>({playabilityStatus:{status:'OK'},videoDetails:{videoId:new URL(location.href).searchParams.get('v')},captions:{playerCaptionsTracklistRenderer:{captionTracks:[{baseUrl:location.origin+'/api/timedtext?v=VVVVVVVVVVV',languageCode:'en',vssId:'a.en',kind:'asr'}]}}})
</script>"""
# Use a locally recorded, silent video track. The video element decodes a real WebM blob.
record="""async()=>{
 const c=document.createElement('canvas');c.width=640;c.height=360
 const g=c.getContext('2d'),stream=c.captureStream(12),r=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'})
 const chunks=[]
 r.ondataavailable=e=>chunks.push(e.data)
 const done=new Promise(resolve=>r.onstop=resolve)
 r.start()
 for(let i=0;i<22;i++){
  g.fillStyle='#116a79';g.fillRect(0,0,640,360)
  g.fillStyle='#fff';g.font='35px Arial';g.fillText('Supabase / Row Level Security',40,180)
  g.fillStyle=i<8?'#ffaf45':'#1ffede';g.fillRect(40,210,390,12)
  await new Promise(resolve=>setTimeout(resolve,100))
 }
 r.stop();await done
 stream.getTracks().forEach(t=>t.stop())
 const reader=new FileReader()
 const ready=new Promise(resolve=>reader.onload=()=>resolve(reader.result))
 reader.readAsDataURL(new Blob(chunks,{type:'video/webm'}))
 return ready
}"""
mock="""()=>{
 self.visionCalls=[]
 self.fetch=async(url,options)=>{
 const b=JSON.parse(options.body)
 const openai=url.startsWith('https://api.openai.com/')
 const content=openai?b.input[0]?.content:b.messages[1].content
 if(openai && typeof b.input==='string'){
  return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({groups:[{first:0,last:0,zh:'打开它。'}]})}]}]})
 }
 let result
 if(Array.isArray(content)){
  const photos=content.slice(1).map(x=>openai?x.image_url:x.image_url.url)
  const input=JSON.parse(content[0].text.replace(/^JSON /,''))
  self.visionCalls.push({times:input.times,images:photos.map(p=>[p.slice(0,27),p.length]),model:b.model})
  if(self.hold)await new Promise(resolve=>self.release=resolve)
  result={scene:'Settings',terms:['Supabase'],revisions:[{index:0,zh:'开启行级安全策略。',evidence:'selected',certain:true,corrections:[]}]}
 }else result={groups:[{first:0,last:0,zh:'打开它。'}]}
 if(openai)return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]})
 return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(result)}}]})
 }
}"""
with sync_playwright() as pw, TemporaryDirectory(ignore_cleanup_errors=True) as profile:
    build=Path(profile)/'test-extension'
    shutil.copytree(ext,build)
    ext=build
    mf=build/'manifest.json'
    config=json.loads(mf.read_text(encoding='utf8'))
    config['host_permissions']+=config.pop('optional_host_permissions')
    mf.write_text(json.dumps(config),encoding='utf8')
    ctx=pw.chromium.launch_persistent_context(profile,headless=True,executable_path=os.getenv('CHROMIUM'),
        args=['--disable-extensions-except='+str(ext),'--load-extension='+str(ext),'--autoplay-policy=no-user-gesture-required','--host-resolver-rules=MAP api.deepseek.com ~NOTFOUND,MAP api.openai.com ~NOTFOUND'])
    try:
        sw=ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
        sw.evaluate(mock)
        sw.evaluate("chrome.storage.local.set({context:false,key:'sk-test-vision-only',sync:false})")
        tab=ctx.pages[0]
        tab.set_default_timeout(5000)
        ctx.route('https://www.youtube.com/watch?*',lambda r:r.fulfill(body=fixture,content_type='text/html'))
        ctx.route('https://www.youtube.com/api/timedtext*',lambda r:r.fulfill(json={'events':[{'tStartMs':0,'dDurationMs':60000,'segs':[{'utf8':'Turn this on.'}]}]}))
        tab.goto('https://www.youtube.com/watch?v=VVVVVVVVVVV')
        webm=tab.evaluate(record)
        def play(page=tab):
            page.evaluate('''async url=>{v.src=URL.createObjectURL(await (await fetch(url)).blob());v.playbackRate=.15;await v.play()}''',webm)
        play()
        tab.locator('.sm-layer .zh',has_text='打开它').wait_for()
        assert sw.evaluate('visionCalls.length')==0
        tab_id=sw.evaluate("async()=>(await chrome.tabs.query({url:'https://www.youtube.com/*'}))[0].id")
        popup=ctx.new_page()
        # An action popup doesn't take over the active tab. Emulate just that part.
        popup.add_init_script("if(location.protocol==='chrome-extension:')chrome.tabs.query=async()=>[{id:"+str(tab_id)+"}]")
        popup.goto(sw.url.replace('background.js','popup.html'))
        popup.click('#visionTools summary')
        tab.bring_to_front()
        popup.set_default_timeout(5000)
        def click(name):
            popup.locator('#'+name+':enabled').evaluate('el=>el.click()')
        click('visionAction')
        assert popup.input_value('#visionLimit')=='360'
        assert popup.locator('#visionConsent').is_visible()
        (root/'.work').mkdir(exist_ok=True)
        popup.locator('body').screenshot(path=str(root/'.work/vision-popup.png'))
        click('visionOnce')
        def fresh_video():
            assert popup.evaluate("chrome.runtime.sendMessage({type:'cacheClear'})")=={}
            tab.reload()
        def corrected():
            tab.locator('.sm-layer .zh',has_text='开启行级安全策略').wait_for(timeout=5500)
            assert tab.locator('.sm-layer .orig').text_content()=='Turn this on.'
        corrected()
        calls=sw.evaluate('visionCalls')
        assert len(calls)==1 and calls[0]['model']=='deepseek-flash'
        assert calls[0]['images'][0][0].startswith('data:image/jpeg;base64,/9j/') and calls[0]['images'][0][1]>1000
        assert not sw.evaluate("async()=>JSON.stringify(await chrome.storage.session.get(null)).includes('行级安全')")
        other=ctx.new_page()
        other.goto(tab.url)
        play(other)
        other.locator('.sm-layer .zh',has_text='打开它').wait_for(timeout=4500)
        other.wait_for_timeout(900)
        assert sw.evaluate('visionCalls.length')==1
        other.close()
        tab.bring_to_front()
        tab.reload()
        play()
        tab.locator('.sm-layer .zh',has_text='打开它').wait_for()
        tab.wait_for_timeout(1300)
        assert sw.evaluate('visionCalls.length')==1
        click('visionAction')
        click('visionRemember')
        tab.wait_for_timeout(1000)
        assert sw.evaluate('visionCalls.length')==1
        assert tab.locator('.sm-layer .zh').text_content()=='打开它。'
        fresh_video()
        play()
        corrected()
        sw.evaluate('self.hold=true')
        fresh_video()
        play()
        for _ in range(40):
            if sw.evaluate('!!self.release'):break
            tab.wait_for_timeout(100)
        assert sw.evaluate('!!self.release')
        popup.locator('#visionAction',has_text='关闭').wait_for()
        click('visionAction')
        tab.wait_for_timeout(300)
        sw.evaluate('release()')
        tab.wait_for_timeout(500)
        assert tab.locator('.sm-layer .zh').text_content()=='打开它。'
        assert sw.evaluate('async()=>(await chrome.storage.local.get("visionUsage")).visionUsage.length')==3
        print('Decoded video, popup grants, cache isolation, revocation and late results OK',flush=True)
        sw.evaluate("self.hold=false;chrome.storage.local.set({provider:'openai',openaiKey:'sk-test-vision-only',revision:'test-openai'})")
        tab.wait_for_timeout(1200)
        assert sw.evaluate('visionCalls.length')==3
        click('visionAction')
        click('visionRemember')
        fresh_video()
        play()
        corrected()
        assert sw.evaluate('visionCalls.at(-1).model')=='gpt-6-luna'
        sw.evaluate("chrome.storage.local.set({openaiModel:'gpt-6.2-sol'})")
        fresh_video()
        play()
        corrected()
        assert sw.evaluate('visionCalls.at(-1).model')=='gpt-6.2-sol'
        total=sw.evaluate('visionCalls.length')
        fresh_video()
        ctx.route('https://example.org/blocked.webm',lambda r:r.fulfill(body=base64.b64decode(webm.split(',')[1]),content_type='video/webm'))
        tab.evaluate("async()=>{v.src='https://example.org/blocked.webm';v.playbackRate=.2;await v.play()}")
        tab.locator('.sm-layer .zh',has_text='打开它').wait_for()
        popup.locator('#visionState',has_text='浏览器限制').wait_for()
        assert sw.evaluate('visionCalls.length')==total
        print('OpenAI model routing, provider separation and cross-origin fallback OK',flush=True)
        sw.evaluate("chrome.storage.local.set({visionLimit:60,visionUsage:Array(60).fill(Date.now())})")
        fresh_video()
        play()
        popup.locator('#visionState',has_text='已达上限').wait_for()
        tab.wait_for_timeout(800)
        assert sw.evaluate('visionCalls.length')==total
        sw.evaluate("chrome.storage.local.set({visionLimit:180})")
        corrected()
        assert sw.evaluate('visionCalls.length')==total+1
        print('Shared quota, tab isolation and tier changes OK',flush=True)
    except Exception:
        print(sw.evaluate('visionCalls'),popup.locator('#vision').inner_text() if 'popup' in globals() else '')
        print(sw.evaluate("""async()=>chrome.tabs.sendMessage((await chrome.tabs.query({url:'https://www.youtube.com/*'}))[0].id,{type:'info'})"""))
        raise
    finally:
        ctx.close()
