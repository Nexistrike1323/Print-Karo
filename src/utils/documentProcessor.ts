import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PDFDocument, type PDFEmbeddedPage, type PDFImage } from 'pdf-lib';
import { PRICING_CONFIG } from '../config/pricing.ts';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface UploadedDocumentFile {
  id: string;
  file: File;
  name: string;
  kind: 'pdf' | 'image';
  sizeBytes: number;
  pageCount: number;
}

export interface SourcePageRef {
  globalPageNumber: number;
  fileId: string;
  fileName: string;
  localPageNumber: number;
  kind: 'pdf' | 'image';
  file: File;
}

export interface MicroPrintSheetOutput {
  sheetNumber: number;
  itemCount: number;
  previewDataUrl: string;
}

export interface MicroPrintPackage {
  sheets: MicroPrintSheetOutput[];
  totalSheets: number;
  totalItems: number;
  itemsPerSheet: number;
  pdfBlob: Blob;
}

const ACCEPTED_EXTENSIONS = ['.pdf', '.jpg', '.jpeg', '.png'];

export function isSupportedFile(file: File): 'pdf' | 'image' | null {
  const lowerName = file.name.toLowerCase();
  const type = file.type.toLowerCase();
  if (type === 'application/pdf' || lowerName.endsWith('.pdf')) {
    return 'pdf';
  }
  if (
    type === 'image/jpeg' ||
    type === 'image/jpg' ||
    type === 'image/png' ||
    lowerName.endsWith('.jpg') ||
    lowerName.endsWith('.jpeg') ||
    lowerName.endsWith('.png')
  ) {
    return 'image';
  }
  const hasAllowedExt = ACCEPTED_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
  if (!hasAllowedExt) return null;
  return lowerName.endsWith('.pdf') ? 'pdf' : 'image';
}

export async function inspectUploadedFile(file: File): Promise<UploadedDocumentFile> {
  const kind = isSupportedFile(file);
  if (!kind) {
    throw new Error(`"${file.name}" is not supported. Upload PDF, JPG, JPEG, or PNG files.`);
  }

  let pageCount = 1;
  if (kind === 'pdf') {
    const buffer = await file.arrayBuffer();
    try {
      const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buffer) });
      const pdf = await loadingTask.promise;
      pageCount = pdf.numPages;
      await pdf.cleanup();
      if (pageCount < 1) {
        throw new Error(`"${file.name}" does not contain any readable pages.`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (/password|encrypted/i.test(msg)) {
        throw new Error(
          `"${file.name}" is password-protected. Please unlock or remove the password before uploading.`
        );
      }
      throw err instanceof Error ? err : new Error(`Unable to read "${file.name}".`);
    }
  }

  return {
    id: crypto.randomUUID(),
    file,
    name: file.name,
    kind,
    sizeBytes: file.size,
    pageCount,
  };
}

export function buildSourcePageList(files: UploadedDocumentFile[]): SourcePageRef[] {
  const list: SourcePageRef[] = [];
  let globalPage = 0;

  for (const doc of files) {
    for (let p = 1; p <= doc.pageCount; p++) {
      globalPage += 1;
      list.push({
        globalPageNumber: globalPage,
        fileId: doc.id,
        fileName: doc.name,
        localPageNumber: p,
        kind: doc.kind,
        file: doc.file,
      });
    }
  }

  return list;
}

const pdfDocCache = new Map<File, Promise<pdfjsLib.PDFDocumentProxy>>();
const pagePreviewCache = new Map<string, string>();

async function getPdfProxy(file: File): Promise<pdfjsLib.PDFDocumentProxy> {
  const cached = pdfDocCache.get(file);
  if (cached) return cached;

  const promise = file.arrayBuffer().then((buf) => {
    return pdfjsLib.getDocument({ data: new Uint8Array(buf) }).promise;
  });
  pdfDocCache.set(file, promise);
  return promise;
}

function loadImageElement(file: File): Promise<{ img: HTMLImageElement; cleanup: () => void }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, cleanup: () => URL.revokeObjectURL(url) });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`Unable to decode image "${file.name}".`));
    };
    img.src = url;
  });
}

