"""Check both extension surfaces in an isolated profile, without network requests."""
import os
import tempfile
from pathlib import Path

from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
build = Path(os.environ.get('EXTENSION_DIR', root / 'dist')).resolve()
shots = root / '.work'
shots.mkdir(exist_ok=True)
errors = []

with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as profile, sync_playwright() as pw:
    ctx = pw.chromium.launch_persistent_context(
        profile, headless=True, executable_path=os.getenv('CHROMIUM'),
        viewport={'width': 1200, 'height': 810},
        args=['--disable-extensions-except=' + str(build), '--load-extension=' + str(build)],
    )
    ctx.set_default_timeout(6000)
    ctx.on('page', lambda p: p.on('pageerror', lambda e: errors.append(str(e))))
    ctx.route('https://**/*', lambda route: route.abort())
    worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event('serviceworker')
    origin = worker.url.rsplit('/', 1)[0]
    try:
        worker.evaluate("""chrome.storage.local.set({fonts:{
            original:17,zh:22,colors:{original:'#f1eded',zh:'#ffccaa'}
        }})""")
        popup = ctx.new_page()
        popup.goto(origin + '/popup.html')
        popup.wait_for_function("document.querySelector('#zhSize').value==='22'")
        assert not popup.locator('#originalFamily').count()
        with ctx.expect_page() as opened:
            popup.click('#openOptions')
        page = opened.value
        page.wait_for_url(origin + '/options.html')
        page.wait_for_function("document.querySelector('#originalSize').value==='17'")
        assert page.input_value('#zhFamily') == 'Microsoft YaHei'
        assert page.input_value('#originalFamily') == 'Arial'
        assert page.input_value('#originalColor') == '#f1eded'
        assert page.input_value('#zhColor') == '#ffccaa'
        page.select_option('#originalFamily', 'Georgia')
        page.select_option('#zhFamily', 'KaiTi')
        popup.fill('#originalColor', '#ccaa66')
        popup.fill('#zhSize', '27')
        page.wait_for_function("""() => document.querySelector('#zhSize').value==='27'
            && document.querySelector('#originalHex').value==='#ccaa66'""")
        assert page.input_value('#zhFamily') == 'KaiTi'
        assert page.input_value('#originalFamily') == 'Georgia'
        page.click('[data-mode=original]')
        popup.wait_for_selector('[data-mode=original][aria-pressed=true]')
        popup.click('[data-mode=only]')
        page.wait_for_selector('#sample.only')
        page.wait_for_selector('#sample.only .en', state='hidden')
        page.click('[data-mode=zh]')
        page.fill('#zhHex', 'aacc11')
        popup.wait_for_function("document.querySelector('#zhColor').value==='#aacc11'")
        popup.reload()
        popup.wait_for_function("document.querySelector('#zhSize').value==='27'")
        assert popup.input_value('#zhColor') == '#aacc11'
        assert popup.input_value('#originalColor') == '#ccaa66'
        page.bring_to_front()
        # Browser-managed grants are confined to this disposable profile.
        cdp = ctx.new_cdp_session(page)
        def permission(state):
            cdp.send('Browser.setPermission', {
                'permission': {'name':'local-fonts'}, 'setting':state, 'origin':origin,
            })
        permission('denied')
        page.click('#localFonts')
        page.wait_for_function("!document.querySelector('#localFonts').disabled")
        print('Denied:', page.inner_text('#fontHint'))
        assert '使用预设' in page.inner_text('#fontHint')
        assert not page.is_visible('#fontSearch')
        assert page.input_value('#originalFamily') == 'Georgia'
        permission('granted')
        page.click('#localFonts')
        page.locator('#fontList button').first.wait_for()
        page.fill('#fontQuery', 'zzzzz-nonexistent-face')
        page.locator('#fontHint', has_text='没有匹配').wait_for()
        page.select_option('#fontTarget', 'original')
        page.fill('#fontQuery', '')
        family = page.locator('#fontList button').first.inner_text()
        page.fill('#fontQuery', family)
        page.locator('#fontList button').first.click()
        page.wait_for_function("f=>document.querySelector('#originalFamily').value===f", arg=family)
        assert page.input_value('#zhFamily') == 'KaiTi'
        page.wait_for_function("async f=>(await chrome.storage.local.get('fonts')).fonts.families.original===f", arg=family)
        page.reload()
        page.wait_for_function("f=>document.querySelector('#originalFamily').value===f", arg=family)
        assert not page.is_visible('#fontSearch')
        for selector in ['#resetFamilies', '#resetColors', '#resetFonts']:
            page.click('#reset summary')
            page.click(selector)
        page.wait_for_function("document.querySelector('#zhSize').value==='20'")
        assert page.input_value('#originalFamily') == 'Arial'
        assert page.input_value('#zhColor') == '#719ea0'
        page.screenshot(path=shots / 'settings-desktop.png')
        for width in (1200, 851, 640, 375, 320):
            page.set_viewport_size({'width':width, 'height':810})
            for section in ('translation', 'privacy', 'playback', 'appearance'):
                page.click('[data-panel='+section+']')
                assert page.is_visible('#'+section)
                assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'), (width, section)
                if width == 1200:
                    page.screenshot(path=shots / ('settings-' + section + '.png'))
        page.emulate_media(color_scheme='dark')
        page.screenshot(path=shots / 'settings-narrow.png', full_page=True)
        assert not errors, errors
        print('Settings, popup, legacy preferences, real local font API, denial, resets and widths OK')
    finally:
        ctx.close()
