# Part 1: Multipurpose Listing Section

A reusable Shopify theme section that shows **products, collections, blog articles or pages** in a horizontally scrollable row of cards. It was built and tested on the **Dawn** theme.

## Files
```
sections/multipurpose-listing.liquid   main section + settings (schema)
snippets/mpl-card-product.liquid       product card
snippets/mpl-card-collection.liquid    collection card
snippets/mpl-card-article.liquid       blog article card
snippets/mpl-card-page.liquid          page card
snippets/mpl-card-media.liquid         shared image / placeholder
assets/multipurpose-listing.css        styles (all classes start with "mpl")
assets/multipurpose-listing.js         arrow buttons (custom element)
```

## How to install
1. Copy the `sections`, `snippets` and `assets` folders into your theme (e.g. Dawn).
2. Run `shopify theme dev --store your-store.myshopify.com` (or `shopify theme push`).
3. In the Theme Editor, go to **Add section → Multipurpose listing**.

## Settings
- **Content type:** Products, Collections, Blog articles or Pages
- **Source:** a collection or hand-picked products, a list of collections, a blog, or one *Page* block per page
- **Heading, subheading, maximum items, cards per row (desktop), cards per view (mobile), card spacing**
- **Background and text colour, CTA text and link**
- **Toggles:** slider, navigation arrows, "View all" link, hide sold-out products, show description

## How it works
- **Liquid** reads the selected content type, loops over the items, and renders the matching card snippet.
- **CSS** shows the cards in a row that scrolls sideways and snaps into place, with swiping on mobile. The section never makes the page scroll sideways.
- **JavaScript** makes the ← → arrows scroll one "page" of cards. The previous arrow is disabled at the start and the next arrow at the end, and both are hidden when everything fits.
- **Multiple sections on one page:** each section has its own IDs (`section.id`), and the JS only looks inside its own section, so they don't interfere.
- **Accessibility:** real `<button>`s with labels, keyboard support, alt text on images, and proper headings and lists.

## Metafields (Shopify Admin)
| Where | Name | Key | Type | Shown on |
|---|---|---|---|---|
| Product | Highlight | `custom.highlight` | Single line text | product card, under the title |
| Collection | Tagline | `custom.tagline` | Single line text | collection card, instead of the description |

Created in **Settings → Metafields and metaobjects**, then filled in on a test product and a test collection.

**Dynamic sources:** on a product or collection template, the section's *Subheading* can be connected to these metafields from the Theme Editor, so each page shows its own value.

## Templates (JSON)
When the section is added in the Theme Editor, Shopify saves it in the template's JSON file (e.g. `templates/index.json`) with its settings:
```json
"sections": {
  "multipurpose_listing_abc": { "type": "multipurpose-listing", "settings": { "content_type": "products" } }
},
"order": ["image_banner", "multipurpose_listing_abc"]
```
A real example saved from the dev store (4 instances, one per content type) is in [`examples/index.json`](examples/index.json). `type` points to the section file. The section has a **preset**, so it can be added to any template (home, product, collection, page…), and it can be added more than once.

## Missing or unavailable content
- Unpublished, deleted or empty items are **skipped**.
- Sold-out products show a **"Sold out"** badge (or are hidden if that setting is on).
- Missing images show a **placeholder**. Missing text (description, date…) is simply not shown.
- If nothing can be shown, the section **renders nothing** on the live store and shows example cards in the Theme Editor.

## Images and performance
- Images use `srcset` and `sizes`, so phones download small images and desktops larger ones.
- Images are **lazy-loaded**, except the first row near the top of the page.
- Images have a fixed aspect ratio, so the layout doesn't jump while they load.
- The CSS and JS (about 3.6 KB) only load when the section is on the page. No libraries are used.

## Testing
- `shopify theme check` shows 0 errors and 0 warnings for these files.
- Tested in the Theme Editor: all 4 content types, desktop and mobile view, arrows, and metafields on cards (see screenshots).

## Known limitations
- Text like "View all" and "Sold out" is English only (not in the theme's translation files).
- Pages have no built-in image, so the page card image comes from the block setting.
- No autoplay or pagination dots.

## Screenshots
| | |
|---|---|
| Products (Hydrogen) with the product metafield "Lightweight carbon core" | ![](../docs/screenshots/1-products-metafield.png) |
| Collections with the collection metafield "Fresh picks for this season" | ![](../docs/screenshots/2-collections.png) |
| Collections on mobile (swipe, ← disabled at start) | ![](../docs/screenshots/2b-collections-mobile.png) |
| Blog articles on mobile (date, title, excerpt, image placeholder) | ![](../docs/screenshots/3-blog-mobile.png) |
| Pages on mobile (About us, Contact) | ![](../docs/screenshots/4-pages-mobile.png) |
| Products on mobile with arrows | ![](../docs/screenshots/5-mobile-arrows.png) |
| Theme Editor empty state (no content yet) | ![](../docs/screenshots/6-editor-empty-state.png) |