export async function renderSourcePageDataUrl(
  source: SourcePageRef,
  targetScale = 1.25
): Promise<string> {
  const cacheKey = `${source.fileId}:${source.localPageNumber}:${targetScale}`;
  const cached = pagePreviewCache.get(cacheKey);
  if (cached) return cached;

  let dataUrl: string;

  if (source.kind === 'pdf') {
    const pdf = await getPdfProxy(source.file);
    const page = await pdf.getPage(source.localPageNumber);
    const viewport = page.getViewport({ scale: targetScale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas context unavailable.');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport, canvas }).promise;
    page.cleanup();
    dataUrl = canvas.toDataURL('image/jpeg', 0.88);
    canvas.width = 0;
    canvas.height = 0;
  } else {
    const { img, cleanup } = await loadImageElement(source.file);
    try {
      const maxDim = Math.round(1000 * (targetScale / 1.25));
      const ratio = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
      const width = Math.max(1, Math.round(img.naturalWidth * ratio));
      const height = Math.max(1, Math.round(img.naturalHeight * ratio));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas context unavailable.');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      dataUrl = canvas.toDataURL('image/jpeg', 0.88);
      canvas.width = 0;
      canvas.height = 0;
    } finally {
      cleanup();
    }
  }

  pagePreviewCache.set(cacheKey, dataUrl);
  return dataUrl;
}

async function renderCompactThumbCanvas(source: SourcePageRef): Promise<HTMLCanvasElement> {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas context unavailable.');

  if (source.kind === 'pdf') {
    const pdf = await getPdfProxy(source.file);
    const page = await pdf.getPage(source.localPageNumber);
    const baseViewport = page.getViewport({ scale: 1 });
    // Target ~260px max dimension for fast, crisp 3x3 A4 sheet preview on mobile & desktop
    const scale = Math.min(0.85, 280 / Math.max(baseViewport.width, baseViewport.height));
    const viewport = page.getViewport({ scale });
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport, canvas }).promise;
    page.cleanup();
    return canvas;
  }

  const { img, cleanup } = await loadImageElement(source.file);
  try {
    const ratio = Math.min(1, 320 / Math.max(img.naturalWidth, img.naturalHeight));
    canvas.width = Math.max(1, Math.round(img.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * ratio));
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    cleanup();
  }
}

async function normalizeImageToJpegBytes(file: File): Promise<Uint8Array> {
  const { img, cleanup } = await loadImageElement(file);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, img.naturalWidth);
    canvas.height = Math.max(1, img.naturalHeight);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas context unavailable.');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Failed to encode image.'))),
        'image/jpeg',
        0.92
      );
    });
    canvas.width = 0;
    canvas.height = 0;
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    cleanup();
  }
}

/**
 * Generates A4 sheets with 9 equally sized items per sheet arranged in a 3x3 grid.
 * Uses direct vector page embedding for PDFs and direct image embedding for JPG/PNG
 * so generation is near-instant and preserves crisp print clarity on both iOS and Android.
 */
