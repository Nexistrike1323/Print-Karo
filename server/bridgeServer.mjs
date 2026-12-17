import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import dotenv from 'dotenv';
import express from 'express';
import multer from 'multer';

dotenv.config({ path: path.resolve(process.cwd(), '.env.bridge') });
dotenv.config();

const execFileAsync = promisify(execFile);
const PORT = Number(process.env.BRIDGE_PORT || process.env.PORT || 3001);
const HOST = process.env.BRIDGE_HOST || '127.0.0.1';
const SHOP_PRINT_SECRET = String(process.env.SHOP_PRINT_SECRET || '').trim();
const PREFERRED_PRINTER = String(process.env.PRINTER_NAME || '').trim();
const SPOOL_DIR = path.resolve(os.tmpdir(), 'puravi-shop-bridge-spool');
const MAX_PDF_BYTES = 50 * 1024 * 1024;

const VIRTUAL_PRINTER_PATTERNS = [
  /onenote/i,
  /microsoft print to pdf/i,
  /microsoft xps/i,
  /send to onenote/i,
  /\bfax\b/i,
  /adobe pdf/i,
  /foxit.*pdf/i,
  /cutepdf/i,
  /pdfcreator/i,
];

const printedKeys = new Map();

function ensurePathInsideBase(targetPath, baseDir) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Invalid file path outside spool directory.');
  }
  return resolvedTarget;
}

function isPdfMagic(buffer) {
  return buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-';
}

function verifySecret(req, res, next) {
  if (!SHOP_PRINT_SECRET) {
    res.status(503).json({
      error: 'Bridge secret is not configured. Run setup-shop-printer-once.bat first.',
    });
    return;
  }

  const provided = String(req.header('x-print-secret') || '').trim();
  const expectedBuf = Buffer.from(SHOP_PRINT_SECRET, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');

  if (
    expectedBuf.length !== providedBuf.length ||
    !crypto.timingSafeEqual(expectedBuf, providedBuf)
  ) {
    res.status(401).json({ error: 'Unauthorized print bridge request.' });
    return;
  }

  next();
}

function mapWin32PrinterStatus(printerStatus, workOffline) {
  if (workOffline) return 'Offline';
  const code = Number(printerStatus);
  if (code === 4 || code === 5) return 'Busy';
  if (code === 1 || code === 6 || code === 7) return 'Offline';
  return 'Available';
}

async function discoverWindowsPrinters() {
  if (process.platform !== 'win32') {
    return {
      printerName: PREFERRED_PRINTER || 'iR-ADV 4535',
      status: 'Available',
      allPrinters: [],
    };
  }

  const psScript =
    'Get-CimInstance Win32_Printer | Select-Object Name, Default, PrinterStatus, WorkOffline | ConvertTo-Json -Compress';

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { windowsHide: true, timeout: 6000 }
  );

  const rawText = String(stdout || '').trim();
  if (!rawText) {
    return { printerName: null, status: 'Offline', allPrinters: [] };
  }

  const parsed = JSON.parse(rawText);
  const rows = Array.isArray(parsed) ? parsed : [parsed];

  const physical = rows
    .filter((row) => row && typeof row.Name === 'string')
    .filter((row) => !VIRTUAL_PRINTER_PATTERNS.some((rx) => rx.test(row.Name)))
    .map((row) => ({
      name: row.Name.trim(),
      isDefault: Boolean(row.Default),
      status: mapWin32PrinterStatus(row.PrinterStatus, Boolean(row.WorkOffline)),
    }));

  if (physical.length === 0) {
    return { printerName: null, status: 'Offline', allPrinters: [] };
  }

  let selected = null;
  if (PREFERRED_PRINTER) {
    selected =
      physical.find((p) => p.name.toLowerCase() === PREFERRED_PRINTER.toLowerCase()) ||
      physical.find((p) => p.name.toLowerCase().includes(PREFERRED_PRINTER.toLowerCase())) ||
      null;
  }
  if (!selected) {
    selected =
      physical.find((p) => /ir-adv|canon|xerox|ricoh|kyocera|hp|brother|epson/i.test(p.name)) ||
      physical.find((p) => p.isDefault) ||
      physical[0];
  }

  return {
    printerName: selected.name,
    status: selected.status,
    allPrinters: physical,
  };
}

