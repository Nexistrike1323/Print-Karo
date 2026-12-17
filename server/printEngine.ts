import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { PDFDocument } from 'pdf-lib';
import { PRICING_CONFIG } from '../src/config/pricing.ts';
import {
  calculatePrintPrice,
  parsePageRanges,
  type PrintMode,
} from '../src/services/priceCalculator.ts';

const SPOOL_DIR = path.resolve(os.tmpdir(), 'puravi-graphics-spool');
const MAX_FILES = 20;
const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024;

export type MachineId = 'machine-1';
export type MachineStatus = 'Available' | 'Busy' | 'Offline';
export type JobStatus = 'Waiting' | 'Printing' | 'Completed' | 'Failed';

interface MachineState {
  id: MachineId;
  name: string;
  activeJobId: string | null;
  completedJobs: number;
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
  perSheetMs: number;
  spoolFilePath: string;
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

interface SharedEngineStore {
  machine: MachineState;
  jobsById: Map<string, PrintJobRecord>;
  jobIdByIdempotencyKey: Map<string, string>;
  centralWaitingQueue: string[];
}

const globalStoreHost = globalThis as unknown as {
  __puraviStandaloneStore?: SharedEngineStore;
};

function getStore(): SharedEngineStore {
  if (!globalStoreHost.__puraviStandaloneStore) {
    globalStoreHost.__puraviStandaloneStore = {
      machine: {
        id: 'machine-1',
        name: 'Wi-Fi Xerox Machine',
        activeJobId: null,
        completedJobs: 0,
      },
      jobsById: new Map(),
      jobIdByIdempotencyKey: new Map(),
      centralWaitingQueue: [],
    };
  }
  return globalStoreHost.__puraviStandaloneStore;
}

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

function getEffectiveMachineStatus(machine: MachineState): MachineStatus {
  if (machine.activeJobId !== null) return 'Busy';
  return 'Available';
}

function computeAssignmentDecision(): AssignmentDecision {
  const { machine } = getStore();
  const status = getEffectiveMachineStatus(machine);

  if (status === 'Available') {
    return {
      machineId: machine.id,
      machineName: machine.name,
      queued: false,
      allOffline: false,
      notificationMessage: 'Your print will be processed by the Wi-Fi Xerox Machine.',
    };
  }

  return {
    machineId: null,
    machineName: null,
    queued: true,
    allOffline: false,
    notificationMessage: 'Wi-Fi Xerox Machine is currently busy. Your print is in the waiting queue.',
  };
}

function getQueuePosition(jobId: string): number {
  const { centralWaitingQueue } = getStore();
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

function startJobProcessing(
  job: PrintJobRecord,
  machine: MachineState,
  startTime = Date.now()
): void {
  job.status = 'Printing';
  job.assignedMachineId = machine.id;
  job.assignedMachineName = machine.name;
  job.startedAt = startTime;
  job.notificationMessage = `Printing on Wi-Fi Xerox Machine (${job.totalPhysicalSheets} ${job.totalPhysicalSheets === 1 ? 'sheet' : 'sheets'}).`;
}

async function advanceQueueState(): Promise<void> {
  const { machine, jobsById, centralWaitingQueue } = getStore();
  const now = Date.now();
  let changed = true;

  while (changed) {
    changed = false;

    if (!machine.activeJobId) {
      continue;
    }

    const job = jobsById.get(machine.activeJobId);
    if (!job) {
      machine.activeJobId = null;
      changed = true;
      continue;
    }

    if (job.status === 'Printing' && job.startedAt !== null) {
      const totalSheets = Math.max(1, job.totalPhysicalSheets);
      const elapsed = Math.max(0, now - job.startedAt);
      const doneSheets = Math.min(totalSheets, Math.floor(elapsed / job.perSheetMs));
      if (doneSheets > job.printedSheets) {
        job.printedSheets = doneSheets;
      }

      if (doneSheets >= totalSheets) {
        const finishTime = job.startedAt + totalSheets * job.perSheetMs;
        job.status = 'Completed';
        job.completedAt = Math.min(now, finishTime);
        job.notificationMessage = 'Ready on Wi-Fi Xerox Machine. Tap "Print on Wi-Fi Printer" below to send directly from your device.';
        machine.completedJobs += 1;
        machine.activeJobId = null;

        try {
          const safePath = ensurePathInsideBase(job.spoolFilePath, SPOOL_DIR);
          await fs.unlink(safePath);
        } catch {
          // ignore
        }

        while (centralWaitingQueue.length > 0) {
          const nextJobId = centralWaitingQueue.shift()!;
          const nextJob = jobsById.get(nextJobId);
          if (!nextJob) continue;
          machine.activeJobId = nextJob.id;
          startJobProcessing(nextJob, machine, finishTime);
          changed = true;
          break;
        }
      }
    }
  }
}

async function verifyAndAssemblePdf(
  uploadedFiles: Array<{ path: string; originalname: string; magicType: 'pdf' | 'jpeg' | 'png' }>,
  mode: PrintMode,
  selectedPages: number[],
  microPrintPdfPath: string | null
): Promise<{ outputPdfPath: string; verifiedSourcePages: number }> {
  const A4_WIDTH = 595.28;
  const A4_HEIGHT = 841.89;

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
  const targetPageSet = mode === 'custom_pages' ? new Set(selectedPages) : null;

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

export function createPrintApiRouter(): express.Router {
  const router = express.Router();

  const storage = multer.diskStorage({
    destination: async (_req, _file, cb) => {
      try {
        await ensureSpoolDir();
        cb(null, SPOOL_DIR);
      } catch (err) {
        cb(err as Error, SPOOL_DIR);
      }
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
      files: MAX_FILES + 1,
    },
  });

  router.get('/machines', async (_req, res) => {
    await ensureSpoolDir();
    await advanceQueueState();

    const { machine, centralWaitingQueue } = getStore();

    res.json({
      machines: [serializeMachine(machine)],
      assignment: computeAssignmentDecision(),
      waitingCount: centralWaitingQueue.length,
    });
  });

  router.get('/queue', async (_req, res) => {
    await ensureSpoolDir();
    await advanceQueueState();

    const { machine, jobsById, centralWaitingQueue } = getStore();
    const recentJobs = Array.from(jobsById.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 15)
      .map(serializeJob);

    res.json({
      machines: [serializeMachine(machine)],
      waitingCount: centralWaitingQueue.length,
      jobs: recentJobs,
    });
  });

  router.get('/jobs/:jobId', async (req, res) => {
    await ensureSpoolDir();
    await advanceQueueState();

    const { machine, jobsById } = getStore();
    const jobId = String(req.params.jobId || '').trim();
    const job = jobsById.get(jobId);
    if (!job) {
      res.status(404).json({ error: 'Print job not found.' });
      return;
    }

    res.json({
      job: serializeJob(job),
      machines: [serializeMachine(machine)],
    });
  });

  router.post(
    '/print',
    upload.fields([
      { name: 'files', maxCount: MAX_FILES },
      { name: 'microPrintPdf', maxCount: 1 },
    ]),
    async (req, res) => {
      await ensureSpoolDir();
      await advanceQueueState();

      const { machine, jobsById, jobIdByIdempotencyKey, centralWaitingQueue } = getStore();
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

        const existingJobId = jobIdByIdempotencyKey.get(idempotencyKey);
        if (existingJobId && jobsById.has(existingJobId)) {
          await cleanupUploadedFiles(allTempPaths);
          const existing = jobsById.get(existingJobId)!;
          res.status(200).json({
            deduplicated: true,
            job: serializeJob(existing),
            machines: [serializeMachine(machine)],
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

        const { outputPdfPath, verifiedSourcePages } = await verifyAndAssemblePdf(
          verifiedSources,
          mode,
          selectedPages,
          microPdfSafePath
        );

        const pathsToDelete = allTempPaths.filter(
          (p) => path.resolve(p) !== path.resolve(outputPdfPath)
        );
        await cleanupUploadedFiles(pathsToDelete);

        const pricing = calculatePrintPrice({
          mode,
          totalSourcePages: verifiedSourcePages,
          customPagesCount: mode === 'custom_pages' ? selectedPages.length : undefined,
          customDuplex,
          copies,
        });

        const decision = computeAssignmentDecision();
        const totalSheets = Math.max(1, pricing.totalPhysicalSheets);
        const perSheetMs = Math.min(700, Math.max(250, Math.floor(4500 / totalSheets)));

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
          perSheetMs,
          spoolFilePath: outputPdfPath,
          duplex,
          errorMessage: null,
          createdAt: Date.now(),
          startedAt: null,
          completedAt: null,
        };

        jobsById.set(job.id, job);
        jobIdByIdempotencyKey.set(idempotencyKey, job.id);

        if (decision.machineId && !decision.queued) {
          machine.activeJobId = job.id;
          startJobProcessing(job, machine);
        } else {
          centralWaitingQueue.push(job.id);
        }

        res.status(201).json({
          deduplicated: false,
          job: serializeJob(job),
          machines: [serializeMachine(machine)],
        });
      } catch (err) {
        await cleanupUploadedFiles(allTempPaths);
        const msg = err instanceof Error ? err.message : 'Unable to process print job.';
        res.status(400).json({ error: msg });
      }
    }
  );

  router.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err instanceof multer.MulterError) {
      res.status(400).json({ error: `Upload error: ${err.message}` });
      return;
    }
    next(err);
  });

  return router;
}
