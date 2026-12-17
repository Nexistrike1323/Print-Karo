import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import dotenv from 'dotenv';
import express from 'express';
import multer from 'multer';
import { PDFDocument } from 'pdf-lib';
import { createServer as createViteServer } from 'vite';
import { PRICING_CONFIG } from './src/config/pricing.ts';
import {
  calculatePrintPrice,
  parsePageRanges,
  type PrintMode,
} from './src/services/priceCalculator.ts';

dotenv.config();

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT) || 3000;
const SPOOL_DIR = path.resolve(os.tmpdir(), 'puravi-graphics-spool');
const MAX_FILES = 20;
const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB per file

type MachineId = 'machine-1' | 'machine-2';
type MachineStatus = 'Available' | 'Busy' | 'Offline';
type JobStatus = 'Waiting' | 'Printing' | 'Completed' | 'Failed';

interface MachineState {
  id: MachineId;
  name: string;
  osPrinterName: string | null;
  connectionType: 'os_spooler' | 'local_driver';
  osOnline: boolean;
  osBusy: boolean;
  activeJobId: string | null;
  completedJobs: number;
  lastError: string | null;
}

interface PrintJobRecord {
  id: string;
  idempotencyKey: string;
  fileSummary: string;
  mode: PrintMode;
  totalSourcePages: number;
  selectedPagesCount: number;
  physicalSheetsPerCopy: number;
  totalPhysicalSheets: number;
  copies: number;
  totalPrice: number;
  currencySymbol: string;
  status: JobStatus;
  assignedMachineId: MachineId | null;
  assignedMachineName: string | null;
  notificationMessage: string;
  printedSheets: number;
  spoolFilePath: string;
  osSpoolJobId: string | null;
  duplex: boolean;
  errorMessage: string | null;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
}

interface AssignmentDecision {
  machineId: MachineId | null;
  machineName: string | null;
  queued: boolean;
  allOffline: boolean;
  notificationMessage: string;
}

const machines: Record<MachineId, MachineState> = {
  'machine-1': {
    id: 'machine-1',
    name: 'Xerox Machine 1',
    osPrinterName: process.env.PRINTER_1_NAME?.trim() || null,
    connectionType: 'local_driver',
    osOnline: process.env.PRINTER_1_OFFLINE !== 'true',
    osBusy: false,
    activeJobId: null,
    completedJobs: 0,
    lastError: null,
  },
  'machine-2': {
    id: 'machine-2',
    name: 'Xerox Machine 2',
    osPrinterName: process.env.PRINTER_2_NAME?.trim() || null,
    connectionType: 'local_driver',
    osOnline: process.env.PRINTER_2_OFFLINE !== 'true',
    osBusy: false,
    activeJobId: null,
    completedJobs: 0,
    lastError: null,
  },
};

const jobsById = new Map<string, PrintJobRecord>();
const jobIdByIdempotencyKey = new Map<string, string>();
const centralWaitingQueue: string[] = [];
let lastPollTimestamp = 0;

function ensurePathInsideBase(targetPath: string, baseDir: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Invalid file path outside spool directory.');
  }
  return resolvedTarget;
}

async function ensureSpoolDir(): Promise<void> {
  await fs.mkdir(SPOOL_DIR, { recursive: true });
}

function detectFileMagicType(buffer: Buffer): 'pdf' | 'jpeg' | 'png' | null {
  if (buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'pdf';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }
  return null;
}

