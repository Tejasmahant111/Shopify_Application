# Part 1: Multipurpose Listing Section (Shopify theme)

A reusable theme section that shows **products, collections, blog articles or pages** in a responsive, horizontally scrollable row. It's built for Online Store 2.0 themes (developed and tested on **Dawn**) with Liquid, scoped CSS and a small vanilla-JS custom element. No apps and no dependencies.

```
frontend/
├── sections/multipurpose-listing.liquid    markup, data resolution, {% schema %}
├── snippets/
│   ├── mpl-card-product.liquid             image, vendor, title, metafield highlight, price, compare-at, badge
│   ├── mpl-card-collection.liquid          image, title, tagline metafield / description, product count
│   ├── mpl-card-article.liquid             image, date, title, excerpt
│   ├── mpl-card-page.liquid                image (block / metafield), title, excerpt
│   └── mpl-card-media.liquid               shared responsive <img> + placeholder
└── assets/
    ├── multipurpose-listing.css            all rules scoped to .mpl / .mpl-card
    └── multipurpose-listing.js             <multipurpose-listing> custom element (arrows, state)
```

---

## 1. Install and run

```bash
# 1. Get a theme (Dawn) and copy the files into it
git clone https://github.com/Shopify/dawn.git
cp -r frontend/sections frontend/snippets frontend/assets dawn/

# 2. Preview against the dev store (uploads a hidden development theme)
cd dawn
shopify theme dev --store your-store.myshopify.com
shopify theme check            # Shopify's linter (0 errors, 0 warnings for these files)
```
To publish: `shopify theme push` (or `--unpublished`), then **Online Store → Themes → Customize → Add section → "Multipurpose listing"**.

---

## 2. Merchant settings

| Group | Settings |
|---|---|
| **Content** | **Content type** (Products / Collections / Blog articles / Pages). Product source: a **collection** or **hand-picked products** (hand-picked wins). *Hide sold-out products*. Collections: **collection list**. Blog: **blog picker**. Pages: one **Page block** per page. **Maximum items** (1–24). Show description/excerpt |
| **Heading** | Heading, subheading, *Show "View all"*, "View all" URL override |
| **Layout** | *Enable slider*, *Show navigation arrows*, **cards per row on desktop** (2–6), **cards per view on mobile** (1, 1.25, 1.5, 2, 2.25; fractions show a peek of the next card), **card spacing** (0–48px), image ratio |
| **Colours** | Background colour, text colour |
| **CTA** | CTA text and CTA link (the button only renders when both are set) |
| **Padding** | Top and bottom padding |

**Why pages use blocks:** Shopify has `product_list` and `collection_list` settings but no multi-page setting. A block per page lets the merchant choose and reorder pages, and each block can also override the image and excerpt, since pages have no native featured image.

The "View all" link defaults to the selected collection URL, the blog URL, or `/collections` for collections. Hand-picked products and pages need the override URL.

---

## 3. Architecture

**Rendering (Liquid, server-side)**
1. The section reads `section.settings.content_type` and resolves a source: `collection.products`, `product_list`, `collection_list`, `blog.articles`, or `section.blocks`.
2. One loop walks the source, skips anything non-renderable (see §6), stops at **Maximum items**, and renders the matching card snippet with `{% render %}`. Snippets are isolated: they only see the variables passed in.
3. Cards are captured first so the section knows the real item count. With no items, the live storefront renders **no markup at all**, while the Theme Editor (`request.design_mode`) shows placeholder cards and a hint.

**Layout (CSS)**
- Per-instance values (columns per breakpoint, gap, colours, ratio, padding) are passed as **CSS custom properties** inline on the section root, so two instances with different settings never conflict.
- The track is a CSS grid with `grid-auto-flow: column` and a card width of `(100% − (n−1)·gap) / n`, with `n` = mobile, tablet (at most 3) or desktop.
- `overflow-x: auto` + `scroll-snap` give native touch swiping. `overscroll-behavior-x: contain` stops a swipe from navigating back in the browser, and `overflow-x: clip` on the section prevents **page-level horizontal overflow**.
- With the slider disabled, the same markup becomes a wrapping grid.

