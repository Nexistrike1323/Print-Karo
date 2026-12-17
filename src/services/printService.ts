import type { PrintMode } from './priceCalculator.ts';

export type MachineId = 'machine-1' | 'machine-2';
export type MachineStatus = 'Available' | 'Busy' | 'Offline';
export type JobStatus = 'Waiting' | 'Printing' | 'Completed' | 'Failed';

export interface MachineInfo {
  id: MachineId;
  name: string;
  status: MachineStatus;
  activeJobId: string | null;
  completedJobs: number;
}

export interface AssignmentDecision {
  machineId: MachineId | null;
  machineName: string | null;
  queued: boolean;
  allOffline: boolean;
  notificationMessage: string;
}

export interface MachinesResponse {
  machines: MachineInfo[];
  assignment: AssignmentDecision;
  waitingCount: number;
}

export interface PrintJobInfo {
  id: string;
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
  queuePosition: number;
  printedSheets: number;
  errorMessage: string | null;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
}

export interface SubmitPrintJobPayload {
  idempotencyKey: string;
  files: File[];
  mode: PrintMode;
  customRange?: string;
  customDuplex?: boolean;
  copies: number;
  microPrintPdfBlob?: Blob | null;
  preferredMachineId?: MachineId | null;
}

export interface SubmitPrintJobResponse {
  deduplicated: boolean;
  job: PrintJobInfo;
  machines: MachineInfo[];
}

export interface QueueResponse {
  machines: MachineInfo[];
  waitingCount: number;
  jobs: PrintJobInfo[];
}

export async function fetchMachinesStatus(
  preferredMachineId?: MachineId | null
): Promise<MachinesResponse> {
  const query = preferredMachineId
    ? `?preferred=${encodeURIComponent(preferredMachineId)}`
    : '';
  const response = await fetch(`/api/machines${query}`, {
    cache: 'no-store',
  });
  if (!response.ok) {
    throw new Error('Unable to reach local print service.');
  }
  return response.json() as Promise<MachinesResponse>;
}

export async function fetchQueueStatus(): Promise<QueueResponse> {
  const response = await fetch('/api/queue', {
    cache: 'no-store',
  });
  if (!response.ok) {
    throw new Error('Unable to fetch print queue.');
  }
  return response.json() as Promise<QueueResponse>;
}

export async function fetchJobStatus(
  jobId: string
): Promise<{ job: PrintJobInfo; machines: MachineInfo[] }> {
  const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
    cache: 'no-store',
  });
  if (!response.ok) {
    throw new Error('Unable to fetch job status.');
  }
  return response.json() as Promise<{ job: PrintJobInfo; machines: MachineInfo[] }>;
}

export async function submitPrintJob(
  payload: SubmitPrintJobPayload
): Promise<SubmitPrintJobResponse> {
  const formData = new FormData();
  formData.append('idempotencyKey', payload.idempotencyKey);
  formData.append('mode', payload.mode);
  formData.append('copies', String(payload.copies));

  if (payload.preferredMachineId) {
    formData.append('preferredMachineId', payload.preferredMachineId);
  }
  if (payload.customRange) {
    formData.append('customRange', payload.customRange);
  }
  if (typeof payload.customDuplex === 'boolean') {
    formData.append('customDuplex', String(payload.customDuplex));
  }

  for (const file of payload.files) {
    formData.append('files', file, file.name);
  }

  if (payload.mode === 'micro_print' && payload.microPrintPdfBlob) {
    formData.append('microPrintPdf', payload.microPrintPdfBlob, 'micro-print-a4.pdf');
  }

  const response = await fetch('/api/print', {
    method: 'POST',
    body: formData,
  });

  const data = (await response.json()) as SubmitPrintJobResponse & { error?: string };
  if (!response.ok) {
    throw new Error(data.error || 'Failed to submit print job.');
  }
  return data;
}
