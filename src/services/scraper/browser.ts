import puppeteer from "puppeteer";
import { logger } from "../../utils/logger";
import { isSafeUrl } from "./security";

/**
 * Strips scripts, styles, noscript blocks, comments, and HTML tags to measure visible text.
 */
function stripHtmlToText(fragment: string): string {
  return fragment
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Detects whether the fetched HTML is an un-hydrated Single Page Application (SPA),
 * such as React (Vite/CRA), Next.js client bailout, Vue/Nuxt, Angular, or Svelte/SvelteKit,
 * even when Cloudflare, Google Tag Manager, or widget scripts have been injected.
 */
export function isClientSideSpa(html: string): boolean {
  if (!html) return false;

  if (
    html.includes("BAILOUT_TO_CLIENT_SIDE_RENDERING") ||
    html.includes('data-dgst="BAILOUT')
  ) {
    return true;
  }

  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const bodyContent = bodyMatch ? bodyMatch[1] : html;
  const bodyText = stripHtmlToText(bodyContent);
  const linkCount = (bodyContent.match(/<a\s+[^>]*href=/gi) || []).length;
  const paragraphCount = (bodyContent.match(/<p\b/gi) || []).length;

  const hasSpaFrameworkMarker =
    /\/_next\/static\/|__NEXT_DATA__|self\.__next_f|__sveltekit_|\/_app\/immutable\/|data-reactroot|ng-version=|ng-server-context=/i.test(
      html,
    ) || /<script\b[^>]*type=["']module["']/i.test(html);

  // Check for Next.js App Router / SPA shells where <main> has minimal rendered text,
  // but avoid false positives on normal static pages with a short <main>.
  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  if (mainMatch) {
    const mainText = stripHtmlToText(mainMatch[1]);
    if (
      mainText.length < 200 &&
      (hasSpaFrameworkMarker || (mainText.length === 0 && bodyText.length < 200))
    ) {
      return true;
    }
  }

  // Check for Angular <app-root> shell (empty or short loading placeholder)
  const angularRootMatch = html.match(/<app-root\b[^>]*>([\s\S]*?)<\/app-root>/i);
  if (angularRootMatch) {
    const angularText = stripHtmlToText(angularRootMatch[1]);
    if (angularText.length < 100 && (linkCount <= 2 || angularText.length === 0)) {
      return true;
    }
  }

  // Check for common SPA root container tags (React, Vite, Next.js, Vue/Nuxt, Svelte, Gatsby, Ember)
  const rootContainerPattern =
    /<div\s+[^>]*id=["'](root|__next|__nuxt|app|svelte|___gatsby|ember-application)["'][^>]*>/i;
  const hasRootDiv = rootContainerPattern.test(html);

  if (hasRootDiv) {
    // 1. Explicit empty root container (e.g. <div id="root"></div> or with comments)
    if (
      /<div\s+[^>]*id=["'](root|__next|__nuxt|app|svelte|___gatsby|ember-application)["'][^>]*>\s*(<!--[\s\S]*?-->\s*)*<\/div>/i.test(
        html,
      )
    ) {
      return true;
    }

    // 2. Unhydrated shell even with injected Cloudflare/analytics scripts (< 12000 bytes)
    if (html.length < 12000 && bodyText.length < 400) {
      return true;
    }

    // 3. Fallback: Contains root container but has almost no semantic links/paragraphs
    if (linkCount <= 2 && paragraphCount <= 1) {
      return true;
    }
  }

  // Check for Vite / SvelteKit / module-bundled SPA shells without standard root IDs
  if (hasSpaFrameworkMarker && bodyText.length < 200 && linkCount <= 2 && paragraphCount <= 1) {
    return true;
  }

  return false;
}

/**
 * Headless Browser SPA Hydration (Smart Puppeteer Scraper)
 * Used when a modern client-rendered SPA (Next.js, React, Vue, Angular, Svelte) has missing or client-rendered DOM.
 */
export async function launchScraperBrowser() {
  return puppeteer.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--no-first-run",
      "--disable-blink-features=AutomationControlled",
      "--lang=en-US,en",
    ],
  });
}

/**
 * Performs a bounded stepped auto-scroll to trigger infinite-scroll and lazy-loaded elements.
 */
