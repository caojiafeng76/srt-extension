"""Isolated Chromium smoke test. Never contacts paid APIs or uses a real API key."""
from pathlib import Path
import os, sys, tempfile
from playwright.sync_api import sync_playwright

root=Path(__file__).resolve().parents[1]
(root/'.work').mkdir(exist_ok=True)
build=Path(os.environ.get("EXTENSION_DIR",root/"dist")).resolve()
profile=tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
sample='UF8uR6Z6KLc'
mock="""() => {
  self.calls=0
  self.asrCalls=0
  self.summaries=[]
  self.translations=[]
  self.hints=[]
  self.textSize=0
  self.fetch=async(url,options)=>{
    const openai=url.startsWith('https://api.openai.com/')
    if (options.headers.Authorization!=='Bearer '+(openai?'sk-test-openai-only':'sk-simulation-only')) throw Error('wrong service key')
    if(url==='https://api.deepseek.com/v1/tools/asr'||url==='https://api.openai.com/v1/audio/transcriptions'){
      if(openai && options.body.get('model')!=='gpt-transcribe') throw Error('wrong speech model')
      self.hints.push({openai,prompt:options.body.get('prompt'),keywords:options.body.getAll('keywords[]')})
      const file=options.body.get('file')
      if(file.type!=='audio/wav'||file.size>192044||file.size<300)throw Error('ASR request')
      const data=new Int16Array(await file.arrayBuffer(),44)
      if(!data.some(v=>Math.abs(v)>100))throw Error('silence')
      const id=++self.asrCalls
      if (self.holdAudio) {
        self.holdAudio=false
        self.heldSignal=options.signal
        await new Promise(resolve=>self.releaseAudio=resolve)
      }
      await new Promise(r=>setTimeout(r,self.asrDelay??100))
      if(self.termTest) return Response.json({text:++self.termCount===1?
        'This is a long introductory lesson about the PyTorch machine learning library.':'We use pie torch.'})
      return Response.json({text:'Spoken line '+id,duration_ms:data.length/16})
    }
    if(url!==(openai?'https://api.openai.com/v1/responses':'https://api.deepseek.com/chat/completions'))throw Error("unexpected destination")
    const b=JSON.parse(options.body)
    const input=JSON.parse(openai?b.input:b.messages[1].content)
    self.textSize+=JSON.stringify(input).length
    if(input.excerpt){
      self.summaries.push(input)
      if(self.holdSummary){
        self.holdSummary=false
        await new Promise(resolve=>self.releaseSummary=resolve)
      }
      const content=JSON.stringify({summary:'Topic '+self.summaries.length,terms:[{source:'PyTorch',target:'PyTorch'}]})
      if(openai)return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:content}]}]})
      return Response.json({choices:[{finish_reason:'stop',message:{content}}]})
    }
    self.translations.push(input)
    const {rows}=input
    if (rows.some(row=>row.text===self.forbiddenLine)) self.staleTranslation=true
    self.lastModel=b.model
    self.calls++
    if(self.statusCode)return new Response('',{status:self.statusCode})
    const groups=[]
    for(const row of rows){
      if(row.text==='I’m looking')continue
      groups.push({first:row.text==='forward to seeing you.'?row.id-1:row.id,last:row.id,zh:row.text==='forward to seeing you.'?'我很期待见到你。':'模拟翻译 '+(row.text.match(/^Spoken line ([0-9]+)$/)?.[1]??row.id)})
    }
    await new Promise(r=>setTimeout(r,self.delay??150))
    if(rows[0]?.text==='Wait 20 seconds.'){
      const manual=(openai?b.instructions:b.messages[0].content).includes('重新翻译这一句')
      groups[0].zh=manual?'请等 20 秒。':rows[0].draft?'等待 20 秒。':'等待 20 毫秒。'
      if(rows[0].draft && self.holdReview)await new Promise(resolve=>self.finishReview=resolve)
    }
    const result={groups}
    if(rows[0]?.text.includes('closure')){
      result.terms=[{source:'closure',target:'闭包'}]
      const manual=(openai?b.instructions:b.messages[0].content).includes('重新翻译这一句')
      for(const [i,g] of groups.entries()){
        g.zh=rows[i].text.startsWith('A closure')?'闭包捕获变量。':
          rows[i].draft?'不要把闭包中的 count 设为 0。':manual?'闭包中请勿将 count 设置为 0。':'把闭包中的 count 设为 0。'
      }
    }
    if(self.termTest && input.context?.terms.some(t=>t.source==='PyTorch') && rows[0].text==='We use pie torch.'){
      result.corrections=[{from:'pie torch',to:'PyTorch'}]
      groups[0].zh='我们用 PyTorch。'
    }
    if(openai)return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]})
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(result)}}]})
  }
}"""
with sync_playwright() as p:
    launch={}
    if os.environ.get('CHROMIUM'):launch['executable_path']=os.environ['CHROMIUM']
    def start():
        return p.chromium.launch_persistent_context(profile.name,headless=True,locale="zh-CN",viewport={"width":1360,"height":850},
        args=['--disable-extensions-except='+str(build),'--load-extension='+str(build),'--autoplay-policy=no-user-gesture-required','--host-resolver-rules=MAP api.deepseek.com ~NOTFOUND,MAP api.openai.com ~NOTFOUND'],**launch)
    ctx=start()
    sw=ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
    sw.evaluate(mock)
    ext=sw.url.split('/')[2]
    tab=ctx.pages[0]
    options=ctx.new_page()
    options.goto("chrome-extension://"+ext+"/options.html")
    def settings_panel(name):
        options.locator('[data-panel='+name+']').click()
    options.locator('#zhRange[min="10"]').wait_for(state='visible',timeout=8000)
    settings_panel('translation')
    options.locator("#key").fill("sk-simulation-only")
    options.locator("#save").click()
    options.locator('#remove').wait_for(state='visible',timeout=8000)
    assert options.locator('#sample span').evaluate_all('els=>els.map(e=>getComputedStyle(e).fontSize)')==['20px','16px']
    settings_panel('appearance')
    options.locator("body").screenshot(path=str(root/'.work/options.png'))
    tab.bring_to_front()
    tab.on("pageerror",lambda e: print('extension error',str(e)[:140]) if 'chrome-extension://' in str(e.stack) else None)
    # Read the actual extension IDB from its own origin.
    def saved(surface=None):
        return (surface or options).evaluate("""async()=>{const db=await new Promise(resolve=>{
            const req=indexedDB.open('shuangmu-subtitles'); req.onsuccess=()=>resolve(req.result)})
            return new Promise(resolve=>{
              const req=db.transaction('lines').objectStore('lines').getAll()
              req.onsuccess=()=>{db.close();resolve(req.result)}
            })
        }""")
    def clear_cache(vid=None):
        result=options.evaluate("id=>chrome.runtime.sendMessage(id?{type:'cacheClear',id}:{type:'cacheClear'})",vid)
        assert result=={},result
    def info():
        return sw.evaluate("""async ()=>{let [t]=await chrome.tabs.query({url:'https://www.youtube.com/*'});return await chrome.tabs.sendMessage(t.id,{type:'info'}).catch(()=>null)}""")
    def wait_status():
        last=None
        for _ in range(85):
            tab.wait_for_timeout(450)
            if len(sys.argv)>1:
                skip=tab.locator('#movie_player.ad-showing button.ytp-skip-ad-button').first
                if skip.is_visible():
                    try:skip.click(timeout=500)
                    except Exception:pass
            data=info()
            if not data:continue
            if last!=data['status']:
                last=data['status']
                print("state",data['id'],last,data['source'],data['count'],data['selected'],flush=True)
            if last in ['chinese','read','none','language','format','auth','network','live','ready','choose','missing','off','speaking','audio','permission','model','speechModel','funds']:return last
        return last
    def load(vid, immediate=False):
        tab.goto('https://www.youtube.com/watch?v='+vid,wait_until='domcontentloaded',timeout=36000)
        if len(sys.argv)==1:
            sw.evaluate("""async()=>{let [tab]=await chrome.tabs.query({url:'https://www.youtube.com/*'})
              await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>{
                const v=document.querySelector("video")
                Object.defineProperties(v,{paused:{value:false},readyState:{value:4},currentTime:{get:()=>Number(v.dataset.time||10.5)}})
              }})}""")
        else:
            # Autoplay can be suppressed even in the disposable test profile.
            tab.locator('#movie_player video').first.wait_for(state='attached',timeout=15000)
            tab.evaluate("""() => {
              const v=document.querySelector('#movie_player video')
              if (v.paused) v.play().catch(()=>{})
            }""")
        if immediate:return
        status=wait_status()
        if len(sys.argv)>1:
            if status=='idle':
                print('player',tab.evaluate("""()=>[document.querySelector('#movie_player video')?.readyState,
                    document.querySelector('#movie_player .ytp-error')?.innerText?.slice(0,140),
                    document.querySelector('#movie_player')?.getPlayerResponse?.()?.playabilityStatus?.status]"""))
            print(tab.evaluate("""()=>[document.querySelector('#movie_player video')?.currentTime,document.querySelector('#movie_player')?.classList.contains("ad-showing"),document.querySelector('.sm-translate')?.getBoundingClientRect().width,document.querySelector('.sm-layer')?.getBoundingClientRect().width,performance.getEntriesByType('resource').filter(e=>e.name.includes('/get_panel')).map(e=>e.decodedBodySize)]"""),flush=True)
        print('result',status,'calls',sw.evaluate('self.calls'),flush=True)
        return status
    if len(sys.argv)>1:
        for vid in sys.argv[1:]:
            try:
                status=load(vid)
                if status in ['ready','speaking']:
                    tab.locator('.sm-layer .zh').wait_for(state='visible',timeout=17000)
                    print('button',tab.locator('.sm-translate').count(), 'translated',tab.locator('.sm-layer .zh').text_content(timeout=1400).startswith("模拟翻译"),'asr',sw.evaluate('self.asrCalls'),flush=True)
            except Exception as exc:print(str(exc)[:180],flush=True)
    else:
        fixture="""<!DOCTYPE html><html><head><style>body{margin:0}#movie_player{position:relative;width:940px;height:530px;background:#b6d6d6}.ytp-right-controls{position:absolute;right:15px;bottom:10px}</style></head>
        <body><div id="movie_player"><video class="html5-main-video"></video><div class="ytp-right-controls"><button class="ytp-subtitles-button">CC</button></div></div>
        <script>
        const video=document.querySelector("video"),movie=document.querySelector("#movie_player")
        if(!/NNNNNNNNNNN|SSSSSSSSSS./.test(location.search))Object.defineProperties(video,{paused:{value:false},readyState:{value:4},currentTime:{value:10.5,writable:true}})
        movie.getPlayerResponse=()=>{
          const id=new URL(location.href).searchParams.get("v")
          const lang=id==="YYYYYYYYYYY"?"zh":"en"
          return {playabilityStatus:{status:'OK'},videoDetails:{videoId:id,title:id==='TTTTTTTTTTT'?'JavaScript closures':'Sample Lesson',isLive:id==="LLLLLLLLLLL"},captions:{playerCaptionsTracklistRenderer:{captionTracks:id==="NNNNNNNNNNN"&&!window.lateCC?[]:[{baseUrl:location.origin+"/api/timedtext?v="+id,languageCode:lang,kind:"asr",vssId:'a.'+lang}]}}}
        }
        const id=movie.getPlayerResponse().videoDetails.videoId
        if(id==='NNNNNNNNNNN'||id.startsWith('SSSSSSSSSS')){
          window.stops=[]
          video.addEventListener('pause',()=>stops.push({at:video.currentTime,when:performance.now()}))
          video.addEventListener('playing',()=>{if(stops.length)stops.at(-1).ms=performance.now()-stops.at(-1).when})
          if(location.search.includes('buffer=1'))
            window.__shuangmuBufferedAudio=(_,time,last)=>last<0&&time<6.9?{start:0,buffer:'__PCM__'}:null
          fetch('/test-tone.wav').then(r=>r.blob()).then(blob=>{
            video.src=URL.createObjectURL(blob)
            if(id.startsWith('SSSSSSSSSS')){
              video.onpause=()=>{ video.dataset.stopped=performance.now() }
              video.onplaying=()=>{if(video.dataset.stopped)video.dataset.wait=performance.now()-Number(video.dataset.stopped)}
              video.currentTime=10.1
            }
            video.play()
          })
        }
        if(id.startsWith("P")){
          window.ytcfg={get:()=>"test"}
          const tag="PAmodern_transcript_view",globalConfiguration={params:id}
          const command=id.endsWith("1")?{showEngagementPanelEndpoint:{identifier:{tag},globalConfiguration}}:
            {updateEngagementPanelContentCommand:{contentSourcePanelIdentifier:{tag},globalConfiguration}}
          const el=document.createElement("ytd-video-description-transcript-section-renderer")
          el.data={primaryButton:{buttonRenderer:{command:{commandExecutorCommand:{commands:[command]}}}}}
          document.body.append(el)
        }
        </script></body></html>"""
        import json
        import io, math, struct, wave, base64
        audio=io.BytesIO()
        with wave.open(audio,'wb') as wav:
            wav.setparams((1,2,16000,0,'NONE','NONE'))
            tone=b''.join(struct.pack('<h',int(12000*math.sin(i*math.pi/20))) for i in range(24000))
            wav.writeframes((tone+bytes(25600))*16)
        # Local, timed audio instead of a network-dependent YouTube stream.
        short=io.BytesIO()
        with wave.open(short,'wb') as wav:
            wav.setparams((1,2,16000,0,'NONE','NONE'))
            wav.writeframes((tone+bytes(25600))*3)
        buffered=fixture.replace('__PCM__',base64.b64encode(short.getvalue()).decode())
        ctx.route('https://www.youtube.com/test-tone.wav',lambda r:r.fulfill(body=audio.getvalue(),content_type='audio/wav'))
        cues=[(10000,1000,'I’m looking'),(11000,2000,'forward to seeing you.'),(15000,2000,'Yes!'),(1200000,4000,'Hello')]
        data={"events":[{"tStartMs":t,"dDurationMs":d,"segs":[{"utf8":s}]} for t,d,s in cues]}
        ctx.route('https://www.youtube.com/watch?*',lambda r:r.fulfill(body=buffered if 'buffer=1' in r.request.url else fixture,content_type='text/html'))
        ctx.route('https://www.youtube.com/api/timedtext*',lambda r:r.fulfill(body='' if '?v=P' in r.request.url else json.dumps(data),content_type='application/json'))
        def panel(route):
            body=route.request.post_data_json
            assert body['context']['client']['hl']=='en'
            endpoint={'videoId':body['params'],'startTimeSeconds':10.25}
            item={'transcriptSegmentViewModel':{'simpleText':'How are you?'}}
            route.fulfill(json={'macroMarkersPanelItemViewModel':{
                'onTap':{'innertubeCommand':{'watchEndpoint':endpoint}},
                'item':{'timelineItemViewModel':{'contentItems':[item]}}}})
        ctx.route('https://www.youtube.com/youtubei/v1/get_panel',panel)
        assert options.locator('#context').is_checked() and options.input_value('#contextMinutes')=='3'
        assert options.locator('#smartReview').is_checked()
        sw.evaluate('self.holdSummary=true')
        assert load(sample)=='ready'
        assert sw.evaluate('self.translations[0].context.title')=='Sample Lesson'
        tab.wait_for_timeout(200)
        assert sw.evaluate('self.summaries.length')==1
        sw.evaluate('self.releaseSummary()')
        zh=tab.locator('.sm-layer .zh')
        assert zh.text_content()=='我很期待见到你。'
        assert tab.locator('.sm-layer .orig').text_content()=='I’m looking forward to seeing you.'
        options.select_option('#originalFamily','Georgia')
        options.select_option('#zhFamily','KaiTi')
        tab.wait_for_function('''()=>{const root=document.querySelector('.sm-layer').shadowRoot
         return getComputedStyle(root.querySelector('.orig')).fontFamily.includes('Georgia') &&
           getComputedStyle(root.querySelector('.zh')).fontFamily.includes('KaiTi')}''')
        def subtitle_sizes():
            return [tab.locator('.sm-layer .'+cls).evaluate('e=>parseFloat(getComputedStyle(e).fontSize)') for cls in ('zh','orig')]
        assert subtitle_sizes()==[20,16]
        tab.locator('#movie_player').screenshot(path=str(root/'.work/overlay.png'))
        def check_sizes(cn,en):
            for _ in range(30):
                if subtitle_sizes()==[cn,en]: break
                tab.wait_for_timeout(50)
            assert subtitle_sizes()==[cn,en]
            assert options.locator('#sample span').evaluate_all('els=>els.map(e=>parseFloat(getComputedStyle(e).fontSize))')==[cn,en]
            for prefix,sz in [('zh',cn),('original',en)]:
                for suffix in ('Range','Size'):
                    assert options.locator('#'+prefix+suffix).input_value()==str(sz)
        def check_colors(cn,en):
            expected=[f"rgb({int(c[1:3],16)}, {int(c[3:5],16)}, {int(c[5:7],16)})" for c in (cn,en)]
            for _ in range(30):
                actual=[tab.locator('.sm-layer .'+cls).evaluate('e=>getComputedStyle(e).color') for cls in ('zh','orig')]
                if actual==expected:break
                tab.wait_for_timeout(50)
            assert actual==expected,actual
            assert options.locator('#sample span').evaluate_all('els=>els.map(e=>getComputedStyle(e).color)')==expected
            for prefix,color in [('zh',cn),('original',en)]:
                for suffix in ('Color','Hex'):
                    assert options.locator('#'+prefix+suffix).input_value()==color
        check_colors('#719ea0','#f2f6fa')
        options.locator('#zhHex').fill('FFC100')
        options.locator('#zhHex').press('Enter')
        check_colors('#ffc100','#f2f6fa')
        options.locator('#originalColor').fill('#abcdee')
        check_colors('#ffc100','#abcdee')
        options.locator('#originalHex').fill('#abc')
        options.locator('#originalHex').press('Enter')
        check_colors('#ffc100','#abcdee')
        options.locator('#zhSize').fill('23')
        check_sizes(23,16)
        options.locator('#originalRange').press('ArrowLeft')
        check_sizes(23,15)
        options.locator('#originalSize').fill('99')
        options.locator('#originalSize').press('Enter')
        check_sizes(23,15)
        options.reload()
        options.locator('#zhRange[min="10"]').wait_for()
        check_sizes(23,15)
        for mode in ('original','only','zh'):
            options.locator('[data-mode='+mode+']').click()
            tab.wait_for_timeout(220)
            check_colors('#ffc100','#abcdee')
            assert subtitle_sizes()==[23,15]
            assert tab.locator('.sm-layer .orig').is_visible()==(mode!='only')
            assert zh.evaluate("e=>e.parentElement.firstChild.className")==('orig' if mode=='original' else 'zh')
        options.click('#reset summary')
        options.locator('#resetColors').click()
        check_colors('#719ea0','#f2f6fa')
        check_sizes(23,15)
        options.locator('#zhColor').fill('#aabbcc')
        options.locator('#originalHex').fill('#ffffff')
        options.click('#reset summary')
        options.locator('#resetFonts').click()
        check_colors('#aabbcc','#ffffff')
        check_sizes(20,16)
        assert options.input_value('#originalFamily')=='Georgia' and options.input_value('#zhFamily')=='KaiTi'
        assert sw.evaluate('self.calls')==1
        for t,expected in [(13,'MISSING'),(1201,'模拟翻译 3'),(11,'我很期待见到你。')]:
            tab.evaluate("t=>{video.dataset.time=t;video.dispatchEvent(new Event('seeking'));video.dispatchEvent(new Event('seeked'))}",t)
            tab.wait_for_timeout(480)
            assert (zh.text_content() or 'MISSING')==expected
        assert sw.evaluate('self.calls')==2
        tab.locator('.sm-translate').click()
        assert not zh.is_visible()
        tab.locator('.sm-translate').click()
        assert wait_status()=='ready' and sw.evaluate('self.calls')==2
        assert load('YYYYYYYYYYY')=='chinese'
        settings_panel('playback')
        assert options.locator('#asr').is_checked()
        options.locator('#asr').uncheck()
        assert load('NNNNNNNNNNN')=='none'
        assert sw.evaluate('self.calls')==2 and sw.evaluate('self.asrCalls')==0
        sw.evaluate('self.delay=1250')
        load('AAAAAAAAAAA',immediate=True)
        for _ in range(30):
            if sw.evaluate('self.calls')==3:break
            tab.wait_for_timeout(100)
        assert sw.evaluate('self.calls')==3
        assert tab.locator('.sm-layer .orig').text_content()=='I’m looking'
        sw.evaluate('self.delay=100')
        tab.evaluate("""()=>{video.dataset.time=1201;video.playbackRate=2;
            video.dispatchEvent(new Event('seeking'));video.dispatchEvent(new Event('seeked'))}""")
        tab.wait_for_timeout(550)
        assert zh.text_content()=='模拟翻译 3'
        tab.wait_for_timeout(1000)
        assert zh.text_content()=='模拟翻译 3'
        assert sw.evaluate('self.calls')==4
        settings_panel('appearance')
        options.locator('#zhRange').press('ArrowDown')
        options.locator('#originalSize').fill('18')
        check_sizes(19,18)
        tab.evaluate("()=>movie.requestFullscreen()")
        assert zh.is_visible()
        assert subtitle_sizes()==[19,18]
        check_colors('#aabbcc','#ffffff')
        tab.evaluate("()=>document.exitFullscreen()")
        for vid,status in [('YYYYYYYYYYY','chinese'),('LLLLLLLLLLL','live'),(sample,'ready')]:
            tab.evaluate("""v=>{history.pushState({},'', '/watch?v='+v);
                video.dataset.time=11;document.dispatchEvent(new Event('yt-navigate-finish'))}""",vid)
            assert wait_status()==status and info()['id']==vid
            assert tab.locator('.sm-translate').count()==tab.locator('.sm-layer').count()==1
        assert sw.evaluate('self.calls')==4
        check_sizes(19,18)
        for vid in ['PPPPPPPPPP1','PPPPPPPPPP2']:
            assert load(vid)=='ready' and info()['source']=='转写文稿'
            assert tab.locator('.sm-layer .orig').text_content()=='How are you?'
        settings_panel('playback')
        options.locator('#asr').check()
        assert sw.evaluate('self.asrCalls')==0 and sw.evaluate('self.calls')==6
        # Use a real HTMLMediaElement and decoded PCM, not the fixture playback clock.
        tab.goto('https://www.youtube.com/watch?v=NNNNNNNNNNN',wait_until='domcontentloaded')
        assert wait_status()=='speaking'
        assert tab.locator('.sm-layer .orig').text_content()=='Spoken line 1'
        assert zh.text_content()=='模拟翻译 1'
        assert sw.evaluate('self.asrCalls')==1
        assert sw.evaluate('self.hints[0].prompt') is None
        assert tab.evaluate('!video.paused && stops.length===2'),tab.evaluate('stops')
        sw.evaluate('self.asrDelay=2400')
        tab.wait_for_function('stops.length===2 && stops[1].ms>0',timeout=4500)
        assert 0<tab.evaluate('stops[1].ms')<5000
        assert zh.is_visible()
        for _ in range(55):
            if sw.evaluate('self.asrCalls')==2:break
            tab.wait_for_timeout(100)
        assert sw.evaluate('self.asrCalls')==2
        assert tab.evaluate('video.paused && stops.length===3')
        print('realtime holds',tab.evaluate('stops'),flush=True)
        tab.evaluate('video.currentTime=16;video.pause()')
        tab.wait_for_timeout(2700)
        assert not zh.is_visible() and sw.evaluate('self.calls')==7
        tab.evaluate('video.play()')
        sw.evaluate('self.asrDelay=100')
        assert wait_status()=='speaking'
        assert tab.locator('.sm-layer .orig').text_content()=='Spoken line 3'
        options.locator('#asr').uncheck()
        assert wait_status()=='none'
        tab.wait_for_timeout(2500)
        assert sw.evaluate('self.asrCalls')==3 and not zh.is_visible()
        # Keep ad audio out. If captions arrive after listening starts, recheck before uploading.
        tab.evaluate("movie.classList.add('ad-showing')")
        options.locator('#asr').check()
        tab.wait_for_timeout(2700)
        assert sw.evaluate('self.asrCalls')==3
        tab.evaluate("movie.classList.remove('ad-showing')")
        for _ in range(80):
            if info()['status']=='listening':break
            tab.wait_for_timeout(50)
        assert info()['status']=='listening'
        tab.evaluate("window.lateCC=true")
        for _ in range(70):
            if info()['source']=='字幕轨':break
            tab.wait_for_timeout(100)
        assert info()['source']=='字幕轨'
        assert sw.evaluate('self.asrCalls')==3
        assert options.locator('#sync').is_checked()
        for variant,delay in [('1',950),('2',7600),('3',1800),('4',1000)]:
            sw.evaluate('ms=>self.delay=ms',delay)
            if variant=='4':options.locator('#sync').uncheck()
            tab.goto('https://www.youtube.com/watch?v=SSSSSSSSSS'+variant,wait_until='domcontentloaded')
            if variant=='4':
                assert wait_status()=='ready'
                assert not tab.evaluate('video.dataset.stopped')
                options.locator('#sync').check()
                break
            for _ in range(80):
                if (info() or {}).get('status')=='syncing':break
                tab.wait_for_timeout(40)
            assert tab.evaluate('video.paused') and info()['status']=='syncing'
            if variant=='3':
                tab.evaluate('video.play()')
                tab.wait_for_timeout(180)
                assert not tab.locator('.sm-progress').is_visible()
                tab.evaluate('video.pause()')
                assert wait_status()=='ready'
                assert tab.evaluate('video.paused')
                continue
            if variant=='2':
                tab.wait_for_timeout(3000)
                assert tab.evaluate('video.paused') and info()['status']=='syncing'
                panel=tab.locator('.sm-progress')
                assert panel.is_visible() and '67%' in panel.inner_text()
                assert '点击播放可跳过等待' in panel.inner_text()
            for _ in range(160):
                if tab.evaluate('video.dataset.wait'):break
                tab.wait_for_timeout(50)
            held=float(tab.evaluate('video.dataset.wait'))
            print('startup wait ms',held,flush=True)
            assert (700<held<3000 if variant=='1' else 4900<held<5500)
            assert not tab.evaluate('video.paused')
            assert not tab.locator('.sm-progress').is_visible()
            if variant=='1':
                assert zh.text_content()=='我很期待见到你。'
            else:
                tab.wait_for_timeout(3000)
                assert not tab.evaluate('video.paused')
                assert any(row['video'].endswith('SSSSSSSSSS2') for row in saved())
        # Independent pre-read timing test needs a cold audio cache.
        clear_cache('NNNNNNNNNNN')
        sw.evaluate('self.delay=100;self.asrDelay=3000')
        tab.goto('https://www.youtube.com/watch?v=NNNNNNNNNNN&buffer=1',wait_until='domcontentloaded')
        tab.wait_for_function('stops.length===2 && video.paused',timeout=13000)
        assert info()['source']=='语音识别（预读）'
        assert not zh.is_visible()
        assert 1.95<tab.evaluate('video.currentTime')<2.55
        tab.wait_for_function('stops.length===2 && stops[1].ms>0',timeout=5800)
        assert 300<tab.evaluate('stops[1].ms')<5900
        assert tab.locator('.sm-layer .orig').text_content()=='Spoken line 5'
        tab.wait_for_function('stops.length===3 && video.paused',timeout=4800)
        print('ahead holds',tab.evaluate('stops'),flush=True)
        tab.evaluate('video.play()')
        tab.wait_for_timeout(400)
        assert tab.evaluate('!video.paused && stops.length===3')
        tab.evaluate('video.pause()')
        sw.evaluate('self.asrDelay=100')
        total=sw.evaluate('self.calls')
        sw.evaluate('self.statusCode=401')
        assert load('BBBBBBBBBBB')=='auth'
        assert load('CCCCCCCCCCC')=='auth'
        assert sw.evaluate('self.calls')==total+1
        settings_panel('translation')
        options.once('dialog',lambda dialog:dialog.accept())
        options.locator('#remove').click()
        assert wait_status()=='missing'
        assert load('DDDDDDDDDDD')=='missing' and sw.evaluate('self.calls')==total+1
        assert not sw.evaluate("async()=>!!(await chrome.storage.local.get('key')).key")
        tab.close()
        options.locator("#key").fill("sk-simulation-only")
        options.locator("#save").click()
        options.locator("#remove").wait_for(state='visible')
        options.locator('#smartReview').uncheck()
        options.wait_for_function("async()=>(await chrome.storage.local.get('smartReview')).smartReview===false")
        ctx.close()
        ctx=start()
        options=ctx.pages[0]
        options.goto("chrome-extension://"+ext+"/options.html")
        settings_panel('translation')
        options.locator("#remove").wait_for(state='visible',timeout=4000)
        assert options.locator("#key").input_value()==''
        assert not options.locator('#smartReview').is_checked()
        options.locator('#smartReview').check()
        assert options.locator('#zhSize').input_value()=='19'
        assert options.locator('#originalSize').input_value()=='18'
        assert options.locator('#zhHex').input_value()=='#aabbcc'
        assert options.locator('#originalHex').input_value()=='#ffffff'
        assert options.evaluate("async()=>Object.keys(await chrome.storage.session.get(null)).length===0")
        print("smoke OK",flush=True)
        allowed="chrome.permissions.contains({origins:['https://api.openai.com/*']})"
        assert not options.evaluate(allowed)
        assert options.locator('#provider').input_value()=='deepseek'
        # Headless Chromium cannot interact with its native permission dialog.
        options.evaluate("chrome.permissions.request=async()=>false")
        options.select_option('#provider','openai')
        options.locator('#provider:enabled').wait_for()
        assert options.input_value('#provider')=='deepseek'
        assert options.locator('#result').text_content()=='未授权'
        assert not options.evaluate(allowed)
        ctx.close()

        # Seed a granted origin in an isolated fixture. All behavior checks run
        # after restoring the exact optional-permission production manifest.
        import shutil
        dest=Path(profile.name)/'test-extension'
        shutil.copytree(build,dest)
        build=dest
        manifest=dest/'manifest.json'
        original=manifest.read_bytes()
        def grant_fixture():
            pregrant=json.loads(original)
            pregrant['host_permissions']+=pregrant.pop('optional_host_permissions')
            manifest.write_text(json.dumps(pregrant),encoding='utf8')
            try:
                seed=start()
                worker=seed.service_workers[0] if seed.service_workers else seed.wait_for_event('serviceworker')
                assert worker.evaluate(allowed)
                seed.close()
            finally:
                manifest.write_bytes(original)
        def open_fixture():
            global ctx,sw,tab,options
            ctx=start()
            sw=ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
            sw.evaluate(mock)
            tab=ctx.pages[0]
            options=ctx.new_page()
            options.goto(sw.url.replace('background.js','options.html'))
            settings_panel('translation')
            options.locator('#provider:enabled').wait_for()
            assert options.evaluate(allowed)
            ctx.route('https://www.youtube.com/watch?*',lambda r:r.fulfill(body=buffered if 'buffer=1' in r.request.url else fixture,content_type='text/html'))
            ctx.route('https://www.youtube.com/api/timedtext*',lambda r:r.fulfill(json=data))
            ctx.route('https://www.youtube.com/test-tone.wav',lambda r:r.fulfill(body=audio.getvalue(),content_type='audio/wav'))
        def switch(provider):
            options.select_option('#provider',provider)
            options.locator('#provider:enabled').wait_for(timeout=4000)
            assert options.input_value('#provider')==provider
        def save_key(value):
            options.fill('#key',value)
            options.click('#save')
            options.locator('#remove').wait_for(state='visible',timeout=3000)
        grant_fixture()
        open_fixture()
        save_key('sk-simulation-only')
        assert load(sample)=='ready'
        options.fill('#key','sk-an-unsaved-input')
        switch('openai')
        assert options.input_value('#key')=='' and options.locator('#remove').is_hidden()
        assert options.input_value('#model')=='gpt-6-luna'
        assert wait_status()=='ready' and sw.evaluate("self.calls")==1
        assert tab.locator('.sm-layer .zh').text_content()=='我很期待见到你。'
        save_key('sk-test-openai-only')
        assert wait_status()=='ready'
        assert sw.evaluate('[self.calls,self.lastModel,self.asrCalls]')==[1,'deepseek-flash',0]
        assert sw.evaluate('self.summaries.length')==1
        clear_cache(sample)
        assert load(sample)=='ready'
        assert sw.evaluate('[self.calls,self.lastModel,self.asrCalls]')==[2,'gpt-6-luna',0]
        options.locator('body').screenshot(path=str(root/'.work/openai-options.png'))
        options.select_option('#model','gpt-6.2-sol')
        tab.wait_for_timeout(400)
        assert sw.evaluate('self.calls')==2 and info()['status']=='ready'
        assert load(sample)=='ready'
        assert sw.evaluate('[self.calls,self.lastModel]')==[2,'gpt-6-luna']
        clear_cache(sample)
        assert load(sample)=='ready'
        assert sw.evaluate('[self.calls,self.lastModel]')==[3,'gpt-6.2-sol']
        options.select_option('#model','gpt-6-luna')
        assert load(sample)=='ready' and sw.evaluate('self.calls')==3
        tab.locator('.sm-translate').click()
        assert wait_status()=='off'
        switch('deepseek')
        assert wait_status()=='off'
        switch('openai')
        assert wait_status()=='off'
        assert load('YYYYYYYYYYY')=='chinese' and sw.evaluate('self.asrCalls')==0
        settings_panel('playback')
        options.locator('#asr').uncheck()
        tab.goto('https://www.youtube.com/watch?v=NNNNNNNNNNN')
        assert wait_status()=='none' and sw.evaluate('self.asrCalls')==0
        options.locator('#asr').check()
        settings_panel('translation')
        assert wait_status()=='speaking'
        assert sw.evaluate('self.lastModel')=='gpt-6-luna'
        assert 'Sample Lesson' in sw.evaluate('self.hints[0].prompt')
        before=sw.evaluate('[self.calls,self.asrCalls,self.summaries.length]')
        # Recognition was switched on mid-video. Replay the actual saved
        # interval, excluding audio played before the user enabled it.
        segment=next(x for x in saved() if x['text']=='Spoken line 1')
        tab.evaluate("t=>{video.currentTime=t; video.play()}",(segment['start']+segment['end'])/2)
        tab.wait_for_function('!video.seeking')
        tab.wait_for_timeout(250)
        tab.locator('.sm-layer .orig',has_text='Spoken line 1').wait_for(timeout=4500)
        assert before==sw.evaluate('[self.calls,self.asrCalls,self.summaries.length]'),(before,segment,sw.evaluate('[self.calls,self.asrCalls,self.summaries.length]'))
        print('Realtime audio replay without additional requests OK',flush=True)
        tab.evaluate('video.pause()')
        tab.goto('https://www.youtube.com/watch?v=NNNNNNNNNNN&buffer=1')
        assert wait_status()=='speaking'
        assert info()['source']=='语音识别（预读）'
        tab.evaluate('video.pause()')
        tab.wait_for_timeout(1000)
        audio_calls=sw.evaluate('self.asrCalls')
        options.select_option('#model','gpt-6.2-sol')
        tab.wait_for_timeout(600)
        assert audio_calls==sw.evaluate('self.asrCalls')
        # Complete an old transcription after switching providers. Its text
        # must not get translated with either key, even if fetch ignores abort.
        clear_cache('NNNNNNNNNNN')
        sw.evaluate('self.holdAudio=true')
        tab.goto('https://www.youtube.com/watch?v=NNNNNNNNNNN&buffer=1')
        for _ in range(60):
            if sw.evaluate('!!self.releaseAudio'):break
            tab.wait_for_timeout(100)
        assert sw.evaluate('!!self.releaseAudio')
        sw.evaluate("self.forbiddenLine='Spoken line '+self.asrCalls")
        switch('deepseek')
        assert sw.evaluate('self.heldSignal.aborted')
        sw.evaluate('self.releaseAudio()')
        tab.wait_for_timeout(500)
        assert not sw.evaluate('self.staleTranslation')
        assert load(sample)=='ready'
        switch('openai')
        assert wait_status()=='ready'
        sw.evaluate('self.statusCode=401')
        assert load('OOOOOOOOOOO')=='auth'
        sw.evaluate('self.statusCode=0')
        switch('deepseek')
        assert wait_status()=='ready' and sw.evaluate('self.lastModel')=='deepseek-flash'
        switch('openai')
        assert wait_status()=='ready'
        clear_cache('OOOOOOOOOOO')
        assert load('OOOOOOOOOOO')=='auth'
        assert options.evaluate("chrome.permissions.remove({origins:['https://api.openai.com/*']})")
        assert wait_status()=='permission'
        options.locator('#grant').wait_for(state='visible')
        assert not options.evaluate(allowed)
        before=sw.evaluate('self.calls')
        assert load('VVVVVVVVVVV')=='permission'
        assert sw.evaluate('self.calls')==before
        ctx.close()
        grant_fixture()
        open_fixture()
        assert options.input_value('#provider')=='openai' and options.input_value('#model')=='gpt-6.2-sol'
        assert options.input_value('#key')=='' and options.locator('#remove').is_visible()
        assert load(sample)=='ready' and sw.evaluate('self.calls===0 && self.summaries.length===0')
        print('Reopened profile, cross-provider and keyless cache OK',flush=True)
        clear_cache('NNNNNNNNNNN')
        sw.evaluate('self.termTest=true;self.termCount=0')
        tab.goto('https://www.youtube.com/watch?v=NNNNNNNNNNN&buffer=1')
        tab.locator('.sm-layer .orig',has_text='We use PyTorch.').wait_for(timeout=12000)
        assert tab.locator('.sm-layer .zh').text_content()=='我们用 PyTorch。'
        assert sw.evaluate("self.hints.some(x=>x.keywords.includes('PyTorch'))")
        assert sw.evaluate("self.summaries.filter(x=>x.excerpt.includes('introductory')).length===1")
        sw.evaluate('self.termTest=false')
        tab.wait_for_timeout(500)
        before=sw.evaluate('[self.calls,self.asrCalls,self.summaries.length]')
        tab.reload()
        tab.locator('.sm-layer .orig',has_text='We use PyTorch.').wait_for(timeout=6500)
        assert before==sw.evaluate('[self.calls,self.asrCalls,self.summaries.length]')
        print('Buffered audio replay without additional requests OK',flush=True)
        assert load(sample)=='ready'
        options.once('dialog',lambda dialog:dialog.accept())
        options.click('#remove')
        assert wait_status()=='ready'
        switch('deepseek')
        assert wait_status()=='ready'
        assert sw.evaluate("async()=>{const p=await chrome.storage.local.get(null);return p.key==='sk-simulation-only'&&!p.openaiKey}")
        print('OpenAI smoke OK',flush=True)
        # Check the overlay against another time range without reading a real video.
        timeline={"events":[{"tStartMs":t*1000,"dDurationMs":2000,"segs":[{"utf8":s}]}
                            for t,s in [(10,'PyTorch.'),(100,'An example.'),(190,'A new topic.'),(310,'Another sentence.'),(550,'Last.')]]}
        ctx.route('https://www.youtube.com/api/timedtext?v=CCCCCCCCCCC*',lambda r:r.fulfill(json=timeline))
        initial=sw.evaluate('self.summaries.length')
        assert load('CCCCCCCCCCC')=='ready'
        def jump(t):
            tab.evaluate("t=>{video.dataset.time=t;video.dispatchEvent(new Event('seeking'));video.dispatchEvent(new Event('seeked'))}",t)
            tab.wait_for_timeout(650)
        jump(100)
        assert sw.evaluate('self.translations.at(-1).context.terms[0].source')=='PyTorch'
        jump(190)
        assert sw.evaluate('self.summaries.length')==initial+2
        jump(10)
        assert sw.evaluate('self.summaries.length')==initial+2
        options.select_option('#contextMinutes','1')
        tab.wait_for_timeout(300)
        assert sw.evaluate('self.summaries.length')==initial+2
        jump(310)
        assert sw.evaluate('self.summaries.length')==initial+3
        options.locator('#context').uncheck()
        assert options.locator('#contextMinutes').is_hidden()
        tab.wait_for_timeout(300)
        jump(550)
        assert sw.evaluate('self.translations.at(-1).context===undefined')
        assert sw.evaluate('self.summaries.length')==initial+3
        print('Context smoke OK',sw.evaluate('({translations:calls,summaries:summaries.length,asr:asrCalls,chars:textSize})'),flush=True)
        ctx.close()
        open_fixture()
        assert not options.locator('#context').is_checked()
        assert options.input_value('#contextMinutes')=='1'
        assert load('CCCCCCCCCCC')=='ready'
        # The fixture deliberately changed contents after restart.
        assert sw.evaluate('self.summaries.length===0 && self.calls===1 && !self.translations[0].context')
        assert load('CCCCCCCCCCC')=='ready'
        assert sw.evaluate('self.calls===1')
        changed=json.loads(json.dumps(data))
        changed['events'][2]['segs'][0]['utf8']='Changed sentence.'
        ctx.route('https://www.youtube.com/api/timedtext?v=CCCCCCCCCCC*',lambda r:r.fulfill(json=changed))
        assert load('CCCCCCCCCCC')=='ready'
        tab.wait_for_timeout(500)
        assert sw.evaluate('self.calls===2 && self.translations.at(-1).rows.length===1 && self.translations.at(-1).rows[0].id===2')
        assert sw.evaluate('!self.translations.at(-1).previous?.length')
        print('Unchanged timeline reused, updated row translated once',flush=True)
        active=sw.evaluate("async()=>(await chrome.tabs.query({url:'https://www.youtube.com/*'}))[0].id")
        quick=ctx.new_page()
        quick.add_init_script("chrome.tabs.query=async()=>[{id:"+str(active)+"}]")
        quick.goto(sw.url.replace('background.js','popup.html'))
        quick.locator('#videoTools summary').click()
        def click_clear(name):
            surface=quick if name=='clearVideo' else options
            surface.once('dialog',lambda dialog:dialog.accept())
            surface.locator('#'+name+':enabled').click(timeout=3500)
            surface.locator('#result',has_text='已清除').wait_for(timeout=3500)
        before=saved()
        assert any(x['video']=='CCCCCCCCCCC' for x in before)
        assert any(x['video']==sample for x in before)
        click_clear('clearVideo')
        assert saved()==[x for x in before if x['video']!='CCCCCCCCCCC']
        assert tab.locator('.sm-layer .zh').is_visible()
        quick.close()
        settings_panel('privacy')
        click_clear('clear')
        assert saved()==[]
        assert sw.evaluate("async()=>!!(await chrome.storage.local.get('key')).key")
        sw.evaluate('self.delay=1000')
        load(sample,immediate=True)
        for _ in range(30):
            if sw.evaluate('self.calls')==3:break
            tab.wait_for_timeout(100)
        assert sw.evaluate('self.calls')==3
        clear_cache(sample)
        tab.wait_for_timeout(1400)
        assert saved()==[] and tab.locator('.sm-layer .zh').is_visible()
        sw.evaluate('self.delay=100')
        assert load(sample)=='ready'
        original=saved()
        assert original and all(604790000<x['expires']-sw.evaluate('Date.now()')<=604800000 for x in original)
        sw.evaluate('self.now=Date.now; Date.now=()=>self.now()+6*86400000')
        assert load(sample)=='ready' and saved()==original and sw.evaluate('self.calls')==4
        sw.evaluate('Date.now=()=>self.now()+7*86400000')
        assert load(sample)=='ready' and sw.evaluate('self.calls')==5
        assert min(x['expires'] for x in saved())>max(x['expires'] for x in original)
        sw.evaluate('Date.now=self.now')
        print('Popup clears, delayed write, seven-day expiry and no renewal OK',flush=True)
        # Two content scripts translate disjoint sections of the same track.
        clear_cache(sample)
        other=ctx.new_page()
        for page in (tab,other):
            page.goto('https://www.youtube.com/watch?v='+sample)
        sw.evaluate("""async()=>{
          const tabs=await chrome.tabs.query({url:'https://www.youtube.com/*'})
          await Promise.all(tabs.map((tab,i)=>chrome.scripting.executeScript({
            target:{tabId:tab.id},args:[i?1201:10.5],func:time=>{
              Object.defineProperties(document.querySelector('video'),{
                paused:{value:false},readyState:{value:4},currentTime:{value:time}})
            }
          })))
        }""")
        for page in (tab,other):
            page.locator('.sm-layer .zh').wait_for(timeout=5000)
        for _ in range(20):
            if len(saved())==3:break
            tab.wait_for_timeout(100)
        assert [r['start'] for r in saved()]==[10,15,1200]
        other.close()
        assert load(sample)=='ready' and sw.evaluate('self.calls')==7
        print('Concurrent writes preserved both sections of the timeline',flush=True)
        # Simulate an upgrade with an existing key, without opening the options.
        options.close()
        tab.goto('about:blank')
        sw.evaluate("chrome.storage.local.remove(['context','contextMinutes','contextNotified','smartReview','reviewNotified'])")
        assert load('UUUUUUUUUUU')=='ready'
        tab.wait_for_timeout(350)
        assert sw.evaluate("self.summaries.length===1 && self.translations.at(-1).context.title==='Sample Lesson'")
        assert tab.locator('.sm-layer aside',has_text='上下文感知已开启').is_visible()
        print('Upgrade and context correction OK',flush=True)
        # Two full sentences in one YouTube event, plus one at a word timestamp.
        sentences={"events":[{"tStartMs":10000,"dDurationMs":9000,
            "segs":[{"utf8":"Open the file. Save the file."},{"utf8":" Run it!","tOffsetMs":6000}]}]}
        ctx.route('https://www.youtube.com/api/timedtext?v=JJJJJJJJJJJ*',lambda r:r.fulfill(json=sentences))
        initial=sw.evaluate('self.calls')
        assert load('JJJJJJJJJJJ')=='ready'
        assert sw.evaluate('self.translations.at(-1).cutBefore')==[1,2]
        for index,(at,text) in enumerate([(10.5,"Open the file."),(13.5,"Save the file."),(16.1,"Run it!")]):
            jump(at)
            assert tab.locator('.sm-layer .orig').text_content()==text
            assert tab.locator('.sm-layer .zh').text_content()=='模拟翻译 '+str(index)
        assert load('JJJJJJJJJJJ')=='ready'
        jump(13.5)
        assert tab.locator('.sm-layer .orig').text_content()=="Save the file."
        assert sw.evaluate('self.calls')==initial+1
        print('YouTube single sentence display and replay OK',flush=True)
        # Missing duration must not erase the word timestamp at +8 seconds.
        timed={"events":[{"tStartMs":10000,"segs":[{"utf8":"Open it."},
                        {"utf8":" Save it.","tOffsetMs":8000}]},
                         {"tStartMs":22000,"dDurationMs":2000,"segs":[{"utf8":"Next."}]}]}
        ctx.route('https://www.youtube.com/api/timedtext?v=KKKKKKKKKKK*',lambda r:r.fulfill(json=timed))
        initial=sw.evaluate('self.calls')
        for _ in range(2):
            assert load('KKKKKKKKKKK')=='ready'
            # Seeking cancels unfinished prefetch. Wait for both batches to be saved.
            for attempt in range(40):
                starts=[r['start'] for r in saved(sw) if r['video']=='KKKKKKKKKKK']
                if starts==[10,18,22]:break
                tab.wait_for_timeout(100)
            assert starts==[10,18,22],starts
            for at,text,index in [(17.99,'Open it.',0),(18,'Save it.',1),(21.9,'Save it.',1),(22,'Next.',2)]:
                jump(at)
                assert tab.locator('.sm-layer .orig').text_content()==text
                assert tab.locator('.sm-layer .zh').text_content()=='模拟翻译 '+str(index)
            # The first 12 seconds and the following cue belong to two batches.
            assert sw.evaluate('self.calls')==initial+2
        print('Missing duration, timed word and replay OK',flush=True)
        ordinary={"events":[{"tStartMs":10000,"dDurationMs":2500,"segs":[{"utf8":"Wait 20 seconds."}]},
                            {"tStartMs":12500,"dDurationMs":2500,"segs":[{"utf8":"Then leave."}]}]}
        ctx.route('https://www.youtube.com/api/timedtext?v=RRRRRRR1234*',lambda r:r.fulfill(json=ordinary))
        initial=sw.evaluate('self.holdReview=true;self.calls')
        assert load('RRRRRRR1234')=='ready'
        tab.locator('.sm-layer .zh',has_text='等待 20 毫秒。').wait_for(timeout=4500)
        for attempt in range(40):
            if sw.evaluate('!!self.finishReview'):break
            tab.wait_for_timeout(100)
        assert tab.locator('.sm-layer aside',has_text='智能翻译校对已开启').is_visible()
        assert not info()['checking'] and not info()['technical']
        assert sw.evaluate('self.translations.at(-1).rows[0].reference.after')==['Then leave.']
        sw.evaluate('self.holdReview=false;self.finishReview()')
        tab.locator('.sm-layer .zh',has_text='等待 20 秒。').wait_for(timeout=4500)
        tab.wait_for_timeout(250)
        assert load('RRRRRRR1234')=='ready'
        assert tab.locator('.sm-layer .zh').text_content()=='等待 20 秒。'
        assert sw.evaluate('self.calls')==initial+2
        print('Ordinary captions, nonblocking review, current line and replay OK',flush=True)
        # A manual edit in a second tab wins over a late automatic write in the first.
        def start_review(video):
            ctx.route('https://www.youtube.com/api/timedtext?v='+video+'*',lambda r:r.fulfill(json=ordinary))
            sw.evaluate('self.finishReview=null;self.holdReview=true')
            assert load(video)=='ready'
            for attempt in range(40):
                if sw.evaluate('!!self.finishReview'):break
                tab.wait_for_timeout(100)
            assert sw.evaluate('!!self.finishReview')
        video='RRRRRRR1235'
        start_review(video)
        other=ctx.new_page()
        other.goto('https://www.youtube.com/watch?v='+video)
        other.bring_to_front()
        manual=sw.evaluate("""async video=>{
          const [t]=await chrome.tabs.query({active:true,url:'https://www.youtube.com/*'})
          await chrome.scripting.executeScript({target:{tabId:t.id},func:()=>{
            Object.defineProperties(document.querySelector('video'),{
              paused:{value:false},readyState:{value:4},currentTime:{value:10.5}})
          }})
          for(let i=0;i<50;i++){
            await new Promise(r=>setTimeout(r,100))
            const data=await chrome.tabs.sendMessage(t.id,{type:'info'})
            if(data?.sentence)return chrome.tabs.sendMessage(t.id,{type:'retranslate',sentence:data.sentence,id:video})
          }
        }""", video)
        assert manual['result']=='done',manual
        other.close()
        sw.evaluate('self.holdReview=false;self.finishReview()')
        tab.wait_for_timeout(400)
        assert load(video)=='ready'
        assert tab.locator('.sm-layer .zh').text_content()=='请等 20 秒。'
        start_review('RRRRRRR1236')
        config=ctx.new_page()
        config.goto(sw.url.replace('background.js','options.html'))
        config.click('[data-panel=translation]')
        config.locator('#smartReview').uncheck()
        config.wait_for_function("async()=>(await chrome.storage.local.get('smartReview')).smartReview===false")
        tab.wait_for_timeout(200)
        sw.evaluate('self.holdReview=false;self.finishReview()')
        tab.wait_for_timeout(300)
        assert tab.locator('.sm-layer .zh').text_content()=='等待 20 毫秒。'
        initial=sw.evaluate('self.calls')
        ctx.route('https://www.youtube.com/api/timedtext?v=RRRRRRR1237*',lambda r:r.fulfill(json=ordinary))
        assert load('RRRRRRR1237')=='ready'
        config.locator('#smartReview').check()
        tab.wait_for_timeout(400)
        assert sw.evaluate('self.calls')==initial+1
        config.close()
        print('Cross-tab manual priority, settings, cancelled checks and no backfill OK',flush=True)
        technical={"events":[{"tStartMs":10000,"dDurationMs":2500,"segs":[{"utf8":"A closure captures a variable."}]},
                           {"tStartMs":12500,"dDurationMs":2500,"segs":[{"utf8":"Don't set count to 0 in the closure."}]}]}
        ctx.route('https://www.youtube.com/api/timedtext?v=TTTTTTTTTTT*',lambda r:r.fulfill(json=technical))
        tab.bring_to_front()
        initial=sw.evaluate('self.calls')
        assert load('TTTTTTTTTTT')=='ready'
        tab.wait_for_timeout(650)
        assert info()['technical']
        assert tab.locator('.sm-layer .zh').text_content()=='闭包（closure）捕获变量（variable）。'
        assert sw.evaluate('self.calls')==initial+2
        assert sw.evaluate('self.translations.at(-1).rows.map(r=>r.draft)')==['把闭包中的 count 设为 0。']
        old=info()['sentence']
        jump(13)
        assert tab.locator('.sm-layer .zh').text_content()=='不要把闭包中的 count 设为 0。'
        def send_sentence(sentence):
            return sw.evaluate("""async sentence=>{const [t]=await chrome.tabs.query({url:'https://www.youtube.com/*'})
             return chrome.tabs.sendMessage(t.id,{type:'retranslate',sentence,id:'TTTTTTTTTTT'})}""", sentence)
        assert send_sentence(old)['result']=='changed'
        assert sw.evaluate('self.calls')==initial+2
        expiry=next(l['expires'] for l in saved(sw) if l['video']=='TTTTTTTTTTT' and l['start']==12.5)
        action=ctx.new_page()
        target_id=sw.evaluate("async()=>(await chrome.tabs.query({url:'https://www.youtube.com/*'}))[0].id")
        action.add_init_script("if(location.protocol==='chrome-extension:')chrome.tabs.query=async()=>[{id:"+str(target_id)+"}]")
        action.goto(sw.url.replace('background.js','popup.html'))
        action.click('#videoTools summary')
        tab.bring_to_front()
        action.locator('#tutorialState',has_text='已识别为教程').wait_for(timeout=5000)
        assert action.locator('#preview').inner_text()=="Don't set count to 0 in the closure."
        action.select_option('#tutorial','off')
        action.locator('#tutorial').evaluate('el=>el.blur()')
        tab.wait_for_timeout(300)
        assert not info()['technical']
        action.select_option('#tutorial','on')
        tab.wait_for_timeout(300)
        assert info()['technical'] and sw.evaluate('self.calls')==initial+2
        action.locator('#retranslate:enabled').evaluate("el=>el.click()")
        action.locator('#translationResult',has_text='已更新').wait_for(timeout=6000)
        action.locator('body').screenshot(path=str(root/'.work/tutorial-popup.png'))
        action.close()
        tab.wait_for_timeout(300)
        assert tab.locator('.sm-layer .zh').text_content()=='闭包中请勿将 count 设置为 0。'
        assert sw.evaluate('self.calls')==initial+3
        assert next(l['expires'] for l in saved(sw) if l['video']=='TTTTTTTTTTT' and l['start']==12.5)==expiry
        jump(10.5)
        assert tab.locator('.sm-layer .zh').text_content()=='闭包捕获变量。'
        assert load('TTTTTTTTTTT')=='ready'
        assert tab.locator('.sm-layer .zh').text_content()=='闭包（closure）捕获变量（variable）。'
        jump(13)
        assert tab.locator('.sm-layer .zh').text_content()=='闭包中请勿将 count 设置为 0。'
        assert sw.evaluate('self.calls')==initial+3
        print('Technical captions, selective review, retranslation and cached replay OK', flush=True)
    ctx.close()
profile.cleanup()