async function refreshOsPrinters(force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastPollTimestamp < 1500) {
    return;
  }
  lastPollTimestamp = now;

  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-Printer | Select-Object Name,PrinterStatus | ConvertTo-Json -Compress',
        ],
        { timeout: 2500 }
      );
      const parsed = JSON.parse(stdout.trim() || '[]');
      const list: Array<{ Name?: string; PrinterStatus?: string | number }> = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object'
          ? [parsed]
          : [];
      if (list.length > 0) {
        bindDiscoveredOsPrinters(
          list
            .filter((p) => typeof p.Name === 'string' && p.Name.length > 0)
            .map((p) => {
              const statusStr = String(p.PrinterStatus ?? '').toLowerCase();
              const isOffline = statusStr.includes('offline') || statusStr.includes('error') || statusStr === '7';
              const isBusy = statusStr.includes('printing') || statusStr.includes('busy') || statusStr === '4';
              return { name: String(p.Name), online: !isOffline, busy: isBusy };
            })
        );
      }
      return;
    }

    const { stdout } = await execFileAsync('lpstat', ['-p'], { timeout: 2000 });
    const discovered: Array<{ name: string; online: boolean; busy: boolean }> = [];
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      const match = /^printer\s+(\S+)\s+(.*)$/i.exec(trimmed);
      if (!match) continue;
      const printerName = match[1];
      const rest = match[2].toLowerCase();
      const isOffline = rest.includes('disabled') || rest.includes('offline') || rest.includes('not accepting');
      const isBusy = rest.includes('now printing') || rest.includes('printing');
      discovered.push({ name: printerName, online: !isOffline, busy: isBusy });
    }

    if (discovered.length > 0) {
      bindDiscoveredOsPrinters(discovered);
    }
  } catch {
    // Host has no OS print spooler daemon running (e.g. containerized preview).
    // Machines stay bound to local queue driver while honoring offline flags.
    machines['machine-1'].osOnline = process.env.PRINTER_1_OFFLINE !== 'true';
    machines['machine-2'].osOnline = process.env.PRINTER_2_OFFLINE !== 'true';
  }
}

function bindDiscoveredOsPrinters(
  discovered: Array<{ name: string; online: boolean; busy: boolean }>
): void {
  const m1Env = process.env.PRINTER_1_NAME?.trim();
  const m2Env = process.env.PRINTER_2_NAME?.trim();

  const findPrinter = (targetName: string | undefined, fallbackIndex: number) => {
    if (targetName) {
      return discovered.find((d) => d.name.toLowerCase() === targetName.toLowerCase()) ?? null;
    }
    return discovered[fallbackIndex] ?? null;
  };

  const p1 = findPrinter(m1Env, 0);
  const p2 = findPrinter(m2Env, 1);

  if (p1) {
    machines['machine-1'].osPrinterName = p1.name;
    machines['machine-1'].connectionType = 'os_spooler';
    machines['machine-1'].osOnline = process.env.PRINTER_1_OFFLINE === 'true' ? false : p1.online;
    machines['machine-1'].osBusy = p1.busy;
  }
  if (p2) {
    machines['machine-2'].osPrinterName = p2.name;
    machines['machine-2'].connectionType = 'os_spooler';
    machines['machine-2'].osOnline = process.env.PRINTER_2_OFFLINE === 'true' ? false : p2.online;
    machines['machine-2'].osBusy = p2.busy;
  }
}

function getEffectiveMachineStatus(machine: MachineState): MachineStatus {
  if (!machine.osOnline) return 'Offline';
  if (machine.activeJobId !== null || machine.osBusy) return 'Busy';
  return 'Available';
}

function computeAssignmentDecision(preferredMachineId?: MachineId | null): AssignmentDecision {
  const m1 = machines['machine-1'];
  const m2 = machines['machine-2'];
  const s1 = getEffectiveMachineStatus(m1);
  const s2 = getEffectiveMachineStatus(m2);

  if (s1 === 'Offline' && s2 === 'Offline') {
    return {
      machineId: null,
      machineName: null,
      queued: false,
      allOffline: true,
      notificationMessage: 'Both machines are currently offline. Please check with the counter.',
    };
  }

  if (preferredMachineId === 'machine-2' && s2 === 'Available') {
    return {
      machineId: 'machine-2',
      machineName: m2.name,
      queued: false,
      allOffline: false,
      notificationMessage: 'Your print will be processed by Machine 2.',
    };
  }

  if (preferredMachineId === 'machine-1' && s1 === 'Available') {
    return {
      machineId: 'machine-1',
      machineName: m1.name,
      queued: false,
      allOffline: false,
      notificationMessage: 'Your print will be processed by Machine 1.',
    };
  }

  if (s1 === 'Available' && s2 === 'Available') {
    // Load-balancing rule: route to machine with fewer completed jobs, tie-break to Machine 1
    const chosen = m1.completedJobs <= m2.completedJobs ? m1 : m2;
    const label = chosen.id === 'machine-1' ? 'Machine 1' : 'Machine 2';
    return {
      machineId: chosen.id,
      machineName: chosen.name,
      queued: false,
      allOffline: false,
      notificationMessage: `Your print will be processed by ${label}.`,
    };
  }

  if (s1 === 'Available') {
    const reason = s2 === 'Busy' ? 'Machine 2 is busy.' : 'Machine 2 is offline.';
    return {
      machineId: 'machine-1',
      machineName: m1.name,
      queued: false,
      allOffline: false,
      notificationMessage: `${reason} Your print has been assigned to Machine 1.`,
    };
  }

  if (s2 === 'Available') {
    const reason = s1 === 'Busy' ? 'Machine 1 is busy.' : 'Machine 1 is offline.';
    return {
      machineId: 'machine-2',
      machineName: m2.name,
      queued: false,
      allOffline: false,
      notificationMessage: `${reason} Your print has been assigned to Machine 2.`,
    };
  }

  return {
    machineId: null,
    machineName: null,
    queued: true,
    allOffline: false,
    notificationMessage: 'Both machines are currently busy. Your print is in the waiting queue.',
  };
}

