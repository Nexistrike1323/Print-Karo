import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import multer from 'multer';
import { PDFDocument } from 'pdf-lib';
import { PRICING_CONFIG } from '../src/config/pricing.ts';
import {
  calculatePrintPrice,
  parsePageRanges,
  type PrintMode,
} from '../src/services/priceCalculator.ts';
import { probeIppPrinter, sendPdfViaIpp } from './ippClient.ts';

const execFileAsync = promisify(execFile);

const SPOOL_DIR = path.resolve(os.tmpdir(), 'puravi-graphics-spool');
const MAX_FILES = 20;
const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024;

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

export type MachineId = 'machine-1';
export type MachineStatus = 'Available' | 'Busy' | 'Offline';
export type JobStatus = 'Waiting' | 'Printing' | 'Completed' | 'Failed';
export type PrinterConnectionMode = 'bridge' | 'ipp' | 'local' | 'standalone';

interface MachineState {
  id: MachineId;
  name: string;
  activeJobId: string | null;
  completedJobs: number;
}

interface PrinterProbeSnapshot {
  connectionMode: PrinterConnectionMode;
  directPrintSupported: boolean;
  printerName: string;
  hardwareStatus: MachineStatus;
  statusDetail: string;
  checkedAt: number;
}

interface PrintJobRecord {
  id: string;
  idempotencyKey: string;
  fileSummary: string;
  mode: PrintMode;
  connectionMode: PrinterConnectionMode;
  directPrintSupported: boolean;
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
  connectionMode: PrinterConnectionMode;
  directPrintSupported: boolean;
  notificationMessage: string;
}

interface SharedEngineStore {
  machine: MachineState;
  jobsById: Map<string, PrintJobRecord>;
  jobIdByIdempotencyKey: Map<string, string>;
  centralWaitingQueue: string[];
  lastProbe: PrinterProbeSnapshot | null;
}

const globalStoreHost = globalThis as unknown as {
  __puraviStandaloneStore?: SharedEngineStore;
};

function getStore(): SharedEngineStore {
  if (!globalStoreHost.__puraviStandaloneStore) {
    globalStoreHost.__puraviStandaloneStore = {
      machine: {
        id: 'machine-1',
        name: 'Device Wi-Fi Print',
        activeJobId: null,
        completedJobs: 0,
      },
      jobsById: new Map(),
      jobIdByIdempotencyKey: new Map(),
      centralWaitingQueue: [],
      lastProbe: null,
    };
  }
  return globalStoreHost.__puraviStandaloneStore;
}

function getBridgeConfig(): { url: string; secret: string } | null {
  const rawUrl = String(process.env.SHOP_PRINT_BRIDGE_URL || '').trim();
  const secret = String(process.env.SHOP_PRINT_SECRET || '').trim();
  if (!rawUrl || !secret) return null;

  const normalizedInput = /^[a-z]+:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  try {
    const parsed = new URL(normalizedInput);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return {
      url: parsed.toString().replace(/\/+$/, ''),
      secret,
    };
  } catch {
    return null;
  }
}

function getIppConfig(): { url: string; displayName: string } | null {
  const rawUrl = String(process.env.DIRECT_IPP_PRINTER_URL || '').trim();
  if (!rawUrl) return null;

  try {
    const parsed = new URL(rawUrl);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:' && proto !== 'ipp:' && proto !== 'ipps:') {
      return null;
    }
    return {
      url: rawUrl,
      displayName: String(process.env.DIRECT_PRINTER_NAME || '').trim() || 'iR-ADV 4535',
    };
  } catch {
    return null;
  }
}

function isLocalWindowsPrinterEnabled(): boolean {
  return (
    process.platform === 'win32' &&
    String(process.env.LOCAL_PRINTER_ENABLED || '').trim().toLowerCase() === 'true'
  );
}

function mapWin32Status(printerStatus: unknown, workOffline: unknown): MachineStatus {
  if (workOffline) return 'Offline';
  const code = Number(printerStatus);
  if (code === 4 || code === 5) return 'Busy';
  if (code === 1 || code === 6 || code === 7) return 'Offline';
  return 'Available';
}

