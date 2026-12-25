// إنشاء ملف PDF حقيقي من ملخص القسم (نص عربي مرسوم على صفحات A4).
(function () {
  function wrapLines(ctx, text, maxWidth) {
    const lines = [];
    for (const paragraph of String(text || "").split("\n")) {
      if (!paragraph.trim()) { lines.push(""); continue; }
      let line = "";
      for (const word of paragraph.split(/\s+/)) {
        const trial = line ? line + " " + word : word;
        if (ctx.measureText(trial).width > maxWidth && line) {
          lines.push(line);
          line = word;
        } else line = trial;
      }
      if (line) lines.push(line);
    }
    return lines;
  }

  function renderPages(book, section) {
    const W = 1240, H = 1754, margin = 90, lineHeight = 52;
    const measure = document.createElement("canvas").getContext("2d");
    measure.font = "34px Arial, sans-serif";
    const blocks = [
      { text: section.title, font: "bold 52px Arial, sans-serif", align: "center", gap: 30 },
      { text: book.title, font: "36px Arial, sans-serif", align: "center", gap: 50 },
      { text: "ملخص القسم", font: "bold 42px Arial, sans-serif", align: "right", gap: 24 },
      { text: section.summary || "", font: "34px Arial, sans-serif", align: "right", gap: 50 },
      { text: "نقاط امتحان", font: "bold 42px Arial, sans-serif", align: "right", gap: 24 },
      { text: section.examPoints || "", font: "34px Arial, sans-serif", align: "right", gap: 0 }
    ];
    const pages = [];
    let canvas, ctx, y;
    function newPage() {
      canvas = document.createElement("canvas");
      canvas.width = W; canvas.height = H;
      ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = "#123332";
      ctx.direction = "rtl";
      y = margin + 40;
      pages.push(canvas);
    }
    newPage();
    for (const block of blocks) {
      ctx.font = block.font;
      measure.font = block.font;
      const lines = wrapLines(measure, block.text, W - margin * 2);
      for (const line of lines) {
        if (y > H - margin) newPage();
        ctx.font = block.font;
        const latin = (line.match(/[A-Za-z]/g) || []).length > (line.match(/[\u0600-\u06FF]/g) || []).length;
        ctx.direction = latin ? "ltr" : "rtl";
        ctx.textAlign = block.align === "center" ? "center" : latin ? "left" : "right";
        const x = block.align === "center" ? W / 2 : latin ? margin : W - margin;
        if (line) ctx.fillText(line, x, y);
        y += lineHeight;
      }
      y += block.gap;
    }
    return pages;
  }

  function jpegBytes(canvas) {
    const data = canvas.toDataURL("image/jpeg", 0.92).split(",")[1];
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  window.makeSummaryPdf = function (book, section) {
    const pages = renderPages(book, section);
    const encoder = new TextEncoder();
    const chunks = [];
    const offsets = [];
    let length = 0;
    function push(data) {
      const bytes = typeof data === "string" ? encoder.encode(data) : data;
      chunks.push(bytes);
      length += bytes.length;
    }
    function object(id, body) {
      offsets[id] = length;
      push(id + " 0 obj\n");
      if (typeof body === "function") body(); else push(body);
      push("\nendobj\n");
    }
    const pageIds = pages.map((_, i) => 3 + i * 3);
    push("%PDF-1.4\n");
    object(1, "<< /Type /Catalog /Pages 2 0 R >>");
    object(2, "<< /Type /Pages /Kids [" + pageIds.map((id) => id + " 0 R").join(" ") + "] /Count " + pages.length + " >>");
    pages.forEach((canvas, i) => {
      const pageId = pageIds[i], contentId = pageId + 1, imageId = pageId + 2;
      object(pageId, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im" + i + " " + imageId + " 0 R >> >> /Contents " + contentId + " 0 R >>");
      const content = "q 595 0 0 842 0 0 cm /Im" + i + " Do Q";
      object(contentId, "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream");
      const jpeg = jpegBytes(canvas);
      object(imageId, function () {
        push("<< /Type /XObject /Subtype /Image /Width " + canvas.width + " /Height " + canvas.height +
          " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length " + jpeg.length + " >>\nstream\n");
        push(jpeg);
        push("\nendstream");
      });
    });
    const xref = length;
    const count = 3 + pages.length * 3;
    push("xref\n0 " + count + "\n0000000000 65535 f \n");
    for (let id = 1; id < count; id++) push(String(offsets[id]).padStart(10, "0") + " 00000 n \n");
    push("trailer\n<< /Size " + count + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF");
    return new Blob(chunks, { type: "application/pdf" });
  };
})();
