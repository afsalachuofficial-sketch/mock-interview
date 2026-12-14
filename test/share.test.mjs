import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL("../public/" + p, import.meta.url));

test("public pages have a link preview image that exists", () => {
  for (const page of ["index.html", "about.html", "privacy.html", "terms.html"]) {
    const html = read(page).toString();
    const image = html.match(/property="og:image" content="(https:\/\/[^"]+)"/);
    assert.ok(image, page + " needs an absolute og:image");
    assert.match(html, /name="twitter:card" content="summary_large_image"/);
    const png = read(new URL(image[1]).pathname.slice(1));
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
    assert.ok(png.length < 300_000, "preview image too large");
  }
});
