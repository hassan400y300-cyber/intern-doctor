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
    const pageLines = [];
    let canvas, ctx, y, lines;
    function record(text, x, yPos, size, rtl) {
      if (text && String(text).trim()) lines.push({ text: String(text), x, y: yPos, size, rtl: !!rtl });
    }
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
      lines = [];
      pageLines.push(lines);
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
        ctx.fillText("MedLattice", W / 2, 92); record("MedLattice", W / 2, 92, 40, false);
        ctx.direction = "rtl";
        ctx.font = "bold 50px Arial, sans-serif";
        const titleLines = wrapLines(ctx, section.title, W - margin * 2);
        let ty = titleLines.length > 1 ? 150 : 172;
        for (const line of titleLines.slice(0, 2)) { ctx.fillText(line, W / 2, ty); record(line, W / 2, ty, 50, true); ty += 56; }
        if (section.titleEn) {
          ctx.direction = "ltr";
          ctx.font = "30px Arial, sans-serif";
          const enLines = wrapLines(ctx, section.titleEn, W - margin * 2);
          ctx.fillText(enLines[0] || "", W / 2, ty + 2); record(enLines[0] || "", W / 2, ty + 2, 30, false);
          ty += 40;
          ctx.direction = "rtl";
        }
        ctx.font = "30px Arial, sans-serif";
        ctx.fillStyle = "rgba(255,255,255,.9)";
        const bookLines = wrapLines(ctx, book.title, W - margin * 2);
        ctx.fillText(bookLines.slice(0, 2).join(" "), W / 2, Math.min(316, ty + 34)); record(bookLines.slice(0, 2).join(" "), W / 2, Math.min(316, ty + 34), 30, true);
        y = 420;
      } else {
        ctx.fillStyle = "#0e7c74";
        ctx.fillRect(0, 0, W, 16);
        y = 110;
      }
    }
    newPage(true);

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
      ctx.fillText(block.heading, block.rtl ? W - margin - 40 : margin + 40, y); record(block.heading, block.rtl ? W - margin - 40 : margin + 40, y, 42, block.rtl);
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
          ctx.fillText(line, latin ? margin + 12 : W - margin - 12, y); record(line, latin ? margin + 12 : W - margin - 12, y, 33, !latin);
        }
        y += 50;
      }
      y += 56;
    }
    pages.forEach((page, index) => {
      ctx = page.getContext("2d");
      footer(index + 1);
    });
    return { pages, pageLines };
  }

  // Invisible selectable text layer: real text operators (render mode 3)
  // over the page image, with ToUnicode so copying extracts the original
  // Arabic/English Unicode even though the visible page is an image.
  function escapePdfText(text) {
    return String(text).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)")
      .replace(/[\u2014\u2013]/g, "-").replace(/\u2022/g, "-").replace(/[^\x20-\x7E]/g, "?");
  }
  function hexText(text) {
    let out = "";
    for (const ch of String(text)) {
      const code = ch.codePointAt(0);
      out += (code > 0xFFFF ? 0xFFFD : code).toString(16).padStart(4, "0");
    }
    return out;
  }
  function toUnicodeCMap(codes) {
    const sorted = [...codes].sort((a, b) => a - b);
    let body = "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n" +
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n" +
      "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n" +
      "1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n";
    for (let i = 0; i < sorted.length; i += 100) {
      const chunk = sorted.slice(i, i + 100);
      body += chunk.length + " beginbfchar\n";
      for (const code of chunk) {
        const hex = code.toString(16).padStart(4, "0");
        body += "<" + hex + "> <" + hex + ">\n";
      }
      body += "endbfchar\n";
    }
    return body + "endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend";
  }
  // Glyphs in visual order extract in logical order in PDF readers.
  function visualOrder(text) {
    const runs = String(text).match(/[\u0600-\u06FF][\u0600-\u06FF\s.,;:()\-]*|[^\u0600-\u06FF]+/g) || [String(text)];
    return runs.reverse().map((run) =>
      /[\u0600-\u06FF]/.test(run) ? [...run].reverse().join("") : run).join("");
  }
  function textLayerContent(lines, sx, sy) {
    let out = "";
    for (const line of lines) {
      const size = Math.max(6, line.size * sx);
      const yPdf = 842 - line.y * sy;
      // Approximate start x: RTL/centered lines start left of the anchor.
      const approxWidth = line.text.length * size * 0.5;
      let xPdf = line.x * sx;
      if (line.rtl) xPdf = Math.max(24, xPdf - approxWidth);
      else if (line.x > W / 3 && line.x < (2 * W) / 3) xPdf = Math.max(24, xPdf - approxWidth / 2);
      const hasArabic = /[\u0600-\u06FF]/.test(line.text);
            if (hasArabic) {
        out += "BT 3 Tr /F2 " + size.toFixed(1) + " Tf 1 0 0 1 " + xPdf.toFixed(1) + " " + yPdf.toFixed(1) +
          " Tm <" + hexText(visualOrder(line.text)) + "> Tj ET\n";
      } else {
        out += "BT 3 Tr /F1 " + size.toFixed(1) + " Tf 1 0 0 1 " + xPdf.toFixed(1) + " " + yPdf.toFixed(1) +
          " Tm (" + escapePdfText(line.text) + ") Tj ET\n";
      }
    }
    return out;
  }

  function jpegBytes(canvas) {
    const data = canvas.toDataURL("image/jpeg", 0.92).split(",")[1];
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  window.summaryPdfPageImages = function (book, section) {
    return renderPages(book, section).pages.map((canvas) => canvas.toDataURL("image/jpeg", 0.85));
  };
  window.makeSummaryPdf = function (book, section) {
    const { pages, pageLines } = renderPages(book, section);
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
    const fontLatinId = 3 + pages.length * 3;
    const fontArabicId = fontLatinId + 1;
    const descendantId = fontLatinId + 2;
    const toUnicodeId = fontLatinId + 3;
    const sx = 595 / W, sy = 842 / H;
    pages.forEach((canvas, i) => {
      const pageId = pageIds[i], contentId = pageId + 1, imageId = pageId + 2;
      object(pageId, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im" + i + " " + imageId + " 0 R >> /Font << /F1 " + fontLatinId + " 0 R /F2 " + fontArabicId + " 0 R >> >> /Contents " + contentId + " 0 R >>");
      const content = "q 595 0 0 842 0 0 cm /Im" + i + " Do Q\n" + textLayerContent(pageLines[i] || [], sx, sy);
      object(contentId, "<< /Length " + encoder.encode(content).length + " >>\nstream\n" + content + "\nendstream");
      const jpeg = jpegBytes(canvas);
      object(imageId, function () {
        push("<< /Type /XObject /Subtype /Image /Width " + canvas.width + " /Height " + canvas.height +
          " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length " + jpeg.length + " >>\nstream\n");
        push(jpeg);
        push("\nendstream");
      });
    });
    object(fontLatinId, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
    object(fontArabicId, "<< /Type /Font /Subtype /Type0 /BaseFont /MedLatticeArabic /Encoding /Identity-H /DescendantFonts [" + descendantId + " 0 R] /ToUnicode " + toUnicodeId + " 0 R >>");
    object(descendantId, "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /MedLatticeArabic /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 500 >>");
    const codes = new Set();
    for (const lines of pageLines) for (const line of lines) for (const ch of line.text) {
      const code = ch.codePointAt(0);
      if (code <= 0xFFFF) codes.add(code);
    }
    const cmap = toUnicodeCMap(codes);
    object(toUnicodeId, "<< /Length " + encoder.encode(cmap).length + " >>\nstream\n" + cmap + "\nendstream");
    const xref = length;
    const count = toUnicodeId + 1;
    push("xref\n0 " + count + "\n0000000000 65535 f \n");
    for (let id = 1; id < count; id++) push(String(offsets[id]).padStart(10, "0") + " 00000 n \n");
    push("trailer\n<< /Size " + count + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF");
    return new Blob(chunks, { type: "application/pdf" });
  };
})();
