// إنشاء ملف PDF جذاب وعصري ومنظم من ملخص القسم (نص عربي وإنجليزي على صفحات A4).
(function () {
  const W = 1240, H = 1754, margin = 96;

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

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function cleanText(text) {
    return String(text || "")
      .replace(/```[a-z]*\n?/gi, "")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/^\s*(\d+)\.\s+/gm, "$1) ")
      .trim();
  }
  function renderPages(book, section) {
    const measure = document.createElement("canvas").getContext("2d");
    let summary = cleanText(section.summary);
    let keyPoints = cleanText(section.examPoints);
    const embedded = summary.match(/(?:^|\n)\s*(?:Key Points|نقاط هامة)\s*:?\s*\n([\s\S]*)$/i);
    if (embedded) {
      summary = summary.slice(0, embedded.index).trim();
      if (!keyPoints) keyPoints = embedded[1].trim();
    }
    const fromBook = ["ncbi", "pmc", "openstax"].includes(section.summarySource);
    const blocks = [
      { heading: fromBook ? "Book Text — Arabic / English" : "Section Summary", text: summary, rtl: true },
      ...(keyPoints ? [{ heading: "Key Points", text: keyPoints, rtl: true }] : [])
    ];

    const pages = [];
    let canvas, ctx, y;
    function footer(pageNumber) {
      ctx.fillStyle = "#7fa8a3";
      ctx.font = "26px Arial, sans-serif";
      ctx.direction = "ltr";
      ctx.textAlign = "center";
      ctx.fillText("MedLattice  •  " + pageNumber, W / 2, H - 48);
    }
    function newPage(first) {
      canvas = document.createElement("canvas");
      canvas.width = W; canvas.height = H;
      ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fdfaf3";
      ctx.fillRect(0, 0, W, H);
      pages.push(canvas);
      if (first) {
        const grad = ctx.createLinearGradient(0, 0, W, 360);
        grad.addColorStop(0, "#0e7c74");
        grad.addColorStop(1, "#1cab98");
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, W, 340);
        ctx.fillStyle = "rgba(255,255,255,.16)";
        ctx.beginPath(); ctx.arc(W - 120, 40, 190, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(90, 320, 130, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = "#ffffff";
        ctx.direction = "ltr";
        ctx.textAlign = "center";
        ctx.font = "bold 40px Arial, sans-serif";
        ctx.fillText("MedLattice", W / 2, 92);
        ctx.direction = "rtl";
        ctx.font = "bold 50px Arial, sans-serif";
        const titleLines = wrapLines(ctx, section.title, W - margin * 2);
        let ty = titleLines.length > 1 ? 150 : 172;
        for (const line of titleLines.slice(0, 2)) { ctx.fillText(line, W / 2, ty); ty += 56; }
        if (section.titleEn) {
          ctx.direction = "ltr";
          ctx.font = "30px Arial, sans-serif";
          const enLines = wrapLines(ctx, section.titleEn, W - margin * 2);
          ctx.fillText(enLines[0] || "", W / 2, ty + 2);
          ty += 40;
          ctx.direction = "rtl";
        }
        ctx.font = "30px Arial, sans-serif";
        ctx.fillStyle = "rgba(255,255,255,.9)";
        const bookLines = wrapLines(ctx, book.title, W - margin * 2);
        ctx.fillText(bookLines.slice(0, 2).join(" "), W / 2, Math.min(316, ty + 34));
        y = 420;
      } else {
        ctx.fillStyle = "#0e7c74";
        ctx.fillRect(0, 0, W, 16);
        y = 110;
      }
    }
    newPage(true);

    // Honest provenance inside the PDF too: real library source, or AI/local.
    const sourceLabels = { ncbi: "NCBI Bookshelf", pmc: "PubMed Central", openstax: "OpenStax" };
    const sourceLine = sourceLabels[section.summarySource]
      ? "Source: " + sourceLabels[section.summarySource] +
        (section.summarySourceTitle ? " — " + section.summarySourceTitle : "")
      : section.summarySource === "ai" ? "AI-generated summary" : "Saved summary";
    ctx.font = "26px Arial, sans-serif";
    ctx.fillStyle = "#5f7d87";
    ctx.direction = "ltr";
    ctx.textAlign = "left";
    const sourceLines = wrapLines(ctx, sourceLine, W - margin * 2);
    for (const line of sourceLines.slice(0, 2)) { ctx.fillText(line, margin, y); y += 38; }
    y += 18;

    for (const block of blocks) {
      if (y > H - 300) newPage(false);
      // عنوان القسم داخل شريط مميز
      ctx.fillStyle = "#e7f4f1";
      roundRect(ctx, margin, y - 52, W - margin * 2, 78, 20);
      ctx.fill();
      ctx.fillStyle = "#0e7c74";
      const barX = block.rtl ? W - margin - 14 : margin;
      roundRect(ctx, barX, y - 52, 14, 78, 7);
      ctx.fill();
      ctx.fillStyle = "#0b4f4a";
      ctx.font = "bold 42px Arial, sans-serif";
      ctx.direction = block.rtl ? "rtl" : "ltr";
      ctx.textAlign = block.rtl ? "right" : "left";
      ctx.fillText(block.heading, block.rtl ? W - margin - 40 : margin + 40, y);
      y += 74;

      ctx.font = "33px Arial, sans-serif";
      measure.font = "33px Arial, sans-serif";
      const lines = wrapLines(measure, block.text, W - margin * 2 - 24);
      for (const line of lines) {
        if (y > H - 130) newPage(false);
        if (line) {
          const arabicCount = (line.match(/[\u0600-\u06FF]/g) || []).length;
          const firstLetter = line.trim().replace(/^\d+\)\s*/, "").charAt(0);
          const latin = arabicCount === 0 || (!/[\u0600-\u06FF]/.test(firstLetter) && (line.match(/[A-Za-z]/g) || []).length > arabicCount * 2);
          const isPoint = /^\d+\)/.test(line.trim()) || line.trim().startsWith("•");
          ctx.font = isPoint ? "bold 33px Arial, sans-serif" : "33px Arial, sans-serif";
          ctx.fillStyle = isPoint ? "#0b4f4a" : "#243b39";
          ctx.direction = latin ? "ltr" : "rtl";
          ctx.textAlign = latin ? "left" : "right";
          ctx.fillText(line, latin ? margin + 12 : W - margin - 12, y);
        }
        y += 50;
      }
      y += 56;
    }
    pages.forEach((page, index) => {
      ctx = page.getContext("2d");
      footer(index + 1);
    });
    return pages;
  }

  function jpegBytes(canvas) {
    const data = canvas.toDataURL("image/jpeg", 0.92).split(",")[1];
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  window.summaryPdfPageImages = function (book, section) {
    return renderPages(book, section).map((canvas) => canvas.toDataURL("image/jpeg", 0.85));
  };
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
