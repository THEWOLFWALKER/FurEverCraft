import { expect, test, type Locator } from '@playwright/test';
import { cleanupAll, startServer } from './support.js';

test.afterEach(cleanupAll);

async function measure(tab: Locator) {
  return tab.evaluate(el => {
    const rgb = (value: string) => value.match(/[\d.]+/g)!.map(Number);
    const style = getComputedStyle(el);
    const foreground = rgb(style.color);
    let background = rgb(style.backgroundColor);
    let parent = el.parentElement;
    // A transparent tab inherits its visible background from the opaque tab strip.
    while (background[3] === 0 && parent) {
      background = rgb(getComputedStyle(parent).backgroundColor);
      parent = parent.parentElement;
    }
    if (background.length !== 3 || foreground.length !== 3) throw new Error('Expected opaque sRGB tab colors');
    const luminance = (channels: number[]) => channels.reduce((sum, v, i) => {
      const c = v / 255;
      return sum + [0.2126, 0.7152, 0.0722][i]! * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    }, 0);
    const light = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
    return {
      ratio: (light[0]! + 0.05) / (light[1]! + 0.05), foreground, background,
      outlineStyle: style.outlineStyle, outlineWidth: parseFloat(style.outlineWidth),
    };
  });
}

test('selected and unselected section tabs retain readable text across pointer and keyboard states', async ({ page }) => {
  const server = await startServer();
  try {
    // These controls render even before pairing; no credentials are required for the style test.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(server.url);
    const nav = page.getByRole('navigation', { name: 'Sections' });
    const overview = nav.getByRole('button', { name: 'Overview' });
    const conversation = nav.getByRole('button', { name: 'Conversation' });
    const samples: string[] = [];
    for (const [width, height] of [[360, 800], [768, 1024], [1024, 900]] as const) {
      await page.setViewportSize({ width, height });
      await overview.click();
      await page.mouse.move(0, 0);
      await expect(overview).toHaveAttribute('aria-pressed', 'true');
      await expect(conversation).toHaveAttribute('aria-pressed', 'false');
      const read = async (tab: Locator, state: string, focus = false) => {
        const colors = await measure(tab);
        const label = `${width}px ${state} rgb(${colors.foreground}) on rgb(${colors.background}): ${colors.ratio.toFixed(2)}:1`;
        samples.push(label);
        expect.soft(colors.ratio, label).toBeGreaterThanOrEqual(4.5);
        if (focus) {
          expect(colors.outlineStyle, label).toBe('solid');
          expect(colors.outlineWidth, label).toBeGreaterThan(0);
        }
      };
      await read(overview, 'selected');
      await read(conversation, 'unselected');
      await overview.hover();
      await expect(nav.locator('button[aria-pressed="true"]:hover')).toHaveText('Overview');
      await read(overview, 'selected hover');
      await conversation.hover();
      await expect(nav.locator('button[aria-pressed="false"]:hover')).toHaveText('Conversation');
      await read(conversation, 'unselected hover');
      await page.mouse.move(0, 0);
      await overview.focus();
      await page.keyboard.press('Tab');
      await expect(nav.locator('button[aria-pressed="false"]:focus-visible')).toHaveText('Conversation');
      await read(conversation, 'unselected focus-visible', true);
      await page.keyboard.press('Enter');
      await expect(nav.locator('button[aria-pressed="true"]:focus-visible')).toHaveText('Conversation');
      await read(conversation, 'selected focus-visible', true);
      await conversation.hover();
      await expect(nav.locator('button[aria-pressed="true"]:hover:focus-visible')).toHaveText('Conversation');
      await read(conversation, 'selected hover + focus-visible', true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    }
    console.log(samples.join('\n'));
  } finally {
    await server.stop();
  }
});
