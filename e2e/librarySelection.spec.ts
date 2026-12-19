/**
 * Regression: a clip selected in the Library acted as if it were on the
 * timeline. With no layers, the stage drew the selected clip and the transport
 * took its length, so Space played it and the playhead scrubbed over it. The
 * transport follows the timeline alone: nothing on it, nothing to play. (The
 * card's own hover preview is how a library clip is watched.) The same button
 * must still play a timeline that holds only sound, which used to need a
 * library clip selected.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { FFMPEG } from './bin'

test.skip(!existsSync(FFMPEG), 'needs the staged ffmpeg (npm run collect-binaries)')

const ff = (...args: string[]): void => {
  execFileSync(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', ...args])
}

/** Import `path` into the project's library, select its card, wait for its proxy. */
async function importSelected(page: Page, path: string): Promise<string> {
  const id = await page.evaluate(async (p) => {
    const [asset] = await window.api.importPaths([p])
    window.__reelStores.useProject.getState().addMedia([asset.id])
    await window.api.ensureProxy(asset.id)
    return asset.id
  }, path)
  const card = page.locator('[data-clip-card]')
  await expect(card).toBeVisible()
  await card.click()
  expect(await page.evaluate(() => window.__reelStores.useEditor.getState().selectedId)).toBe(id)
  await expect(page.getByTitle(/^Add .* at the playhead/)).toBeEnabled() // the Library knows the proxy is ready
  return id
}

const clock = (page: Page): Promise<{ time: number; playing: boolean }> =>
  page.evaluate(() => {
    const { time, playing } = window.__reelStores.usePlayback.getState()
    return { time, playing }
  })

test('a clip selected in the Library neither shows, plays nor scrubs on an empty timeline', async ({
  appPage: page,
  scratchDir
}) => {
  const clip = join(scratchDir, 'clip.mp4')
  ff('-f', 'lavfi', '-i', 'testsrc2=size=180x320:rate=30:duration=8', '-pix_fmt', 'yuv420p', clip)
  await importSelected(page, clip)

  await expect(page.getByTestId('timeline-clock')).toHaveText('0:00.0 / 0:00.0')
  await expect(page.getByTitle('Play (space)')).toBeDisabled()
  await expect(page.getByTestId('preview-stage').locator('video')).toHaveCount(0)
  await expect(page.getByText('Add a clip to the timeline to begin')).toBeVisible()

  // Scrubbing the ruler (the band at the top of the track) stays at 0.
  const box = (await page.getByTestId('timeline-scroll').boundingBox())!
  await page.mouse.move(box.x + 20, box.y + 8)
  await page.mouse.down()
  await page.mouse.move(box.x + 150, box.y + 8, { steps: 4 })
  expect((await clock(page)).time).toBe(0)
  await page.mouse.up()

  // Space has nothing to play: the clock stops at once, still at 0.
  await page.keyboard.press('Space')
  await expect.poll(() => clock(page)).toEqual({ time: 0, playing: false })
})

test('a timeline holding only a sound plays from the toolbar with nothing selected in the Library', async ({
  appPage: page,
  scratchDir
}) => {
  const tone = join(scratchDir, 'tone.wav')
  ff('-f', 'lavfi', '-i', 'sine=frequency=440:duration=8', tone)
  await importSelected(page, tone)
  await page.getByTitle('Add to audio track at the playhead').click()
  await page.evaluate(() => window.__reelStores.useEditor.getState().select(null))

  await expect(page.getByTestId('timeline-clock')).toHaveText('0:00.0 / 0:08.0')
  await page.getByTitle('Play (space)').click()
  await expect.poll(async () => (await clock(page)).time).toBeGreaterThan(0.2)
  expect((await clock(page)).playing).toBe(true)
  await page.getByTitle('Pause (space)').click()
})