async function autoScrollPage(
  page: any,
  maxSteps = 6,
  stepDelayMs = 450,
): Promise<void> {
  try {
    for (let step = 0; step < maxSteps; step++) {
      const scrollState = await page.evaluate(() => {
        const docEl = document.documentElement;
        const body = document.body;
        const scrollHeight = Math.max(
          docEl?.scrollHeight || 0,
          body?.scrollHeight || 0,
        );
        const viewportHeight = window.innerHeight || 800;
        const currentY = window.scrollY || window.pageYOffset || 0;
        const maxY = Math.max(0, scrollHeight - viewportHeight);
        const nextY = Math.min(currentY + viewportHeight, maxY);

        if (nextY > currentY) {
          window.scrollTo({ top: nextY, behavior: "smooth" });
        }

        return {
          moved: nextY > currentY,
          atBottom: nextY >= maxY,
          scrollHeight,
        };
      });

      if (!scrollState.moved && scrollState.atBottom && step === 0) {
        break;
      }

      await new Promise((resolve) => setTimeout(resolve, stepDelayMs));

      if (scrollState.atBottom) {
        const newHeight = await page.evaluate(() =>
          Math.max(
            document.documentElement?.scrollHeight || 0,
            document.body?.scrollHeight || 0,
          ),
        );
        if (newHeight <= scrollState.scrollHeight) {
          break;
        }
      }
    }

    // Brief settle wait after scrolling before reading DOM
    await new Promise((resolve) => setTimeout(resolve, 750));
  } catch {
    // Non-fatal: continue with whatever content has rendered
  }
}

export async function fetchRenderedHtmlWithPuppeteer(
  url: string,
  sharedBrowser?: any,
): Promise<string> {
  let ownBrowser: any = null;
  let page: any = null;
  try {
    const parsed = new URL(url);
    if (!(await isSafeUrl(parsed))) {
      logger.warn(`[Puppeteer] Blocked unsafe URL: ${url}`);
      return "";
    }

    let browser = sharedBrowser;
    if (!browser) {
      logger.info(
        `[Puppeteer] Launching lightweight headless browser for SPA rendering on ${url}`,
      );
      ownBrowser = await launchScraperBrowser();
      browser = ownBrowser;
    }

    page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 LabtoBot/2.0",
    );
    await page.setExtraHTTPHeaders({
      "Accept-Language": "en-US,en;q=0.9",
    });
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, "webdriver", {
        get: () => false,
      });
      Object.defineProperty(navigator, "languages", {
        get: () => ["en-US", "en"],
      });
    });

    // Save memory & speed up crawl by blocking images, media, fonts, and unsafe/non-http(s) requests
    await page.setRequestInterception(true);
    page.on("request", async (req: any) => {
      try {
        const reqUrlStr = req.url();
        let reqUrl: URL;
        try {
          reqUrl = new URL(reqUrlStr);
        } catch {
          await req.abort();
          return;
        }

        if (reqUrl.protocol !== "http:" && reqUrl.protocol !== "https:") {
          await req.abort();
          return;
        }

        if (!(await isSafeUrl(reqUrl))) {
          await req.abort();
          return;
        }

        const type = req.resourceType();
        if (["image", "media", "font"].includes(type)) {
          await req.abort();
        } else {
          await req.continue();
        }
      } catch {
        try {
          await req.abort();
        } catch {}
      }
    });

    await page
      .goto(url, { waitUntil: "networkidle2", timeout: 20000 })
      .catch(() => {
        return page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: 15000,
        });
      });
    // Sleep for React/Next.js client state hydration
    await new Promise((resolve) => setTimeout(resolve, 2500));

    // Bounded stepped auto-scroll to trigger infinite-scroll / lazy-loaded content
    await autoScrollPage(page);

    const content = await page.content();
    if (
      content.includes("This page couldn’t load") ||
      content.includes("This page couldn't load")
    ) {
      logger.warn(
        `[Puppeteer] Page rendered WebGL fallback error, preserving static HTML`,
      );
      return "";
    }

    logger.info(
      `[Puppeteer] Rendered SPA HTML successfully (${content.length} bytes) for ${url}`,
    );
    return content;
  } catch (err: any) {
    logger.warn(
      `[Puppeteer] Headless render skipped or failed on ${url}: ${err?.message || err}`,
    );
    return "";
  } finally {
    if (page) {
      try {
        await page.close();
      } catch {}
    }
    if (ownBrowser) {
      try {
        await ownBrowser.close();
      } catch {}
    }
  }
}