async function discoverLocalWindowsPrinter(): Promise<{
  printerName: string | null;
  status: MachineStatus;
}> {
  const preferred = String(process.env.DIRECT_PRINTER_NAME || process.env.PRINTER_NAME || '').trim();
  const psScript =
    'Get-CimInstance Win32_Printer | Select-Object Name, Default, PrinterStatus, WorkOffline | ConvertTo-Json -Compress';

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { windowsHide: true, timeout: 5000 }
  );

  const rawText = String(stdout || '').trim();
  if (!rawText) return { printerName: null, status: 'Offline' };

  const parsed = JSON.parse(rawText) as
    | { Name?: string; Default?: boolean; PrinterStatus?: number; WorkOffline?: boolean }
    | Array<{ Name?: string; Default?: boolean; PrinterStatus?: number; WorkOffline?: boolean }>;
  const rows = Array.isArray(parsed) ? parsed : [parsed];

  const physical = rows
    .filter((row) => row && typeof row.Name === 'string')
    .filter((row) => !VIRTUAL_PRINTER_PATTERNS.some((rx) => rx.test(row.Name!)))
    .map((row) => ({
      name: row.Name!.trim(),
      isDefault: Boolean(row.Default),
      status: mapWin32Status(row.PrinterStatus, row.WorkOffline),
    }));

  if (physical.length === 0) return { printerName: null, status: 'Offline' };

  let selected = null;
  if (preferred) {
    selected =
      physical.find((p) => p.name.toLowerCase() === preferred.toLowerCase()) ||
      physical.find((p) => p.name.toLowerCase().includes(preferred.toLowerCase())) ||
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
  };
}

