import { Buffer } from 'node:buffer';

export interface IppProbeResult {
  online: boolean;
  status: 'Available' | 'Busy' | 'Offline';
  printerName: string;
  message: string;
}

export interface IppPrintOptions {
  copies: number;
  duplex: boolean;
  jobName: string;
  printerDisplayName?: string;
}

export interface IppPrintResult {
  accepted: boolean;
  jobId: number | null;
  statusCode: number;
  message: string;
}

function encodeAttrString(tag: number, name: string, value: string): Buffer {
  const nameBuf = Buffer.from(name, 'utf8');
  const valBuf = Buffer.from(value, 'utf8');
  const out = Buffer.alloc(1 + 2 + nameBuf.length + 2 + valBuf.length);
  let offset = 0;
  out.writeUInt8(tag, offset);
  offset += 1;
  out.writeUInt16BE(nameBuf.length, offset);
  offset += 2;
  nameBuf.copy(out, offset);
  offset += nameBuf.length;
  out.writeUInt16BE(valBuf.length, offset);
  offset += 2;
  valBuf.copy(out, offset);
  return out;
}

function encodeAttrInt32(tag: number, name: string, value: number): Buffer {
  const nameBuf = Buffer.from(name, 'utf8');
  const out = Buffer.alloc(1 + 2 + nameBuf.length + 2 + 4);
  let offset = 0;
  out.writeUInt8(tag, offset);
  offset += 1;
  out.writeUInt16BE(nameBuf.length, offset);
  offset += 2;
  nameBuf.copy(out, offset);
  offset += nameBuf.length;
  out.writeUInt16BE(4, offset);
  offset += 2;
  out.writeInt32BE(value, offset);
  return out;
}

export function normalizeIppEndpoint(rawUrl: string): { fetchUrl: string; ippUri: string } {
  const trimmed = rawUrl.trim();
  const parsed = new URL(trimmed);
  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== 'http:' && scheme !== 'https:' && scheme !== 'ipp:' && scheme !== 'ipps:') {
    throw new Error('Printer URL must use http, https, ipp, or ipps.');
  }

  const httpUrl = new URL(parsed.toString());
  if (scheme === 'ipp:') {
    httpUrl.protocol = 'http:';
    if (!httpUrl.port) httpUrl.port = '631';
  } else if (scheme === 'ipps:') {
    httpUrl.protocol = 'https:';
    if (!httpUrl.port) httpUrl.port = '443';
  }

  const ippUrl = new URL(httpUrl.toString());
  ippUrl.protocol = httpUrl.protocol === 'https:' ? 'ipps:' : 'ipp:';

  return {
    fetchUrl: httpUrl.toString(),
    ippUri: ippUrl.toString(),
  };
}

function parseIppResponse(buf: Buffer): {
  statusCode: number;
  attributes: Record<string, string | number | boolean>;
} {
  if (buf.length < 9) {
    throw new Error('Invalid IPP response length.');
  }

  const statusCode = buf.readUInt16BE(2);
  const attributes: Record<string, string | number | boolean> = {};
  let offset = 8;
  let lastAttrName = '';

  while (offset < buf.length) {
    const tag = buf.readUInt8(offset);
    offset += 1;

    if (tag === 0x03) {
      break;
    }

    if (tag <= 0x0f) {
      lastAttrName = '';
      continue;
    }

    if (offset + 2 > buf.length) break;
    const nameLen = buf.readUInt16BE(offset);
    offset += 2;

    if (offset + nameLen > buf.length) break;
    const attrName =
      nameLen > 0 ? buf.subarray(offset, offset + nameLen).toString('utf8') : lastAttrName;
    offset += nameLen;
    if (nameLen > 0) lastAttrName = attrName;

    if (offset + 2 > buf.length) break;
    const valLen = buf.readUInt16BE(offset);
    offset += 2;

    if (offset + valLen > buf.length) break;
    const valSlice = buf.subarray(offset, offset + valLen);
    offset += valLen;

    if (!attrName) continue;

    if ((tag === 0x21 || tag === 0x23) && valLen === 4) {
      attributes[attrName] = valSlice.readInt32BE(0);
    } else if (tag === 0x22 && valLen === 1) {
      attributes[attrName] = valSlice.readUInt8(0) !== 0;
    } else if (attributes[attrName] === undefined) {
      attributes[attrName] = valSlice.toString('utf8');
    }
  }

  return { statusCode, attributes };
}

