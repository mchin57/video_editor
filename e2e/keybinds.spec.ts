/**
 * Keyboard flows through the real window keydown handler (App.tsx): T adds a
 * text layer, Ctrl+Z / Ctrl+Shift+Z walk history, Delete removes the selection,
 * M toggles mute, Ctrl+L toggles link.
 * DOM presence is a smoke check (the text renders in several places — stage,
 * timeline block, layers panel); the store is the ground truth for counts.
 */
import { test, expect } from './fixtures'
import type { Page } from '@playwright/test'

const layerCount = (page: Page): Promise<number> =>
  page.evaluate(() => window.__reelStores.useProject.getState().project?.layers.length ?? -1)

test('T adds a text layer; undo/redo/delete flow works end to end', async ({ appPage: page }) => {
  const hook = page.getByText('Your hook here')

  await page.keyboard.press('t')
  await expect(hook.first()).toBeVisible()
  expect(await layerCount(page)).toBe(1)

  await page.keyboard.press('Control+z')
  await expect(hook).toHaveCount(0)
  expect(await layerCount(page)).toBe(0)

  await page.keyboard.press('Control+Shift+z')
  await expect(hook.first()).toBeVisible()
  expect(await layerCount(page)).toBe(1)

  await page.keyboard.press('Delete') // the restored layer is still selected
  await expect(hook).toHaveCount(0)
  expect(await layerCount(page)).toBe(0)
})

test('editing shortcuts are ignored while a timeline drag is held', async ({ appPage: page }) => {
  // Regression: Delete / Ctrl+Z / T mid-drag used to edit the project, then the drag's
  // next move overwrote the edit and its release recorded a stale undo step.
  await page.keyboard.press('t')
  const read = (): Promise<{ ids: string[]; startSec: number; past: number }> =>
    page.evaluate(() => {
      const s = window.__reelStores.useProject.getState()
      const layers = s.project!.layers
      return { ids: layers.map((l) => l.id), startSec: layers[0]?.startSec ?? -1, past: s.past.length }
    })
  const before = await read()
  expect(before.ids).toHaveLength(1)
  const box = (await page.getByTestId(`tile-layer-${before.ids[0]}`).boundingBox())!
  const y = box.y + box.height / 2

  await page.mouse.move(box.x + box.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 80, y, { steps: 4 })
  for (const key of ['Delete', 'Control+z', 't', 's', 'n', 'm', 'Control+l']) await page.keyboard.press(key)
  const mid = await read()
  expect(mid.ids).toEqual(before.ids) // nothing deleted, undone or added
  expect(mid.past).toBe(before.past) // and no history written mid-drag
  await page.mouse.move(box.x + box.width / 2 + 120, y, { steps: 2 })
  await page.mouse.up()

  const after = await read()
  expect(after.ids).toEqual(before.ids)
  expect(after.startSec).toBeGreaterThan(0)
  expect(after.past).toBe(before.past + 1) // exactly the drag

  // Shortcuts work again after release: one Ctrl+Z undoes exactly the move.
  await page.keyboard.press('Control+z')
  expect((await read()).startSec).toBeCloseTo(before.startSec, 6)
})

test('M toggles mute on the selection (video layer + audio clip), one undo step, ignored while typing', async ({
  appPage: page
}) => {
  await page.evaluate(() => {
    const s = window.__reelStores.useProject.getState()
    s.addVideoLayer('L1', 'media-v', 0, 3, false)
    s.addAudioClip({
      id: 'A1',
      mediaId: 'media-a',
      startSec: 0,
      inSec: 0,
      outSec: 2,
      gainDb: 0,
      fadeInSec: 0,
      fadeOutSec: 0,
      duck: false,
      kind: 'music'
    })
    window.__reelStores.useUi.getState().selectItems(
      [
        { kind: 'layer', id: 'L1' },
        { kind: 'audio', id: 'A1' }
      ],
      { kind: 'layer', id: 'L1' }
    )
  })
  const read = (): Promise<{ layer: boolean; audio: boolean; past: number }> =>
    page.evaluate(() => {
      const s = window.__reelStores.useProject.getState()
      const c = s.project!.layers[0].content
      return { layer: c.kind === 'video' && c.mute, audio: !!s.project!.audioClips[0].mute, past: s.past.length }
    })
  const muteBadge = page.getByTestId('tile-audio-A1').getByTitle(/^Muted/)
  const before = await read()
  expect(before.layer || before.audio).toBe(false)
  await expect(muteBadge).toHaveCount(0)

  await page.keyboard.press('m')
  expect(await read()).toEqual({ layer: true, audio: true, past: before.past + 1 })
  await expect(muteBadge).toBeVisible()

  await page.keyboard.press('m')
  expect(await read()).toMatchObject({ layer: false, audio: false })
  await expect(muteBadge).toHaveCount(0)

  // Undo steps back one press.
  await page.keyboard.press('Control+z')
  expect(await read()).toMatchObject({ layer: true, audio: true })

  // Typing an "m" into a field never toggles.
  await page.keyboard.press('t') // a new text layer, selected; its Inspector has a Text field
  const field = page.locator('textarea, input[type="text"]').first()
  await field.focus()
  const mid = await read()
  await page.keyboard.press('m')
  expect(await read()).toMatchObject({ layer: mid.layer, audio: mid.audio })
})

