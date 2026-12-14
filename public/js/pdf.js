/* Reads text from a resume PDF in the browser. The file never leaves the device; only the text is saved. */
export async function pdfToText(file) {
  if (!file) throw new Error("Pick a PDF file.");
  if (file.size > 5 * 1024 * 1024) throw new Error("That PDF is larger than 5 MB. Export a smaller one.");
  const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  if (String.fromCharCode(...head) !== "%PDF-") throw new Error("That file isn't a PDF. Save your resume as PDF and try again.");
  const pdfjs = await import("/vendor/pdfjs/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";
  const doc = await pdfjs.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false, disableFontFace: true, useSystemFonts: false }).promise;
  const pages = [];
  for (let i = 1; i <= Math.min(doc.numPages, 10); i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    let line = "", out = [], lastY = null;
    for (const it of tc.items) {
      const y = it.transform ? Math.round(it.transform[5]) : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) { out.push(line); line = ""; }
      line += it.str + (it.hasEOL ? "\n" : "");
      lastY = y;
    }
    out.push(line);
    pages.push(out.join("\n"));
  }
  const text = pages.join("\n\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (text.length < 100) throw new Error("We couldn't read text from this PDF. If it's a scanned image, export your resume again from Word or Google Docs as PDF.");
  return text;
}