export async function probeIppPrinter(
  rawUrl: string,
  fallbackName = 'iR-ADV 4535'
): Promise<IppProbeResult> {
  try {
    const { fetchUrl, ippUri } = normalizeIppEndpoint(rawUrl);

    const header = Buffer.from([
      0x01, 0x01, // IPP 1.1
      0x00, 0x0b, // Get-Printer-Attributes
      0x00, 0x00, 0x00, 0x01, // Request ID 1
      0x01, // Operation Attributes
    ]);

    const body = Buffer.concat([
      header,
      encodeAttrString(0x47, 'attributes-charset', 'utf-8'),
      encodeAttrString(0x48, 'attributes-natural-language', 'en'),
      encodeAttrString(0x45, 'printer-uri', ippUri),
      encodeAttrString(0x44, 'requested-attributes', 'printer-name'),
      encodeAttrString(0x44, '', 'printer-state'),
      encodeAttrString(0x44, '', 'printer-is-accepting-jobs'),
      encodeAttrString(0x44, '', 'printer-state-message'),
      Buffer.from([0x03]), // End of Attributes
    ]);

    const response = await fetch(fetchUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/ipp',
      },
      body,
      signal: AbortSignal.timeout(4000),
    });

    if (!response.ok) {
      return {
        online: false,
        status: 'Offline',
        printerName: fallbackName,
        message: `Printer responded with HTTP ${response.status}.`,
      };
    }

    const respBuf = Buffer.from(await response.arrayBuffer());
    const parsed = parseIppResponse(respBuf);
    const printerName =
      typeof parsed.attributes['printer-name'] === 'string' &&
      parsed.attributes['printer-name'].trim()
        ? parsed.attributes['printer-name'].trim()
        : fallbackName;

    const printerState = Number(parsed.attributes['printer-state'] ?? 3);
    const acceptingJobs = parsed.attributes['printer-is-accepting-jobs'] !== false;

    if (parsed.statusCode > 0x00ff || !acceptingJobs || printerState === 5) {
      return {
        online: false,
        status: 'Offline',
        printerName,
        message: `${printerName} is currently stopped or not accepting jobs.`,
      };
    }

    if (printerState === 4) {
      return {
        online: true,
        status: 'Busy',
        printerName,
        message: `${printerName} is currently printing another job.`,
      };
    }

    return {
      online: true,
      status: 'Available',
      printerName,
      message: `${printerName} is online and ready.`,
    };
  } catch (err) {
    return {
      online: false,
      status: 'Offline',
      printerName: fallbackName,
      message: err instanceof Error ? err.message : 'Unable to reach printer.',
    };
  }
}

export async function sendPdfViaIpp(
  rawUrl: string,
  pdfBytes: Buffer,
  options: IppPrintOptions
): Promise<IppPrintResult> {
  const { fetchUrl, ippUri } = normalizeIppEndpoint(rawUrl);

  const safeJobName = options.jobName.replace(/[^\w.\- ]/g, '').slice(0, 60) || 'PrintKaroJob';
  const copies = Math.max(1, Math.min(100, Math.floor(options.copies || 1)));

  const header = Buffer.from([
    0x01, 0x01, // IPP 1.1
    0x00, 0x02, // Print-Job
    0x00, 0x00, 0x00, 0x02, // Request ID 2
    0x01, // Operation Attributes
  ]);

  const payload = Buffer.concat([
    header,
    encodeAttrString(0x47, 'attributes-charset', 'utf-8'),
    encodeAttrString(0x48, 'attributes-natural-language', 'en'),
    encodeAttrString(0x45, 'printer-uri', ippUri),
    encodeAttrString(0x42, 'requesting-user-name', 'Print Karo Student'),
    encodeAttrString(0x42, 'job-name', safeJobName),
    encodeAttrString(0x49, 'document-format', 'application/pdf'),
    Buffer.from([0x02]), // Job Attributes
    encodeAttrInt32(0x21, 'copies', copies),
    encodeAttrString(0x44, 'sides', options.duplex ? 'two-sided-long-edge' : 'one-sided'),
    Buffer.from([0x03]), // End of Attributes
    pdfBytes,
  ]);

  const response = await fetch(fetchUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/ipp',
    },
    body: payload,
    signal: AbortSignal.timeout(20000),
  });

  if (!response.ok) {
    throw new Error(`Printer rejected request with HTTP ${response.status}.`);
  }

  const respBuf = Buffer.from(await response.arrayBuffer());
  const parsed = parseIppResponse(respBuf);
  const accepted = parsed.statusCode <= 0x00ff;
  const jobId =
    typeof parsed.attributes['job-id'] === 'number' ? parsed.attributes['job-id'] : null;

  return {
    accepted,
    jobId,
    statusCode: parsed.statusCode,
    message: accepted
      ? `Sent directly to ${options.printerDisplayName || 'printer'}${jobId ? ` (Job #${jobId})` : ''}.`
      : `Printer returned IPP status 0x${parsed.statusCode.toString(16)}.`,
  };
}