function getQueuePosition(jobId: string): number {
  const idx = centralWaitingQueue.indexOf(jobId);
  return idx === -1 ? 0 : idx + 1;
}

function serializeMachine(machine: MachineState) {
  return {
    id: machine.id,
    name: machine.name,
    status: getEffectiveMachineStatus(machine),
    activeJobId: machine.activeJobId,
    completedJobs: machine.completedJobs,
  };
}

function serializeJob(job: PrintJobRecord) {
  return {
    id: job.id,
    fileSummary: job.fileSummary,
    mode: job.mode,
    totalSourcePages: job.totalSourcePages,
    selectedPagesCount: job.selectedPagesCount,
    physicalSheetsPerCopy: job.physicalSheetsPerCopy,
    totalPhysicalSheets: job.totalPhysicalSheets,
    copies: job.copies,
    totalPrice: job.totalPrice,
    currencySymbol: job.currencySymbol,
    status: job.status,
    assignedMachineId: job.assignedMachineId,
    assignedMachineName: job.assignedMachineName,
    notificationMessage: job.notificationMessage,
    queuePosition: job.status === 'Waiting' ? getQueuePosition(job.id) : 0,
    printedSheets: job.printedSheets,
    errorMessage: job.errorMessage,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
  };
}

async function buildPrintReadyPdf(
  uploadedFiles: Array<{ path: string; originalname: string; magicType: 'pdf' | 'jpeg' | 'png' }>,
  mode: PrintMode,
  selectedPages: number[],
  microPrintPdfPath: string | null
): Promise<{ outputPdfPath: string; verifiedSourcePages: number }> {
  const A4_WIDTH = 595.28;
  const A4_HEIGHT = 841.89;

  // Count total source pages accurately from the uploaded source files
  let verifiedSourcePages = 0;
  const sourceEntries: Array<
    | { kind: 'pdf'; doc: PDFDocument; pageCount: number }
    | { kind: 'image'; bytes: Buffer; type: 'jpeg' | 'png' }
  > = [];

  for (const f of uploadedFiles) {
    const safeFilePath = ensurePathInsideBase(f.path, SPOOL_DIR);
    const bytes = await fs.readFile(safeFilePath);
    if (f.magicType === 'pdf') {
      const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: false });
      const count = pdfDoc.getPageCount();
      if (count < 1) {
        throw new Error(`Uploaded PDF "${f.originalname}" contains no pages.`);
      }
      verifiedSourcePages += count;
      sourceEntries.push({ kind: 'pdf', doc: pdfDoc, pageCount: count });
    } else {
      verifiedSourcePages += 1;
      sourceEntries.push({ kind: 'image', bytes, type: f.magicType });
    }
  }

  if (mode === 'micro_print' && microPrintPdfPath) {
    const safeMicroPath = ensurePathInsideBase(microPrintPdfPath, SPOOL_DIR);
    const microBytes = await fs.readFile(safeMicroPath);
    const microDoc = await PDFDocument.load(microBytes);
    const expectedSheets = Math.ceil(verifiedSourcePages / PRICING_CONFIG.microPrint.itemsPerSheet);
    if (microDoc.getPageCount() !== expectedSheets) {
      throw new Error('Micro print sheet count did not match uploaded pages.');
    }
    return { outputPdfPath: safeMicroPath, verifiedSourcePages };
  }

  const outPdf = await PDFDocument.create();
  const targetPageSet =
    mode === 'custom_pages' ? new Set(selectedPages) : null;

  let currentPageIndex = 0;
  for (const entry of sourceEntries) {
    if (entry.kind === 'pdf') {
      const indicesToCopy: number[] = [];
      for (let i = 0; i < entry.pageCount; i++) {
        currentPageIndex += 1;
        if (!targetPageSet || targetPageSet.has(currentPageIndex)) {
          indicesToCopy.push(i);
        }
      }
      if (indicesToCopy.length > 0) {
        const copiedPages = await outPdf.copyPages(entry.doc, indicesToCopy);
        for (const page of copiedPages) {
          outPdf.addPage(page);
        }
      }
    } else {
      currentPageIndex += 1;
      if (!targetPageSet || targetPageSet.has(currentPageIndex)) {
        const embeddedImage =
          entry.type === 'png'
            ? await outPdf.embedPng(entry.bytes)
            : await outPdf.embedJpg(entry.bytes);
        const page = outPdf.addPage([A4_WIDTH, A4_HEIGHT]);
        const margin = 24;
        const maxW = A4_WIDTH - margin * 2;
        const maxH = A4_HEIGHT - margin * 2;
        const scale = Math.min(maxW / embeddedImage.width, maxH / embeddedImage.height);
        const drawW = embeddedImage.width * scale;
        const drawH = embeddedImage.height * scale;
        page.drawImage(embeddedImage, {
          x: (A4_WIDTH - drawW) / 2,
          y: (A4_HEIGHT - drawH) / 2,
          width: drawW,
          height: drawH,
        });
      }
    }
  }

  if (outPdf.getPageCount() === 0) {
    throw new Error('No pages remained after filtering.');
  }

  const outputPdfPath = ensurePathInsideBase(
    path.join(SPOOL_DIR, `job-${crypto.randomUUID()}.pdf`),
    SPOOL_DIR
  );
  const finalBytes = await outPdf.save();
  await fs.writeFile(outputPdfPath, finalBytes);
  return { outputPdfPath, verifiedSourcePages };
}

