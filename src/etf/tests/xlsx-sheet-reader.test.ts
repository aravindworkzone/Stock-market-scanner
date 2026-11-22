import { describe, expect, it } from "vitest";
import { columnIndex, decodeXmlText, excelSerialToIsoDate, readFirstSheetRows, readZipTextEntries } from "../xlsx-sheet-reader.js";
import { buildXlsx, buildZip } from "./xlsx-fixtures.js";

describe("xlsx sheet reader", () => {
  it("reads stored and deflated zip entries", () => {
    const entries = readZipTextEntries(
      buildZip([
        { name: "a.txt", content: "stored text", deflate: false },
        { name: "b.txt", content: "deflated text ".repeat(20), deflate: true },
      ]),
    );
    expect(entries.get("a.txt")).toBe("stored text");
    expect(entries.get("b.txt")).toBe("deflated text ".repeat(20));
  });

  it("rejects data that is not a zip", () => {
    expect(() => readZipTextEntries(Buffer.from("not a zip file at all, just text"))).toThrow(/Not a zip/);
  });

  it("reads str, inlineStr, shared-string and numeric cells, keeping column positions", () => {
    const sheetXml =
      '<worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="str"><v>Scheme Name</v></c><c r="B1" t="s"><v>0</v></c></row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>A &amp; B ETF</t></is></c><c r="C2" s="1"><v>0.25</v></c></row>' +
      '<row r="3"><c r="B3"/></row>' +
      "</sheetData></worksheet>";
    const sharedStringsXml = "<sst><si><t>TER Date</t></si></sst>";
    expect(readFirstSheetRows(buildXlsx(sheetXml, sharedStringsXml))).toEqual([["Scheme Name", "TER Date"], ["A & B ETF", "", "0.25"], ["", ""]]);
  });

  it("converts column letters, XML entities and Excel serial dates", () => {
    expect([columnIndex("A1"), columnIndex("Z9"), columnIndex("AB12")]).toEqual([0, 25, 27]);
    expect(decodeXmlText("&lt;x&gt; &quot;y&quot; &#39;z&#x27; &amp;")).toBe("<x> \"y\" 'z' &");
    expect(excelSerialToIsoDate(46327)).toBe("2026-11-01");
    expect(excelSerialToIsoDate(45351)).toBe("2024-02-29");
  });
});
