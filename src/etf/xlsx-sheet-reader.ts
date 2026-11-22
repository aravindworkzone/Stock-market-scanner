/**
 * Minimal reader for the first worksheet of an .xlsx file (used for AMFI's TER download),
 * built on node:zlib so no spreadsheet dependency is needed. Supports stored and deflated
 * zip entries, inline strings, shared strings and numeric cells. Not supported (throws): zip64.
 */
import { inflateRawSync } from "node:zlib";
import { AppError } from "../core/errors.js";

const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;

/** Reads every file of a zip archive into memory as UTF-8 text. */
export function readZipTextEntries(archive: Buffer): Map<string, string> {
  let endRecordOffset = archive.length - 22;
  while (endRecordOffset >= 0 && archive.readUInt32LE(endRecordOffset) !== END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
    endRecordOffset--;
  }
  if (endRecordOffset < 0) {
    throw new AppError("VALIDATION_ERROR", "[VALIDATION_ERROR] Not a zip/xlsx file (no end-of-central-directory record).");
  }
  const entryCount = archive.readUInt16LE(endRecordOffset + 10);
  let entryOffset = archive.readUInt32LE(endRecordOffset + 16);
  if (entryOffset === 0xffffffff) {
    throw new AppError("VALIDATION_ERROR", "[VALIDATION_ERROR] zip64 archives are not supported.");
  }
  const entries = new Map<string, string>();
  for (let entryIndex = 0; entryIndex < entryCount; entryIndex++) {
    if (archive.readUInt32LE(entryOffset) !== CENTRAL_DIRECTORY_SIGNATURE) {
      throw new AppError("VALIDATION_ERROR", "[VALIDATION_ERROR] Corrupt zip central directory.");
    }
    const compressionMethod = archive.readUInt16LE(entryOffset + 10);
    const compressedSize = archive.readUInt32LE(entryOffset + 20);
    const nameLength = archive.readUInt16LE(entryOffset + 28);
    const extraLength = archive.readUInt16LE(entryOffset + 30);
    const commentLength = archive.readUInt16LE(entryOffset + 32);
    const localHeaderOffset = archive.readUInt32LE(entryOffset + 42);
    const entryName = archive.toString("utf8", entryOffset + 46, entryOffset + 46 + nameLength);
    const dataStart = localHeaderOffset + 30 + archive.readUInt16LE(localHeaderOffset + 26) + archive.readUInt16LE(localHeaderOffset + 28);
    const compressedData = archive.subarray(dataStart, dataStart + compressedSize);
    if (compressionMethod === 0) {
      entries.set(entryName, compressedData.toString("utf8"));
    } else if (compressionMethod === 8) {
      entries.set(entryName, inflateRawSync(compressedData).toString("utf8"));
    } else {
      throw new AppError("VALIDATION_ERROR", `[VALIDATION_ERROR] Unsupported zip compression method ${compressionMethod} for ${entryName}.`);
    }
    entryOffset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

export function decodeXmlText(xmlText: string): string {
  return xmlText.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_entity, entityName: string) => {
    if (entityName.startsWith("#x")) return String.fromCodePoint(parseInt(entityName.slice(2), 16));
    if (entityName.startsWith("#")) return String.fromCodePoint(parseInt(entityName.slice(1), 10));
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[entityName as "amp" | "lt" | "gt" | "quot" | "apos"];
  });
}

/** Column letters ("A", "AB") to a zero-based index. */
export function columnIndex(cellReference: string): number {
  const letters = /^[A-Z]+/.exec(cellReference)?.[0] ?? "A";
  return [...letters].reduce((index, letter) => index * 26 + (letter.charCodeAt(0) - 64), 0) - 1;
}

function textOfRuns(xmlFragment: string): string {
  return [...xmlFragment.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((runMatch) => decodeXmlText(runMatch[1])).join("");
}

/** Rows of the first worksheet as strings (numbers stay in their stored text form). Empty cells are "". */
export function readFirstSheetRows(xlsxFile: Buffer): string[][] {
  const entries = readZipTextEntries(xlsxFile);
  const sheetXml = entries.get("xl/worksheets/sheet1.xml");
  if (sheetXml === undefined) {
    throw new AppError("VALIDATION_ERROR", "[VALIDATION_ERROR] xlsx file has no xl/worksheets/sheet1.xml.");
  }
  const sharedStringsXml = entries.get("xl/sharedStrings.xml");
  const sharedStrings = sharedStringsXml === undefined ? [] : [...sharedStringsXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((itemMatch) => textOfRuns(itemMatch[1]));

  const rows: string[][] = [];
  for (const rowMatch of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attributes = cellMatch[1];
      const cellBody = cellMatch[2] ?? "";
      const reference = /\br="([A-Z]+\d+)"/.exec(attributes)?.[1];
      const cellType = /\bt="([^"]+)"/.exec(attributes)?.[1];
      const rawValue = /<v>([\s\S]*?)<\/v>/.exec(cellBody)?.[1];
      let cellText = "";
      if (cellType === "s" && rawValue !== undefined) {
        cellText = sharedStrings[Number(rawValue)] ?? "";
      } else if (cellType === "inlineStr") {
        cellText = textOfRuns(cellBody);
      } else if (rawValue !== undefined) {
        cellText = decodeXmlText(rawValue);
      }
      const targetIndex = reference === undefined ? cells.length : columnIndex(reference);
      while (cells.length < targetIndex) {
        cells.push("");
      }
      cells[targetIndex] = cellText;
    }
    rows.push(cells);
  }
  return rows;
}

/** Excel serial day number (1900 date system) to YYYY-MM-DD. */
export function excelSerialToIsoDate(serialDays: number): string {
  return new Date(Date.UTC(1899, 11, 30) + Math.round(serialDays) * 86_400_000).toISOString().slice(0, 10);
}
