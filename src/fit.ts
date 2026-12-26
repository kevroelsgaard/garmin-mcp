// Reads the original .FIT file of an activity (Garmin's download-service returns it zipped)
// with Garmin's official FIT SDK, so tools can return laps, pool lengths and per-second records.
import { Decoder, Stream } from "@garmin/fitsdk";
import { GarminError } from "./garmin";

type Mesg = Record<string, unknown>;
export type FitMessages = Record<string, Mesg[]>;

/** Return the first .fit file inside a ZIP (or the bytes themselves if they already are a FIT file). */
export async function extractFit(bytes: Uint8Array): Promise<Uint8Array> {
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
  if (!isZip) return bytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Sizes in a local header can be zero when a data descriptor is used, so read the central directory.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new GarminError(502, "Activity download is not a valid ZIP");
  const entries = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);

  for (let n = 0; n < entries; n++) {
    if (view.getUint32(p, true) !== 0x02014b50) break;
    const method = view.getUint16(p + 10, true);
    const compSize = view.getUint32(p + 20, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!name.toLowerCase().endsWith(".fit")) continue;

    const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    const data = bytes.subarray(dataStart, dataStart + compSize);
    if (method === 0) return data;
    if (method !== 8) throw new GarminError(502, `Unsupported ZIP compression method ${method}`);
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  throw new GarminError(502, "No .fit file in the activity download");
}

export function decodeFit(fit: Uint8Array): FitMessages {
  const decoder = new Decoder(Stream.fromByteArray(fit));
  if (!decoder.isFIT()) throw new GarminError(502, "Downloaded file is not a FIT file");
  const { messages, errors } = decoder.read({
    convertTypesToStrings: true,
    convertDateTimesToDates: true,
    includeUnknownData: false,
    mergeHeartRates: true,
  });
  if (errors?.length && !messages?.sessionMesgs) {
    throw new GarminError(502, `FIT decode failed: ${String(errors[0])}`);
  }
  return messages as FitMessages;
}

const round = (v: unknown) => (typeof v === "number" && !Number.isInteger(v) ? Math.round(v * 1000) / 1000 : v);

/** Copy a message, dropping empty/huge array fields and GPS positions, and rounding floats. */
export function clean(m: Mesg): Mesg {
  const out: Mesg = {};
  for (const [k, v] of Object.entries(m)) {
    if (v === undefined || v === null) continue;
    if (/^(position|startPosition|endPosition|necLat|necLong|swcLat|swcLong)/i.test(k)) continue;
    if (Array.isArray(v) && v.length > 20) continue;
    out[k] = v instanceof Date ? v.toISOString() : round(v);
  }
  return out;
}

const ms = (v: unknown) => (v instanceof Date ? v.getTime() : typeof v === "string" ? Date.parse(v) : NaN);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * Laps with their pool lengths nested, plus sessions and device info.
 * Lengths are matched to laps by the lap's firstLengthIndex/numLengths (what the watch writes);
 * laps without those fields fall back to the lap's time window (startTime + totalElapsedTime).
 * Lengths that match no lap are returned in unassignedLengths, never dropped.
 */
export function structure(msgs: FitMessages) {
  const rawLengths = msgs.lengthMesgs ?? [];
  const lengths = rawLengths.map((len, i) => ({ length: i + 1, ...clean(len) }));
  const used = new Set<number>();

  const laps = (msgs.lapMesgs ?? []).map((lap, i) => {
    const first = num(lap.firstLengthIndex);
    const count = num(lap.numLengths);
    let idx: number[] = [];
    if (first !== undefined && count !== undefined && count > 0) {
      idx = Array.from({ length: count }, (_, k) => first + k).filter((k) => k < lengths.length);
    } else if (count !== 0) {
      const start = ms(lap.startTime);
      const dur = num(lap.totalElapsedTime);
      const end = dur !== undefined ? start + dur * 1000 : ms(lap.timestamp);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        idx = rawLengths
          .map((len, k) => [k, ms(len.startTime)] as const)
          .filter(([, t]) => t >= start - 500 && t < end - 500)
          .map(([k]) => k);
      }
    }
    idx.forEach((k) => used.add(k));
    const own = idx.map((k) => lengths[k]);
    return { lap: i + 1, ...clean(lap), ...(own.length ? { lengths: own } : {}) };
  });

  const unassigned = lengths.filter((_, k) => !used.has(k));
  return {
    sessions: (msgs.sessionMesgs ?? []).map(clean),
    laps,
    lengthCount: lengths.length,
    assignedLengthCount: used.size,
    ...(unassigned.length ? { unassignedLengths: unassigned } : {}),
    device: (msgs.deviceInfoMesgs ?? []).slice(0, 1).map(clean),
  };
}

export interface RecordOptions {
  every?: number; // seconds between rows
  fields?: string[]; // columns to keep (elapsed seconds "t" is always first)
  startSeconds?: number; // window start, seconds from activity start
  endSeconds?: number; // window end, seconds from activity start
  maxChars?: number; // output budget; sampling widens instead of cutting the end
}

/**
 * Per-second records as a compact table. Column "t" is seconds since the first record.
 * If the table would exceed maxChars, the interval widens (samplingNote says so) so the
 * whole window is always covered; use startSeconds/endSeconds for full 1 Hz on a slice.
 */
export function records(msgs: FitMessages, opts: RecordOptions = {}) {
  const recs = msgs.recordMesgs ?? [];
  const t0 = recs.length ? ms(recs[0].timestamp) : NaN;
  const lo = opts.startSeconds ?? 0;
  const hi = opts.endSeconds ?? Infinity;

  const windowed: Mesg[] = [];
  for (const r of recs) {
    const t = Math.round((ms(r.timestamp) - t0) / 1000);
    if (!(t >= lo && t <= hi)) continue;
    const row = clean(r);
    delete row.timestamp;
    windowed.push({ t, ...row });
  }
  const columns = opts.fields?.length
    ? ["t", ...opts.fields.filter((f) => f !== "t" && f !== "timestamp")]
    : ["t", ...new Set(windowed.flatMap((r) => Object.keys(r)).filter((k) => k !== "t"))];

  const build = (every: number) => {
    const rows: unknown[][] = [];
    let last = -Infinity;
    for (const r of windowed) {
      const t = r.t as number;
      if (t - last < every) continue;
      last = t;
      rows.push(columns.map((c) => r[c] ?? null));
    }
    return rows;
  };

  const requested = Math.max(1, opts.every ?? 1);
  const budget = opts.maxChars ?? 150_000;
  let every = requested;
  let rows = build(every);
  while (JSON.stringify(rows).length > budget && every < 3600) {
    every = Math.ceil(every * 1.5);
    rows = build(every);
  }
  return {
    columns,
    startTime: Number.isFinite(t0) ? new Date(t0).toISOString() : undefined,
    everySeconds: every,
    ...(every !== requested
      ? { samplingNote: `Widened from ${requested}s to ${every}s to fit the response. Use start_seconds/end_seconds or fewer fields for full resolution.` }
      : {}),
    rowCount: rows.length,
    totalRecords: recs.length,
    rows,
  };
}
