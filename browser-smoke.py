import asyncio, pathlib, subprocess, time, urllib.request, os, re
from playwright.async_api import async_playwright, expect
ROOT=pathlib.Path(__file__).resolve().parent
PORT=18883
url=f'http://127.0.0.1:{PORT}'
async def main():
  async with async_playwright() as p:
    browser=await p.chromium.launch(executable_path=os.getenv('CHROME_BINARY'),headless=True)
    ctx=await browser.new_context(viewport={'width':412,'height':840})
    page=await ctx.new_page()
    requests=[]; errors=[]
    page.on('request',lambda req:requests.append(req.url))
    page.on('pageerror',lambda err:errors.append(str(err)))
    assert (await page.goto(url)).status==200
    await page.locator('#mock-audio').uncheck()
    await page.locator('#composer-input').fill('increment')
    await page.locator('#send-btn').click()
    await expect(page.get_by_role('button',name=re.compile(r'^Approve '))).to_be_visible()
    await expect(page.locator('#state-count')).to_have_text('0')
    await page.get_by_role('button',name=re.compile(r'^Approve ')).click()
    await expect(page.locator('#state-count')).to_have_text('1')
    await page.locator('#composer-input').fill('increment')
    await page.locator('#send-btn').click()
    await expect(page.get_by_role('button',name=re.compile(r'^Approve '))).to_be_visible()
    await page.locator('#stop-all').click()
    await expect(page.get_by_role('button',name=re.compile(r'^Approve '))).to_have_count(0)
    assert all(s.startswith(url+'/') for s in requests), requests
    assert not errors,errors
    print('Browser mock PASS: explicit approval mutated fixture exactly once; stop revoked a later proposal; no external requests.')
    await browser.close()
if __name__=='__main__':
    proc=subprocess.Popen(['node','server.mjs'],cwd=ROOT,env={**__import__('os').environ,'PORT':str(PORT)},stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    try:
        for i in range(60):
            try:
                with urllib.request.urlopen(url,timeout=1): break
            except Exception: time.sleep(0.15)
        else: raise RuntimeError('Test server did not start')
        asyncio.run(main())
    finally:
        proc.terminate();proc.wait(timeout=5)