async function probeActivePrinter(forceFresh = false): Promise<PrinterProbeSnapshot> {
  const store = getStore();
  const now = Date.now();
  if (!forceFresh && store.lastProbe && now - store.lastProbe.checkedAt < 2500) {
    return store.lastProbe;
  }

  const displayOverride = String(process.env.DIRECT_PRINTER_NAME || '').trim();
  const bridge = getBridgeConfig();
  if (bridge) {
    try {
      const resp = await fetch(`${bridge.url}/health`, {
        headers: { 'x-print-secret': bridge.secret },
        signal: AbortSignal.timeout(4500),
      });

      if (!resp.ok) {
        const snapshot: PrinterProbeSnapshot = {
          connectionMode: 'bridge',
          directPrintSupported: true,
          printerName: displayOverride || 'iR-ADV 4535',
          hardwareStatus: 'Offline',
          statusDetail:
            resp.status === 401
              ? 'Shop print bridge secret mismatch. Check Vercel environment settings.'
              : `Shop print bridge returned status ${resp.status}.`,
          checkedAt: now,
        };
        store.lastProbe = snapshot;
        store.machine.name = snapshot.printerName;
        return snapshot;
      }

      const data = (await resp.json()) as {
        ok?: boolean;
        printerName?: string;
        status?: MachineStatus;
        message?: string;
      };

      const printerName = displayOverride || data.printerName || 'iR-ADV 4535';
      const hardwareStatus: MachineStatus =
        data.status === 'Available' || data.status === 'Busy' || data.status === 'Offline'
          ? data.status
          : data.ok
            ? 'Available'
            : 'Offline';

      const snapshot: PrinterProbeSnapshot = {
        connectionMode: 'bridge',
        directPrintSupported: true,
        printerName,
        hardwareStatus,
        statusDetail:
          data.message ||
          (hardwareStatus === 'Offline'
            ? `${printerName} is offline or powered off.`
            : `${printerName} is connected and ready.`),
        checkedAt: now,
      };
      store.lastProbe = snapshot;
      store.machine.name = snapshot.printerName;
      return snapshot;
    } catch {
      const fallbackName = displayOverride || 'iR-ADV 4535';
      const snapshot: PrinterProbeSnapshot = {
        connectionMode: 'bridge',
        directPrintSupported: true,
        printerName: fallbackName,
        hardwareStatus: 'Offline',
        statusDetail: `${fallbackName} bridge is offline. Ensure the shop computer & printer are turned on.`,
        checkedAt: now,
      };
      store.lastProbe = snapshot;
      store.machine.name = snapshot.printerName;
      return snapshot;
    }
  }

  const ipp = getIppConfig();
  if (ipp) {
    const result = await probeIppPrinter(ipp.url, ipp.displayName);
    const snapshot: PrinterProbeSnapshot = {
      connectionMode: 'ipp',
      directPrintSupported: true,
      printerName: displayOverride || result.printerName,
      hardwareStatus: result.status,
      statusDetail: result.message,
      checkedAt: now,
    };
    store.lastProbe = snapshot;
    store.machine.name = snapshot.printerName;
    return snapshot;
  }

  if (isLocalWindowsPrinterEnabled()) {
    try {
      const local = await discoverLocalWindowsPrinter();
      const printerName = displayOverride || local.printerName || 'iR-ADV 4535';
      const hardwareStatus: MachineStatus = local.printerName ? local.status : 'Offline';
      const snapshot: PrinterProbeSnapshot = {
        connectionMode: 'local',
        directPrintSupported: true,
        printerName,
        hardwareStatus,
        statusDetail:
          hardwareStatus === 'Offline'
            ? `${printerName} is offline or disconnected.`
            : `${printerName} is connected on this computer.`,
        checkedAt: now,
      };
      store.lastProbe = snapshot;
      store.machine.name = snapshot.printerName;
      return snapshot;
    } catch {
      const snapshot: PrinterProbeSnapshot = {
        connectionMode: 'local',
        directPrintSupported: true,
        printerName: displayOverride || 'iR-ADV 4535',
        hardwareStatus: 'Offline',
        statusDetail: 'Unable to detect local Windows printer.',
        checkedAt: now,
      };
      store.lastProbe = snapshot;
      store.machine.name = snapshot.printerName;
      return snapshot;
    }
  }

  const snapshot: PrinterProbeSnapshot = {
    connectionMode: 'standalone',
    directPrintSupported: false,
    printerName: 'Device Wi-Fi Print',
    hardwareStatus: 'Available',
    statusDetail:
      'Your A4 print file is prepared here. Tap "Print on Wi-Fi Printer" or download the PDF to print on the shop Wi-Fi printer.',
    checkedAt: now,
  };
  store.lastProbe = snapshot;
  store.machine.name = snapshot.printerName;
  return snapshot;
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

function getEffectiveMachineStatus(
  machine: MachineState,
  probe: PrinterProbeSnapshot
): MachineStatus {
  if (probe.hardwareStatus === 'Offline') return 'Offline';
  if (machine.activeJobId !== null || probe.hardwareStatus === 'Busy') return 'Busy';
  return 'Available';
}

function computeAssignmentDecision(probe: PrinterProbeSnapshot): AssignmentDecision {
  const { machine } = getStore();
  const status = getEffectiveMachineStatus(machine, probe);

  if (status === 'Offline') {
    return {
      machineId: null,
      machineName: probe.printerName,
      queued: false,
      allOffline: true,
      connectionMode: probe.connectionMode,
      directPrintSupported: probe.directPrintSupported,
      notificationMessage: probe.statusDetail,
    };
  }

  if (status === 'Available') {
    return {
      machineId: machine.id,
      machineName: probe.printerName,
      queued: false,
      allOffline: false,
      connectionMode: probe.connectionMode,
      directPrintSupported: probe.directPrintSupported,
      notificationMessage: probe.directPrintSupported
        ? `Connected to ${probe.printerName}. Confirming will send your sheets directly to the printer.`
        : probe.statusDetail,
    };
  }

  return {
    machineId: null,
    machineName: probe.printerName,
    queued: true,
    allOffline: false,
    connectionMode: probe.connectionMode,
    directPrintSupported: probe.directPrintSupported,
    notificationMessage: `${probe.printerName} is currently busy. Your print is in the waiting queue.`,
  };
}

function getQueuePosition(jobId: string): number {
  const { centralWaitingQueue } = getStore();
  const idx = centralWaitingQueue.indexOf(jobId);
  return idx === -1 ? 0 : idx + 1;
}

function serializeMachine(machine: MachineState, probe: PrinterProbeSnapshot) {
  return {
    id: machine.id,
    name: probe.printerName,
    status: getEffectiveMachineStatus(machine, probe),
    activeJobId: machine.activeJobId,
    completedJobs: machine.completedJobs,
    connectionMode: probe.connectionMode,
    directPrintSupported: probe.directPrintSupported,
  };
}

function serializeJob(job: PrintJobRecord) {
  return {
    id: job.id,
    fileSummary: job.fileSummary,
    mode: job.mode,
    connectionMode: job.connectionMode,
    directPrintSupported: job.directPrintSupported,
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

async function dispatchPdfToHardware(
  probe: PrinterProbeSnapshot,
  pdfPath: string,
  options: { copies: number; duplex: boolean; idempotencyKey: string; jobName: string }
): Promise<void> {
  const safePath = ensurePathInsideBase(pdfPath, SPOOL_DIR);

  if (probe.connectionMode === 'bridge') {
    const bridge = getBridgeConfig();
    if (!bridge) {
      throw new Error('Shop print bridge is not configured.');
    }

    const pdfBytes = await fs.readFile(safePath);
    const formData = new FormData();
    formData.append(
      'file',
      new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }),
      'print-job.pdf'
    );
    formData.append('copies', String(options.copies));
    formData.append('duplex', String(options.duplex));
    formData.append('printerName', probe.printerName);
    formData.append('idempotencyKey', options.idempotencyKey);

    const resp = await fetch(`${bridge.url}/print`, {
      method: 'POST',
      headers: {
        'x-print-secret': bridge.secret,
      },
      body: formData,
      signal: AbortSignal.timeout(25000),
    });

    if (!resp.ok) {
      const errBody = (await resp.json().catch(() => ({}))) as { error?: string };
      throw new Error(errBody.error || `Shop print bridge failed with HTTP ${resp.status}.`);
    }
    return;
  }

  if (probe.connectionMode === 'ipp') {
    const ipp = getIppConfig();
    if (!ipp) {
      throw new Error('Direct IPP printer URL is not configured.');
    }

    const pdfBytes = await fs.readFile(safePath);
    const result = await sendPdfViaIpp(ipp.url, pdfBytes, {
      copies: options.copies,
      duplex: options.duplex,
      jobName: options.jobName,
      printerDisplayName: probe.printerName,
    });
    if (!result.accepted) {
      throw new Error(result.message);
    }
    return;
  }

  if (probe.connectionMode === 'local') {
    const localModName = 'pdf-to-printer';
    const ptpMod = (await import(/* @vite-ignore */ localModName)) as unknown as {
      print?: (pdf: string, opts?: Record<string, unknown>) => Promise<void>;
      default?: { print?: (pdf: string, opts?: Record<string, unknown>) => Promise<void> };
    };
    const printFn = ptpMod.print ?? ptpMod.default?.print;
    if (typeof printFn !== 'function') {
      throw new Error('Local printer driver could not load.');
    }
    await printFn(safePath, {
      printer: probe.printerName,
      copies: options.copies,
      side: options.duplex ? 'duplex' : 'simplex',
    });
  }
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
  job.notificationMessage = job.directPrintSupported
    ? `Printing on ${machine.name} (${job.totalPhysicalSheets} ${job.totalPhysicalSheets === 1 ? 'sheet' : 'sheets'}).`
    : `Preparing print file (${job.totalPhysicalSheets} ${job.totalPhysicalSheets === 1 ? 'sheet' : 'sheets'}).`;
}

async function advanceQueueState(probe: PrinterProbeSnapshot): Promise<void> {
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
        job.notificationMessage = job.directPrintSupported
          ? `Sent to ${job.assignedMachineName ?? probe.printerName}. Collect your sheets at the counter.`
          : 'Print-ready PDF generated. Tap "Print on Wi-Fi Printer" below to send from your device.';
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

          if (nextJob.directPrintSupported) {
            try {
              await dispatchPdfToHardware(probe, nextJob.spoolFilePath, {
                copies: nextJob.copies,
                duplex: nextJob.duplex,
                idempotencyKey: nextJob.idempotencyKey,
                jobName: nextJob.fileSummary,
              });
            } catch (err) {
              nextJob.status = 'Failed';
              nextJob.errorMessage =
                err instanceof Error ? err.message : 'Unable to send queued job to printer.';
              nextJob.notificationMessage = nextJob.errorMessage;
              try {
                await fs.unlink(ensurePathInsideBase(nextJob.spoolFilePath, SPOOL_DIR));
              } catch {
                // ignore
              }
              continue;
            }
          }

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
    const probe = await probeActivePrinter();
    await advanceQueueState(probe);

    const { machine, centralWaitingQueue } = getStore();

    res.json({
      machines: [serializeMachine(machine, probe)],
      assignment: computeAssignmentDecision(probe),
      waitingCount: centralWaitingQueue.length,
    });
  });

  router.get('/queue', async (_req, res) => {
    await ensureSpoolDir();
    const probe = await probeActivePrinter();
    await advanceQueueState(probe);

    const { machine, jobsById, centralWaitingQueue } = getStore();
    const recentJobs = Array.from(jobsById.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 15)
      .map(serializeJob);

    res.json({
      machines: [serializeMachine(machine, probe)],
      waitingCount: centralWaitingQueue.length,
      jobs: recentJobs,
    });
  });

  router.get('/jobs/:jobId', async (req, res) => {
    await ensureSpoolDir();
    const probe = await probeActivePrinter();
    await advanceQueueState(probe);

    const { machine, jobsById } = getStore();
    const jobId = String(req.params.jobId || '').trim();
    const job = jobsById.get(jobId);
    if (!job) {
      res.status(404).json({ error: 'Print job not found.' });
      return;
    }

    res.json({
      job: serializeJob(job),
      machines: [serializeMachine(machine, probe)],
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
      const probe = await probeActivePrinter(true);
      await advanceQueueState(probe);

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
            machines: [serializeMachine(machine, probe)],
          });
          return;
        }

        if (sourceUploads.length === 0) {
          await cleanupUploadedFiles(allTempPaths);
          res.status(400).json({ error: 'Please upload at least one PDF or image file.' });
          return;
        }

        const decision = computeAssignmentDecision(probe);
        if (decision.allOffline) {
          await cleanupUploadedFiles(allTempPaths);
          res.status(503).json({ error: decision.notificationMessage });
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
          connectionMode: probe.connectionMode,
          directPrintSupported: probe.directPrintSupported,
          totalSourcePages: verifiedSourcePages,
          selectedPagesCount: pricing.pagesToPrint,
          physicalSheetsPerCopy: pricing.physicalSheetsPerCopy,
          totalPhysicalSheets: pricing.totalPhysicalSheets,
          copies: pricing.copies,
          totalPrice: pricing.totalPrice,
          currencySymbol: pricing.currencySymbol,
          status: 'Waiting',
          assignedMachineId: decision.machineId,
          assignedMachineName: decision.machineName ?? probe.printerName,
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

        if (decision.machineId && !decision.queued) {
          if (probe.directPrintSupported) {
            try {
              await dispatchPdfToHardware(probe, outputPdfPath, {
                copies: job.copies,
                duplex: job.duplex,
                idempotencyKey,
                jobName: job.fileSummary,
              });
            } catch (err) {
              await cleanupUploadedFiles([outputPdfPath]);
              const errMsg =
                err instanceof Error
                  ? err.message
                  : `Unable to send print job to ${probe.printerName}.`;
              res.status(503).json({ error: errMsg });
              return;
            }
          }

          jobsById.set(job.id, job);
          jobIdByIdempotencyKey.set(idempotencyKey, job.id);
          machine.activeJobId = job.id;
          startJobProcessing(job, machine);
        } else {
          jobsById.set(job.id, job);
          jobIdByIdempotencyKey.set(idempotencyKey, job.id);
          centralWaitingQueue.push(job.id);
        }

        res.status(201).json({
          deduplicated: false,
          job: serializeJob(job),
          machines: [serializeMachine(machine, probe)],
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
