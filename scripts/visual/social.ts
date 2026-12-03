/** Capture the built, judged card in both site themes at its link-preview dimensions. */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { SOCIAL_CARD } from "../../engine/scripts/brand/render.ts";
import { atomicWriteFile } from "../../engine/src/filesystem/atomic-write.ts";
import { launchBrowser, serveSite } from "../rendered/judge.ts";
import { BROWSER_ARGS, THEMES } from "./plan.ts";
import { context, freezePath, sendFreezeSheet, settle, VisualRefusal } from "./screens.ts";

export async function shootSocialCards({ site, baseurl, executable = null }: {
  site: string; baseurl: string; executable?: string | null;
}): Promise<readonly string[]> {
  const root = resolve(site);
  const { page: path, width, height, files } = SOCIAL_CARD;
  if (!existsSync(join(root, path, "index.html"))) {
    throw new VisualRefusal("visual_page_missing", `${path} is missing from the built site at ${root}`);
  }
  const base = baseurl.replace(/\/+$/u, "");
  const { server, origin } = await serveSite(root, base, { [freezePath(base)]: sendFreezeSheet });
  const images = new Map<string, Buffer>();
  try {
    const browser = await launchBrowser(executable, BROWSER_ARGS);
    try {
      for (const theme of THEMES) {
        const ctx = await context(browser, { page: path, theme, viewport: { name: "social", width, height } });
        try {
          const page = await ctx.newPage();
          await settle(page, origin, base, path);
          const measured = await page.evaluate(() => {
            const html = document.documentElement;
            const card = document.querySelector<HTMLElement>(".social-card[data-commit]");
            if (!card || !/^[0-9a-f]{40}$/u.test(card.dataset.commit ?? "") || !card.offsetWidth || !card.offsetHeight) return null;
            const box = card.getBoundingClientRect();
            return {
              theme: html.dataset.theme ?? "logbook", left: box.left, top: box.top,
              right: Math.max(html.scrollWidth, document.body.scrollWidth, box.right, box.left + card.scrollWidth),
              bottom: Math.max(html.scrollHeight, document.body.scrollHeight, box.bottom, box.top + card.scrollHeight),
            };
          });
          if (measured === null) throw new VisualRefusal("visual_card_unjudged", `${path} has no visible card with a judged commit`);
          if (measured.theme !== theme) throw new VisualRefusal("visual_card_theme", `requested ${theme}, the card rendered ${measured.theme}`);
          if (measured.left < 0 || measured.top < 0 || measured.right > width || measured.bottom > height) {
            throw new VisualRefusal("visual_card_overflow", `${theme} content spans (${measured.left}, ${measured.top}) to (${measured.right}, ${measured.bottom}) in a ${width}x${height} frame`);
          }
          const png = await page.screenshot({ type: "png", clip: { x: 0, y: 0, width, height }, animations: "disabled" });
          if ([...images.values()].some(image => image.equals(png))) throw new VisualRefusal("visual_card_theme", `${theme} rendered the same picture as the preceding theme`);
          images.set(files[theme], png);
        } finally {
          await ctx.close();
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
  // Both theme captures have passed their rendering checks before publishing either.
  for (const [file, png] of images) {
    const written = atomicWriteFile(join(root, file), png, { exactMode: 0o644 });
    if (!written.success) throw new VisualRefusal("visual_card_write_failed", `${file}: ${written.reason ?? "write failed"}`);
  }
  return [...images.keys()];
}