test('Ctrl+L links the selection, then unlinks it again; one undo step each, ignored while typing', async ({
  appPage: page
}) => {
  await page.evaluate(() => {
    const s = window.__reelStores.useProject.getState()
    s.addVideoLayer('L1', 'media-v', 0, 3, false)
    s.addAudioClip({
      id: 'A1',
      mediaId: 'media-a',
      startSec: 1,
      inSec: 0,
      outSec: 2,
      gainDb: 0,
      fadeInSec: 0,
      fadeOutSec: 0,
      duck: false,
      kind: 'music'
    })
    window.__reelStores.useUi.getState().selectItems(
      [
        { kind: 'layer', id: 'L1' },
        { kind: 'audio', id: 'A1' }
      ],
      { kind: 'layer', id: 'L1' }
    )
  })
  const read = (): Promise<{ layer?: string; audio?: string; past: number }> =>
    page.evaluate(() => {
      const s = window.__reelStores.useProject.getState()
      return {
        layer: s.project!.layers[0].linkGroupId,
        audio: s.project!.audioClips[0].linkGroupId,
        past: s.past.length
      }
    })
  const linkBtn = page.getByRole('button', { name: '🔗 Link' })
  const unlinkBtn = page.getByRole('button', { name: '⛓ Unlink' })
  const audioTile = page.getByTestId('tile-audio-A1')

  // Mid-drag (the two-tile selection held), Ctrl+L is ignored like every edit.
  const box = (await page.getByTestId('tile-layer-L1').boundingBox())!
  const y = box.y + box.height / 2
  await page.mouse.move(box.x + box.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 60, y, { steps: 4 })
  await page.keyboard.press('Control+l')
  const midDrag = await read()
  expect(midDrag.layer ?? midDrag.audio).toBeUndefined()
  await page.mouse.up()
  await page.evaluate(() =>
    window.__reelStores.useUi.getState().selectItems(
      [
        { kind: 'layer', id: 'L1' },
        { kind: 'audio', id: 'A1' }
      ],
      { kind: 'layer', id: 'L1' }
    )
  )

  const before = await read()
  expect(before.layer ?? before.audio).toBeUndefined()
  await expect(linkBtn).toBeEnabled()
  await expect(audioTile).not.toContainText('🔗')

  // Unlinked selection → Ctrl+L links it.
  await page.keyboard.press('Control+l')
  const linked = await read()
  expect(linked.layer).toBeTruthy()
  expect(linked.audio).toBe(linked.layer)
  expect(linked.past).toBe(before.past + 1)
  await expect(audioTile).toContainText('🔗')
  await expect(linkBtn).toBeDisabled()
  await expect(unlinkBtn).toBeEnabled()

  // One linked group → Ctrl+L unlinks it.
  await page.keyboard.press('Control+l')
  const unlinked = await read()
  expect(unlinked.layer ?? unlinked.audio).toBeUndefined()
  expect(unlinked.past).toBe(before.past + 2)
  await expect(audioTile).not.toContainText('🔗')
  await expect(unlinkBtn).toBeDisabled()

  // With a field focused, Ctrl+L never touches the links. (Unlinked, the
  // Inspector's timing fields are enabled; a linked tile's are disabled.)
  const field = page.locator('input:visible:not([disabled]), textarea:visible:not([disabled])').first()
  await field.focus()
  await expect(field).toBeFocused()
  await page.keyboard.press('Control+l')
  expect(await read()).toEqual(unlinked)
  await field.blur()

  // Undo steps back exactly one press: linked again.
  await page.keyboard.press('Control+z')
  const undone = await read()
  expect(undone.layer).toBe(linked.layer)
  expect(undone.audio).toBe(linked.layer)
})