export async function generateMicroPrintPackage(
  sources: SourcePageRef[]
): Promise<MicroPrintPackage> {
  const itemsPerSheet = Math.max(1, PRICING_CONFIG.microPrint.itemsPerSheet);
  const totalItems = sources.length;
  const totalSheets = Math.ceil(totalItems / itemsPerSheet);

  // A4 dimensions in PDF points
  const A4_WIDTH_PT = 595.28;
  const A4_HEIGHT_PT = 841.89;
  const MARGIN_PT = 20;
  const GAP_PT = 12;
  const COLS = 3;
  const ROWS = 3;

  const cellWidthPt = (A4_WIDTH_PT - MARGIN_PT * 2 - GAP_PT * (COLS - 1)) / COLS;
  const cellHeightPt = (A4_HEIGHT_PT - MARGIN_PT * 2 - GAP_PT * (ROWS - 1)) / ROWS;

  // 1. Build crisp vector PDF using pdf-lib
  const outPdf = await PDFDocument.create();

  // Load each unique PDF file once & embed requested pages in batch
  const uniquePdfFiles = Array.from(
    new Set(sources.filter((s) => s.kind === 'pdf').map((s) => s.file))
  );
  const loadedPdfDocs = new Map<File, PDFDocument>();
  await Promise.all(
    uniquePdfFiles.map(async (file) => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const doc = await PDFDocument.load(bytes, { ignoreEncryption: false });
      loadedPdfDocs.set(file, doc);
    })
  );

  // Pre-embed each PDF file's used pages in one vector batch per file
  const embeddedPdfPageMap = new Map<string, PDFEmbeddedPage>();
  for (const file of uniquePdfFiles) {
    const srcDoc = loadedPdfDocs.get(file);
    if (!srcDoc) continue;
    const matchingSources = sources.filter((s) => s.file === file);
    const zeroIndices = matchingSources.map((s) => s.localPageNumber - 1);
    const pagesToEmbed = zeroIndices.map((idx) => srcDoc.getPage(idx));
    const embeddedList = await outPdf.embedPages(pagesToEmbed);
    matchingSources.forEach((src, i) => {
      embeddedPdfPageMap.set(`${src.fileId}:${src.localPageNumber}`, embeddedList[i]);
    });
  }

  // Pre-embed images in parallel
  const embeddedImageMap = new Map<string, PDFImage>();
  const imageSources = sources.filter((s) => s.kind === 'image');
  await Promise.all(
    imageSources.map(async (src) => {
      const bytes = new Uint8Array(await src.file.arrayBuffer());
      const isPng =
        bytes.length >= 8 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47;
      const isJpg =
        bytes.length >= 3 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[2] === 0xff;

      let embeddedImg: PDFImage;
      try {
        if (isPng) {
          embeddedImg = await outPdf.embedPng(bytes);
        } else if (isJpg) {
          embeddedImg = await outPdf.embedJpg(bytes);
        } else {
          const normalized = await normalizeImageToJpegBytes(src.file);
          embeddedImg = await outPdf.embedJpg(normalized);
        }
      } catch {
        const normalized = await normalizeImageToJpegBytes(src.file);
        embeddedImg = await outPdf.embedJpg(normalized);
      }
      embeddedImageMap.set(`${src.fileId}:${src.localPageNumber}`, embeddedImg);
    })
  );

  // 2. Render fast preview thumbnails in parallel batches (concurrency 6)
  const thumbCanvases = new Array<HTMLCanvasElement>(sources.length);
  const BATCH_SIZE = 6;
  for (let start = 0; start < sources.length; start += BATCH_SIZE) {
    const batch = sources.slice(start, start + BATCH_SIZE);
    const renderedBatch = await Promise.all(batch.map((src) => renderCompactThumbCanvas(src)));
    renderedBatch.forEach((canvas, idx) => {
      thumbCanvases[start + idx] = canvas;
    });
  }

  // 3. Compose A4 sheets (both PDF pages & fast JPEG sheet previews)
  const PREVIEW_SCALE = 1.35; // ~803 x 1136 px per A4 preview
  const sheets: MicroPrintSheetOutput[] = [];

  for (let sheetIndex = 0; sheetIndex < totalSheets; sheetIndex++) {
    const startIdx = sheetIndex * itemsPerSheet;
    const chunk = sources.slice(startIdx, startIdx + itemsPerSheet);
    const pdfPage = outPdf.addPage([A4_WIDTH_PT, A4_HEIGHT_PT]);

    const previewCanvas = document.createElement('canvas');
    previewCanvas.width = Math.round(A4_WIDTH_PT * PREVIEW_SCALE);
    previewCanvas.height = Math.round(A4_HEIGHT_PT * PREVIEW_SCALE);
    const pCtx = previewCanvas.getContext('2d');
    if (!pCtx) throw new Error('Canvas context unavailable.');
    pCtx.fillStyle = '#ffffff';
    pCtx.fillRect(0, 0, previewCanvas.width, previewCanvas.height);

    for (let slotIndex = 0; slotIndex < chunk.length; slotIndex++) {
      const source = chunk[slotIndex];
      const col = slotIndex % COLS;
      const row = Math.floor(slotIndex / COLS);

      const cellXPt = MARGIN_PT + col * (cellWidthPt + GAP_PT);
      const cellTopFromTopPt = MARGIN_PT + row * (cellHeightPt + GAP_PT);
      const cellBottomYPt = A4_HEIGHT_PT - cellTopFromTopPt - cellHeightPt;

      const innerPadPt = 4;
      const availWPt = cellWidthPt - innerPadPt * 2;
      const availHPt = cellHeightPt - innerPadPt * 2;
      const key = `${source.fileId}:${source.localPageNumber}`;

      let srcW = 1;
      let srcH = 1;

      if (source.kind === 'pdf') {
        const embeddedPage = embeddedPdfPageMap.get(key);
        if (!embeddedPage) throw new Error('Missing embedded PDF page.');
        srcW = Math.max(1, embeddedPage.width);
        srcH = Math.max(1, embeddedPage.height);
        const fitScale = Math.min(availWPt / srcW, availHPt / srcH);
        const drawWPt = srcW * fitScale;
        const drawHPt = srcH * fitScale;
        const drawXPt = cellXPt + (cellWidthPt - drawWPt) / 2;
        const drawYPt = cellBottomYPt + (cellHeightPt - drawHPt) / 2;
        pdfPage.drawPage(embeddedPage, {
          x: drawXPt,
          y: drawYPt,
          width: drawWPt,
          height: drawHPt,
        });
      } else {
        const embeddedImg = embeddedImageMap.get(key);
        if (!embeddedImg) throw new Error('Missing embedded image.');
        srcW = Math.max(1, embeddedImg.width);
        srcH = Math.max(1, embeddedImg.height);
        const fitScale = Math.min(availWPt / srcW, availHPt / srcH);
        const drawWPt = srcW * fitScale;
        const drawHPt = srcH * fitScale;
        const drawXPt = cellXPt + (cellWidthPt - drawWPt) / 2;
        const drawYPt = cellBottomYPt + (cellHeightPt - drawHPt) / 2;
        pdfPage.drawImage(embeddedImg, {
          x: drawXPt,
          y: drawYPt,
          width: drawWPt,
          height: drawHPt,
        });
      }

      // Draw uniform cell border and fitted thumbnail onto preview canvas
      const thumbCanvas = thumbCanvases[startIdx + slotIndex];
      const thumbFitScale = Math.min(availWPt / thumbCanvas.width, availHPt / thumbCanvas.height);
      const drawWCanvas = thumbCanvas.width * thumbFitScale * PREVIEW_SCALE;
      const drawHCanvas = thumbCanvas.height * thumbFitScale * PREVIEW_SCALE;

      const slotXCanvas = cellXPt * PREVIEW_SCALE;
      const slotYCanvas = cellTopFromTopPt * PREVIEW_SCALE;
      const slotWCanvas = cellWidthPt * PREVIEW_SCALE;
      const slotHCanvas = cellHeightPt * PREVIEW_SCALE;

      pCtx.strokeStyle = '#cbd5e1';
      pCtx.lineWidth = 1;
      pCtx.strokeRect(slotXCanvas, slotYCanvas, slotWCanvas, slotHCanvas);

      const drawXCanvas = slotXCanvas + (slotWCanvas - drawWCanvas) / 2;
      const drawYCanvas = slotYCanvas + (slotHCanvas - drawHCanvas) / 2;

      pCtx.imageSmoothingEnabled = true;
      pCtx.imageSmoothingQuality = 'high';
      pCtx.drawImage(thumbCanvas, drawXCanvas, drawYCanvas, drawWCanvas, drawHCanvas);

      // Release individual thumbnail canvas memory immediately for iOS/Android
      thumbCanvas.width = 0;
      thumbCanvas.height = 0;
    }

    sheets.push({
      sheetNumber: sheetIndex + 1,
      itemCount: chunk.length,
      previewDataUrl: previewCanvas.toDataURL('image/jpeg', 0.86),
    });

    previewCanvas.width = 0;
    previewCanvas.height = 0;
  }

  const pdfBytes = await outPdf.save();
  const pdfBlob = new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });

  return {
    sheets,
    totalSheets,
    totalItems,
    itemsPerSheet,
    pdfBlob,
  };
}

