// Copies the PDF reader (pdf.js) into public/vendor so it is served from our own domain (no CDN).
import { mkdirSync, copyFileSync } from "node:fs";
const out = new URL("../public/vendor/pdfjs/", import.meta.url);
mkdirSync(out, { recursive: true });
for (const f of ["pdf.min.mjs", "pdf.worker.min.mjs"]) copyFileSync(new URL(`../node_modules/pdfjs-dist/build/${f}`, import.meta.url), new URL(f, out));
copyFileSync(new URL("../node_modules/pdfjs-dist/LICENSE", import.meta.url), new URL("LICENSE", out));
console.log("pdf.js copied to public/vendor/pdfjs");