async function main() {
  await fs.mkdir(SPOOL_DIR, { recursive: true });

  const app = express();
  const storage = multer.diskStorage({
    destination: async (_req, _file, cb) => {
      try {
        await fs.mkdir(SPOOL_DIR, { recursive: true });
        cb(null, SPOOL_DIR);
      } catch (err) {
        cb(err, SPOOL_DIR);
      }
    },
    filename: (_req, _file, cb) => {
      cb(null, `bridge-${crypto.randomUUID()}.pdf`);
    },
  });

  const upload = multer({
    storage,
    limits: { fileSize: MAX_PDF_BYTES, files: 1 },
  });

  app.get('/', (_req, res) => {
    res.json({ service: 'puravi-print-bridge', ok: true });
  });

  app.get('/health', verifySecret, async (_req, res) => {
    try {
      const discovery = await discoverWindowsPrinters();
      if (!discovery.printerName) {
        res.status(200).json({
          ok: false,
          printerName: PREFERRED_PRINTER || 'iR-ADV 4535',
          status: 'Offline',
          message: 'No physical Windows printer found.',
          allPrinters: [],
        });
        return;
      }

      res.json({
        ok: discovery.status !== 'Offline',
        printerName: discovery.printerName,
        status: discovery.status,
        message:
          discovery.status === 'Offline'
            ? `${discovery.printerName} appears offline or powered off.`
            : `${discovery.printerName} is connected and ready.`,
        allPrinters: discovery.allPrinters,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        printerName: PREFERRED_PRINTER || 'iR-ADV 4535',
        status: 'Offline',
        error: err instanceof Error ? err.message : 'Unable to query Windows printers.',
      });
    }
  });

  app.post('/print', verifySecret, upload.single('file'), async (req, res) => {
    const uploadedPath = req.file?.path;

    try {
      const idempotencyKey = String(req.body?.idempotencyKey || '').trim();
      if (idempotencyKey && printedKeys.has(idempotencyKey)) {
        if (uploadedPath) {
          await fs.unlink(ensurePathInsideBase(uploadedPath, SPOOL_DIR)).catch(() => {});
        }
        res.json(printedKeys.get(idempotencyKey));
        return;
      }

      if (!uploadedPath) {
        res.status(400).json({ error: 'PDF file is required.' });
        return;
      }

      const safePdfPath = ensurePathInsideBase(uploadedPath, SPOOL_DIR);
      const fd = await fs.open(safePdfPath, 'r');
      const header = Buffer.alloc(8);
      await fd.read(header, 0, 8, 0);
      await fd.close();

      if (!isPdfMagic(header)) {
        res.status(400).json({ error: 'Invalid PDF file payload.' });
        return;
      }

      const discovery = await discoverWindowsPrinters();
      if (!discovery.printerName || discovery.status === 'Offline') {
        res.status(503).json({
          error: `${discovery.printerName || 'Shop printer'} is currently offline.`,
        });
        return;
      }

      const requestedPrinter = String(req.body?.printerName || '').trim();
      const matchedPrinter =
        discovery.allPrinters.find(
          (p) => p.name.toLowerCase() === requestedPrinter.toLowerCase()
        )?.name || discovery.printerName;

      const copies = Math.max(1, Math.min(100, Math.floor(Number(req.body?.copies || 1))));
      const duplex = String(req.body?.duplex || 'false') === 'true';

      const ptpMod = await import('pdf-to-printer');
      const printFn = ptpMod.print ?? ptpMod.default?.print;
      if (typeof printFn !== 'function') {
        throw new Error('pdf-to-printer module could not load print function.');
      }

      await printFn(safePdfPath, {
        printer: matchedPrinter,
        copies,
        side: duplex ? 'duplex' : 'simplex',
      });

      const responseBody = {
        ok: true,
        printerName: matchedPrinter,
        copies,
        duplex,
        printedAt: Date.now(),
      };

      if (idempotencyKey) {
        printedKeys.set(idempotencyKey, responseBody);
        if (printedKeys.size > 200) {
          const oldestKey = printedKeys.keys().next().value;
          if (oldestKey) printedKeys.delete(oldestKey);
        }
      }

      res.json(responseBody);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to spool PDF to printer.',
      });
    } finally {
      if (uploadedPath) {
        try {
          await fs.unlink(ensurePathInsideBase(uploadedPath, SPOOL_DIR));
        } catch {
          // ignore cleanup failure
        }
      }
    }
  });

  app.use((err, _req, res, _next) => {
    if (err instanceof multer.MulterError) {
      res.status(400).json({ error: `Upload error: ${err.message}` });
      return;
    }
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unexpected bridge error.',
    });
  });

  app.listen(PORT, HOST, () => {
    console.log(`PURAVI GRAPHICS Shop Print Bridge listening on http://${HOST}:${PORT}`);
  });
}

void main();