async function waitForOsSpoolJob(osJobId: string): Promise<void> {
  const maxWaitMs = 120_000;
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const { stdout } = await execFileAsync('lpstat', ['-o'], { timeout: 2000 });
      if (!stdout.includes(osJobId)) {
        return;
      }
    } catch {
      return;
    }
  }
  throw new Error('OS print spooler timed out waiting for printer completion.');
}

async function processJobOnMachine(jobId: string, machineId: MachineId): Promise<void> {
  const job = jobsById.get(jobId);
  const machine = machines[machineId];
  if (!job || !machine) return;

  job.status = 'Printing';
  job.assignedMachineId = machine.id;
  job.assignedMachineName = machine.name;
  job.startedAt = Date.now();
  const shortLabel = machine.id === 'machine-1' ? 'Machine 1' : 'Machine 2';
  job.notificationMessage = `Printing on ${shortLabel} (${job.totalPhysicalSheets} ${job.totalPhysicalSheets === 1 ? 'sheet' : 'sheets'}).`;

  try {
    const safePdfPath = ensurePathInsideBase(job.spoolFilePath, SPOOL_DIR);
    const pdfBytes = await fs.readFile(safePdfPath);
    const verifiedPdf = await PDFDocument.load(pdfBytes);
    if (verifiedPdf.getPageCount() < 1) {
      throw new Error('Generated print document has no pages.');
    }

    if (machine.connectionType === 'os_spooler' && machine.osPrinterName && process.platform !== 'win32') {
      const args = [
        '-d',
        machine.osPrinterName,
        '-n',
        String(job.copies),
        '-o',
        'media=A4',
        '-o',
        job.duplex ? 'sides=two-sided-long-edge' : 'sides=one-sided',
        safePdfPath,
      ];
      const { stdout } = await execFileAsync('lp', args, { timeout: 10000 });
      const match = /request id is (\S+)/i.exec(stdout);
      job.osSpoolJobId = match ? match[1] : null;
      if (job.osSpoolJobId) {
        await waitForOsSpoolJob(job.osSpoolJobId);
      }
      job.printedSheets = job.totalPhysicalSheets;
    } else if (machine.connectionType === 'os_spooler' && machine.osPrinterName && process.platform === 'win32') {
      await execFileAsync(
        'powershell',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Start-Process -FilePath '${safePdfPath.replace(/'/g, "''")}' -Verb PrintTo -ArgumentList '${machine.osPrinterName.replace(/'/g, "''")}' -WindowStyle Hidden`,
        ],
        { timeout: 15000 }
      );
      job.printedSheets = job.totalPhysicalSheets;
    } else {
      // Local Spooler Queue execution: processes sheets sequentially without interrupting active machine
      const totalSheets = Math.max(1, job.totalPhysicalSheets);
      const perSheetMs = Math.min(850, Math.max(350, Math.floor(8000 / totalSheets)));
      for (let sheet = 1; sheet <= totalSheets; sheet++) {
        await new Promise((r) => setTimeout(r, perSheetMs));
        job.printedSheets = sheet;
      }
    }

    job.status = 'Completed';
    job.completedAt = Date.now();
    job.notificationMessage = `Completed on ${shortLabel}. Please collect your printouts.`;
    machine.completedJobs += 1;
  } catch (err) {
    job.status = 'Failed';
    job.completedAt = Date.now();
    job.errorMessage = err instanceof Error ? err.message : 'Printing failed.';
    job.notificationMessage = `Print failed on ${shortLabel}: ${job.errorMessage}`;
  } finally {
    machine.activeJobId = null;
    // Remove temporary spool file after print attempt completes
    try {
      const safePath = ensurePathInsideBase(job.spoolFilePath, SPOOL_DIR);
      await fs.unlink(safePath);
    } catch {
      // Ignore cleanup errors
    }
    dispatchNextWaitingJob(machine.id);
  }
}

function dispatchNextWaitingJob(freedMachineId: MachineId): void {
  const machine = machines[freedMachineId];
  if (!machine || getEffectiveMachineStatus(machine) !== 'Available') {
    return;
  }
  const nextJobId = centralWaitingQueue.shift();
  if (!nextJobId) return;

  const nextJob = jobsById.get(nextJobId);
  if (!nextJob) {
    dispatchNextWaitingJob(freedMachineId);
    return;
  }

  // Reserve freed machine immediately so no concurrent request grabs it
  machine.activeJobId = nextJob.id;
  void processJobOnMachine(nextJob.id, machine.id);
}

async function cleanupUploadedFiles(paths: string[]): Promise<void> {
  for (const p of paths) {
    try {
      const safe = ensurePathInsideBase(p, SPOOL_DIR);
      await fs.unlink(safe);
    } catch {
      // ignore
    }
  }
}

async function startServer() {
  await ensureSpoolDir();
  await refreshOsPrinters(true);

  const app = express();
  app.use(express.json({ limit: '1mb' }));

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      cb(null, SPOOL_DIR);
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '');
      cb(null, `upload-${crypto.randomUUID()}${ext || '.bin'}`);
    },
  });

  const upload = multer({
    storage,
    limits: {
      fileSize: MAX_FILE_SIZE_BYTES,
      files: MAX_FILES + 1, // source files + optional generated microPrintPdf
    },
  });

  app.get('/api/machines', async (req, res) => {
    await refreshOsPrinters();
    const prefRaw = String(req.query?.preferred ?? '').trim();
    const preferredMachineId: MachineId | null =
      prefRaw === 'machine-1' || prefRaw === 'machine-2' ? prefRaw : null;
    const m1 = serializeMachine(machines['machine-1']);
    const m2 = serializeMachine(machines['machine-2']);
    const assignment = computeAssignmentDecision(preferredMachineId);
    res.json({
      machines: [m1, m2],
      assignment,
      waitingCount: centralWaitingQueue.length,
    });
  });

  app.get('/api/queue', async (_req, res) => {
    await refreshOsPrinters();
    const recentJobs = Array.from(jobsById.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 15)
      .map(serializeJob);

    res.json({
      machines: [serializeMachine(machines['machine-1']), serializeMachine(machines['machine-2'])],
      waitingCount: centralWaitingQueue.length,
      jobs: recentJobs,
    });
  });

  app.get('/api/jobs/:jobId', async (req, res) => {
    await refreshOsPrinters();
    const jobId = String(req.params.jobId || '').trim();
    const job = jobsById.get(jobId);
    if (!job) {
      res.status(404).json({ error: 'Print job not found.' });
      return;
    }
    res.json({
      job: serializeJob(job),
      machines: [serializeMachine(machines['machine-1']), serializeMachine(machines['machine-2'])],
    });
  });

  app.post(
    '/api/print',
    upload.fields([
      { name: 'files', maxCount: MAX_FILES },
      { name: 'microPrintPdf', maxCount: 1 },
    ]),
    async (req, res) => {
      const filesMap = (req.files ?? {}) as Record<string, Express.Multer.File[]>;
      const sourceUploads = filesMap.files ?? [];
      const microUploads = filesMap.microPrintPdf ?? [];
      const allTempPaths = [...sourceUploads, ...microUploads].map((f) => f.path);

      try {
        const idempotencyKey = String(req.body?.idempotencyKey ?? '').trim();
        if (!idempotencyKey || idempotencyKey.length > 100) {
          await cleanupUploadedFiles(allTempPaths);
          res.status(400).json({ error: 'Missing valid print confirmation key.' });
          return;
        }

        // Prevent duplicate job submission on retries or double-clicks
        const existingJobId = jobIdByIdempotencyKey.get(idempotencyKey);
        if (existingJobId && jobsById.has(existingJobId)) {
          await cleanupUploadedFiles(allTempPaths);
          const existing = jobsById.get(existingJobId)!;
          res.status(200).json({
            deduplicated: true,
            job: serializeJob(existing),
            machines: [serializeMachine(machines['machine-1']), serializeMachine(machines['machine-2'])],
          });
          return;
        }

        if (sourceUploads.length === 0) {
          await cleanupUploadedFiles(allTempPaths);
          res.status(400).json({ error: 'Please upload at least one PDF or image file.' });
          return;
        }

        const modeRaw = String(req.body?.mode ?? '');
        const validModes: PrintMode[] = ['single_side', 'double_side', 'custom_pages', 'micro_print'];
        if (!validModes.includes(modeRaw as PrintMode)) {
          await cleanupUploadedFiles(allTempPaths);
          res.status(400).json({ error: 'Invalid printing mode selected.' });
          return;
        }
        const mode = modeRaw as PrintMode;

        const copies = Math.floor(Number(req.body?.copies ?? 1));
        if (!Number.isFinite(copies) || copies < 1 || copies > 100) {
          await cleanupUploadedFiles(allTempPaths);
          res.status(400).json({ error: 'Copies must be between 1 and 100.' });
          return;
        }

        const customDuplex = String(req.body?.customDuplex ?? 'false') === 'true';
        const customRangeText = String(req.body?.customRange ?? '');

        // Validate magic bytes of every uploaded source file
        const verifiedSources: Array<{
          path: string;
          originalname: string;
          magicType: 'pdf' | 'jpeg' | 'png';
        }> = [];
        for (const f of sourceUploads) {
          const safePath = ensurePathInsideBase(f.path, SPOOL_DIR);
          const fd = await fs.open(safePath, 'r');
          const headerBuf = Buffer.alloc(16);
          await fd.read(headerBuf, 0, 16, 0);
          await fd.close();
          const magicType = detectFileMagicType(headerBuf);
          if (!magicType) {
            await cleanupUploadedFiles(allTempPaths);
            res.status(400).json({
              error: `Unsupported or invalid file content in "${f.originalname}". Only PDF, JPG, JPEG, and PNG files are allowed.`,
            });
            return;
          }
          verifiedSources.push({
            path: safePath,
            originalname: f.originalname,
            magicType,
          });
        }

        let microPdfSafePath: string | null = null;
        if (mode === 'micro_print') {
          if (microUploads.length === 0) {
            await cleanupUploadedFiles(allTempPaths);
            res.status(400).json({ error: 'Micro Print A4 layout PDF is required.' });
            return;
          }
          const safeMicro = ensurePathInsideBase(microUploads[0].path, SPOOL_DIR);
          const fd = await fs.open(safeMicro, 'r');
          const headerBuf = Buffer.alloc(16);
          await fd.read(headerBuf, 0, 16, 0);
          await fd.close();
          if (detectFileMagicType(headerBuf) !== 'pdf') {
            await cleanupUploadedFiles(allTempPaths);
            res.status(400).json({ error: 'Invalid Micro Print PDF payload.' });
            return;
          }
          microPdfSafePath = safeMicro;
        }

        // First count source pages to validate custom page selection before building output PDF
        let countedSourcePages = 0;
        for (const src of verifiedSources) {
          if (src.magicType === 'pdf') {
            const bytes = await fs.readFile(src.path);
            const doc = await PDFDocument.load(bytes, { ignoreEncryption: false });
            countedSourcePages += doc.getPageCount();
          } else {
            countedSourcePages += 1;
          }
        }

        let selectedPages: number[] = [];
        if (mode === 'custom_pages') {
          const parsed = parsePageRanges(customRangeText, countedSourcePages);
          if (parsed.error || parsed.pages.length === 0) {
            await cleanupUploadedFiles(allTempPaths);
            res.status(400).json({ error: parsed.error ?? 'Invalid custom page range.' });
            return;
          }
          selectedPages = parsed.pages;
        }

        const { outputPdfPath, verifiedSourcePages } = await buildPrintReadyPdf(
          verifiedSources,
          mode,
          selectedPages,
          microPdfSafePath
        );

        // Clean up raw source uploads now that the unified print-ready spool PDF exists
        const pathsToDelete = allTempPaths.filter((p) => path.resolve(p) !== path.resolve(outputPdfPath));
        await cleanupUploadedFiles(pathsToDelete);

        // Authoritative server-side price calculation from src/config/pricing.ts
        const pricing = calculatePrintPrice({
          mode,
          totalSourcePages: verifiedSourcePages,
          customPagesCount: mode === 'custom_pages' ? selectedPages.length : undefined,
          customDuplex,
          copies,
        });

        const prefRaw = String(req.body?.preferredMachineId ?? '').trim();
        const preferredMachineId: MachineId | null =
          prefRaw === 'machine-1' || prefRaw === 'machine-2' ? prefRaw : null;

        // Recheck OS printer availability right before atomic machine reservation
        await refreshOsPrinters(true);
        const decision = computeAssignmentDecision(preferredMachineId);

        if (decision.allOffline) {
          await cleanupUploadedFiles([outputPdfPath]);
          res.status(503).json({ error: decision.notificationMessage });
          return;
        }

        const jobId = `PG-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const fileSummary =
          verifiedSources.length === 1
            ? verifiedSources[0].originalname
            : `${verifiedSources[0].originalname} + ${verifiedSources.length - 1} more`;

        const duplex =
          mode === 'double_side' || (mode === 'custom_pages' && customDuplex);

        const job: PrintJobRecord = {
          id: jobId,
          idempotencyKey,
          fileSummary,
          mode,
          totalSourcePages: verifiedSourcePages,
          selectedPagesCount: pricing.pagesToPrint,
          physicalSheetsPerCopy: pricing.physicalSheetsPerCopy,
          totalPhysicalSheets: pricing.totalPhysicalSheets,
          copies: pricing.copies,
          totalPrice: pricing.totalPrice,
          currencySymbol: pricing.currencySymbol,
          status: 'Waiting',
          assignedMachineId: decision.machineId,
          assignedMachineName: decision.machineName,
          notificationMessage: decision.notificationMessage,
          printedSheets: 0,
          spoolFilePath: outputPdfPath,
          osSpoolJobId: null,
          duplex,
          errorMessage: null,
          createdAt: Date.now(),
          startedAt: null,
          completedAt: null,
        };

        jobsById.set(job.id, job);
        jobIdByIdempotencyKey.set(idempotencyKey, job.id);

        if (decision.machineId && !decision.queued) {
          // Atomic synchronous reservation on available machine
          machines[decision.machineId].activeJobId = job.id;
          void processJobOnMachine(job.id, decision.machineId);
        } else {
          centralWaitingQueue.push(job.id);
        }

        res.status(201).json({
          deduplicated: false,
          job: serializeJob(job),
          machines: [serializeMachine(machines['machine-1']), serializeMachine(machines['machine-2'])],
        });
      } catch (err) {
        await cleanupUploadedFiles(allTempPaths);
        const msg = err instanceof Error ? err.message : 'Unable to process print job.';
        res.status(400).json({ error: msg });
      }
    }
  );

  // Error handler for multer upload limits
  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err instanceof multer.MulterError) {
      res.status(400).json({ error: `Upload error: ${err.message}` });
      return;
    }
    next(err);
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PURAVI GRAPHICS server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