**Behaviour (JS: `<multipurpose-listing>` custom element)**
- Each section instance is its own element instance. All queries are `this.querySelector(…)`, with **no global selectors**.
- `customElements.get()` guards the definition, so including the script once per section doesn't register it twice.
- Listeners are attached with an `AbortController` and removed in `disconnectedCallback`. The Theme Editor re-renders sections on every setting change, and this prevents leaked or duplicated handlers.
- Prev/next scroll by one "page" (the number of fully visible cards). Scroll position updates are throttled with `requestAnimationFrame`, and a `ResizeObserver` re-evaluates on resize.
- **Disabled states:** prev is disabled at the start and next at the end. If everything fits, the arrows are hidden. RTL and `prefers-reduced-motion` are respected.
- Theme Editor: selecting a Page block scrolls it into view (`shopify:block:select`).

---

## 4. Accessibility
- Semantic structure: `<section aria-labelledby>` → `<h2>` → `<ul role="list">` → `<li>` → `<article>` with an `<h3>`.
- **One tab stop per card:** the title link is stretched over the card (`::after`), so the whole card is clickable without nested links.
- Arrows are real `<button>`s with `aria-label` and `aria-controls`, use the native `disabled` state, and have visible `:focus-visible` outlines.
- The scroll track is focusable (`tabindex="0"`, labelled), so keyboard users can scroll it with the arrow keys.
- `alt` text uses the image's own alt text, falling back to the product, collection, article or page title. Placeholders are `aria-hidden`.
- Sale and regular prices carry visually-hidden labels for screen readers.

---

## 5. Admin configuration (metafields and dynamic sources)

### Metafield definitions
Created in **Settings → Metafields and metaobjects**:

| Owner | Name | Namespace.key | Type | Used by |
|---|---|---|---|---|
| Product | Highlight | `custom.highlight` | Single line text | product card: short attribute line under the title (e.g. "100% organic cotton") |
| Collection | Tagline | `custom.tagline` | Single line text | collection card: shown instead of the long HTML description |
| Page *(optional)* | Featured image | `custom.featured_image` | File (image) | page card image fallback when the block has no image |

Each was populated on a test product and collection. Liquid reads them as `product.metafields.custom.highlight.value`. When they're empty the line simply doesn't render.

### Dynamic sources
Text, URL and image settings can be **connected to metafields** in the Theme Editor (the "Connect dynamic source" icon next to a setting):
- On a **product template**, connect the section *Subheading* to `product.metafields.custom.highlight`, so every product page shows its own text from one template.
- On a **collection template**, connect the *Subheading* to `collection.metafields.custom.tagline`.
- On **page templates**, a Page block's *Card image* can be connected to the page's `custom.featured_image`.

---

## 6. Templates, JSON and reuse

Online Store 2.0 templates are JSON files that **list section instances and their saved settings**. They contain no markup. Adding the section in the Theme Editor writes something like this into `templates/index.json` (or `product.json`, `collection.json`, `page.about.json`…):

```json
{
  "sections": {
    "multipurpose_listing_8Xq2": {
      "type": "multipurpose-listing",
      "blocks": {
        "page_a1": { "type": "page", "settings": { "page": "about-us" } },
        "page_b2": { "type": "page", "settings": { "page": "contact" } }
      },
      "block_order": ["page_a1", "page_b2"],
      "settings": { "content_type": "pages", "heading": "Learn more", "items_desktop": 3 }
    },
    "multipurpose_listing_k3Pz": {
      "type": "multipurpose-listing",
      "settings": { "content_type": "products", "collection": "frontpage", "max_items": 8 }
    }
  },
  "order": ["image_banner", "multipurpose_listing_8Xq2", "multipurpose_listing_k3Pz"]
}
```
- `type` refers to the file `sections/multipurpose-listing.liquid`. Each key is an **instance ID**, so the same section can appear many times with different settings. That's what `section.id` is derived from, and why all IDs in the markup are suffixed with it.
- **Availability:** the schema has a `presets` entry (so it appears in "Add section") and `"disabled_on": { "groups": ["header", "footer"] }`, which allows it on **every JSON template** (home, product, collection, page, blog, article, search…) but not inside the header or footer groups. To limit it further, use `enabled_on: { "templates": ["index", "collection", "page"] }`.
- A second preset ("Multipurpose listing: pages") adds the section already set up with three Page blocks.