/**
 * Builds a print-ready A4 PDF Blob for Single-Side, Double-Side, or Custom Pages
 * directly in the browser so the web app can print via AirPrint / Android Wi-Fi / desktop
 * completely independently of any shop computer.
 */
export async function buildStandardPrintPdfBlob(
  selectedPages: SourcePageRef[]
): Promise<Blob> {
  const A4_WIDTH_PT = 595.28;
  const A4_HEIGHT_PT = 841.89;
  const outPdf = await PDFDocument.create();

  const pdfCache = new Map<File, PDFDocument>();

  for (const src of selectedPages) {
    if (src.kind === 'pdf') {
      let srcDoc = pdfCache.get(src.file);
      if (!srcDoc) {
        const bytes = new Uint8Array(await src.file.arrayBuffer());
        srcDoc = await PDFDocument.load(bytes, { ignoreEncryption: false });
        pdfCache.set(src.file, srcDoc);
      }
      const [copied] = await outPdf.copyPages(srcDoc, [src.localPageNumber - 1]);
      outPdf.addPage(copied);
    } else {
      const bytes = new Uint8Array(await src.file.arrayBuffer());
      const isPng =
        bytes.length >= 8 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47;
      const isJpg =
        bytes.length >= 3 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[2] === 0xff;

      let embeddedImg: PDFImage;
      try {
        if (isPng) {
          embeddedImg = await outPdf.embedPng(bytes);
        } else if (isJpg) {
          embeddedImg = await outPdf.embedJpg(bytes);
        } else {
          const normalized = await normalizeImageToJpegBytes(src.file);
          embeddedImg = await outPdf.embedJpg(normalized);
        }
      } catch {
        const normalized = await normalizeImageToJpegBytes(src.file);
        embeddedImg = await outPdf.embedJpg(normalized);
      }

      const page = outPdf.addPage([A4_WIDTH_PT, A4_HEIGHT_PT]);
      const margin = 24;
      const maxW = A4_WIDTH_PT - margin * 2;
      const maxH = A4_HEIGHT_PT - margin * 2;
      const scale = Math.min(maxW / embeddedImg.width, maxH / embeddedImg.height);
      const drawW = embeddedImg.width * scale;
      const drawH = embeddedImg.height * scale;
      page.drawImage(embeddedImg, {
        x: (A4_WIDTH_PT - drawW) / 2,
        y: (A4_HEIGHT_PT - drawH) / 2,
        width: drawW,
        height: drawH,
      });
    }
  }

  const outBytes = await outPdf.save();
  return new Blob([new Uint8Array(outBytes)], { type: 'application/pdf' });
}

