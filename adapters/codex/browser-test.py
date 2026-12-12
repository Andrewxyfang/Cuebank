import subprocess,os,tempfile,pathlib
from playwright.sync_api import sync_playwright
with tempfile.TemporaryDirectory() as data,sync_playwright() as p:
 proc=subprocess.Popen(['node','dist/cuebank-marketplace/plugins/cuebank/adapters/codex/server.mjs','--web'],env=dict(os.environ,CUEBANK_CODEX_DATA_DIR=data),stdout=subprocess.PIPE)
 try:
  url=proc.stdout.readline().decode().strip()
  b=p.chromium.launch()
  page=b.new_page(viewport={'width':1440,'height':900})
  page.on('pageerror',lambda e: print('ERROR',e))
  page.set_default_timeout(5000)
  page.goto(url)
  page.locator('.v-shell-rail button.v-primary').click()
  page.locator('.v-project-setup input:not([type=file])').fill('Codex Demo')
  page.locator('.v-project-setup form button').click()
  page.get_by_text('Codex Demo',exact=True).first.wait_for()
  page.get_by_role('button',name='添加记录',exact=True).click()
  page.locator('.v-editor input').first.fill('画面')
  page.locator('.v-editor textarea').first.fill('夜色里的路灯')
  page.locator('.v-editor').get_by_role('button',name='保存',exact=True).click()
  page.locator('.v-editor').wait_for(state='hidden')
  page.reload()
  page.get_by_text('Codex Demo',exact=True).first.click()
  page.get_by_text('夜色里的路灯',exact=False).first.wait_for()
  print(page.locator('body').inner_text()[:320])
  page.screenshot(path='dist/browser-test.png')
  b.close()
 finally:
  proc.terminate()
  proc.wait()