---

## 7. Unavailable, unpublished or non-renderable content
| Case | Handling |
|---|---|
| Product not published to the Online Store channel, deleted, or a draft | Storefront Liquid doesn't return it (`product_list` entries resolve to `nil`), so it's skipped with `item == blank` |
| Sold out | Shown with a "Sold out" badge, or skipped when *Hide sold-out products* is on |
| Page block with no page selected, or page hidden or deleted | `block.settings.page == blank`, so it's skipped |
| Missing image | Neutral placeholder SVG (`placeholder_svg_tag`), with the layout unchanged |
| Missing description, excerpt, tagline, vendor or date | That line isn't rendered (no empty tags) |
| Collection with 0 products | Card renders without the product count |
| Nothing renderable at all | Storefront: no markup and no CSS/JS request. Theme Editor: placeholders plus a hint |
| Variable price | "From ₹…" (`product.price_varies`) |

Skipped items don't count toward **Maximum items**, so the row still fills up when possible.

---

## 8. Images, performance and maintainability
- **Responsive delivery:** `image_url: width: 1200 | image_tag: widths: '240…1200', sizes: …` produces a `srcset` with 7 widths from Shopify's CDN (which resizes on the fly and serves WebP or AVIF when supported). `sizes` is calculated from the section's own column settings per breakpoint, so a 4-up desktop row downloads about 300px images, not 1200px ones.
- **Lazy loading:** cards are `loading="lazy"`, except the first row of a section placed in the first two positions on the page (`section.index <= 2`), which is `eager` with `fetchpriority="high"` to avoid delaying LCP.
- **No layout shift:** `image_tag` outputs `width` and `height`, and the media box has a fixed `aspect-ratio`.
- **CSS and JS** load only when the section renders. The JS is about 3 KB, deferred, with no framework. Scrolling is native (GPU-accelerated, passive listeners, rAF-throttled state updates).
- **Liquid:** a single loop, `{% render %}` snippets (isolated scope, cacheable), and no nested product lookups.
- **Maintainability:** one snippet per card type, all classes prefixed `mpl` (BEM-style), per-instance custom properties instead of generated CSS, comments at the top of each file listing the inputs, and validation with `shopify theme check`.

---

## 9. Testing
**Automated:** `shopify theme check` reports 0 errors and 0 warnings for these files. It caught that `visible_if` isn't allowed on resource-picker settings, so it's only used on simple settings.

**Manual checklist** (Theme Editor on the dev store, Dawn; see the screenshots):
- [ ] Products, Collections, Blog articles and Pages each render their own card layout
- [ ] Two instances on one page with different settings work independently
- [ ] Prev is disabled at the start and next at the end. Arrows are hidden when everything fits. Slider off gives a grid
- [ ] Desktop 4 per row, tablet ≤3, mobile 1.5 with peek and touch swipe, no horizontal page scroll
- [ ] Missing image shows a placeholder. Sale badge plus compare-at price. Sold-out badge
- [ ] Keyboard: Tab reaches the arrows and cards, arrow keys scroll the focused track
- [ ] Metafields: product highlight and collection tagline appear on cards

## 10. Known limitations
- Strings ("View all", "Sold out", arrow labels) are English. A production theme would move them to `locales/*.json` and use the `t` filter.
- Pages have no native featured image or excerpt, so these come from block settings or a page metafield.
- `visible_if` can't hide the resource pickers (a platform restriction), so their labels say which content type they belong to.
- No autoplay (intentional, for accessibility) and no pagination dots.
- Card design inherits typography from the theme. Colours are per section, not tied to the theme's colour schemes.
