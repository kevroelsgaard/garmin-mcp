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

/** Laps with their pool lengths nested by time, plus sessions and device/file info. */
export function structure(msgs: FitMessages) {
  const lengths = (msgs.lengthMesgs ?? []).map(clean);
  const laps = (msgs.lapMesgs ?? []).map((lap, i) => {
    const l = clean(lap);
    const start = lap.startTime instanceof Date ? lap.startTime.getTime() : NaN;
    const end = lap.timestamp instanceof Date ? lap.timestamp.getTime() : NaN;
    const own = lengths.filter((len) => {
      const t = Date.parse(String(len.startTime));
      return t >= start && t < end + 1000;
    });
    return { lap: i + 1, ...l, ...(own.length ? { lengths: own } : {}) };
  });
  return {
    sessions: (msgs.sessionMesgs ?? []).map(clean),
    laps,
    lengthCount: lengths.length,
    unassignedLengths: laps.some((l) => "lengths" in l) ? undefined : lengths.length ? lengths : undefined,
    events: (msgs.eventMesgs ?? []).map(clean),
    device: (msgs.deviceInfoMesgs ?? []).slice(0, 1).map(clean),
  };
}

/** Per-second records as a compact table, optionally thinned to one row every `every` seconds. */
export function records(msgs: FitMessages, every = 1, fields?: string[]) {
  const recs = msgs.recordMesgs ?? [];
  const rows: Mesg[] = [];
  let last = -Infinity;
  for (const r of recs) {
    const t = r.timestamp instanceof Date ? r.timestamp.getTime() / 1000 : NaN;
    if (Number.isFinite(t) && t - last < every) continue;
    last = t;
    rows.push(clean(r));
  }
  const columns = fields?.length
    ? ["timestamp", ...fields.filter((f) => f !== "timestamp")]
    : [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return {
    columns,
    rowCount: rows.length,
    totalRecords: recs.length,
    rows: rows.map((r) => columns.map((c) => r[c] ?? null)),
  };
}
