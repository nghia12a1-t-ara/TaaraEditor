// Text encodings offered by Reopen with Encoding / Save with Encoding. The values are what
// the Rust side understands: our own names for Unicode, WHATWG labels (encoding_rs) otherwise.
export const ENCODINGS: [value: string, label: string][] = [
  ["utf-8", "UTF-8"],
  ["utf-8-bom", "UTF-8 with BOM"],
  ["utf-16le", "UTF-16 LE"],
  ["utf-16be", "UTF-16 BE"],
  ["windows-1252", "Western (Windows 1252)"],
  ["iso-8859-15", "Western (ISO 8859-15)"],
  ["windows-1250", "Central European (Windows 1250)"],
  ["iso-8859-2", "Central European (ISO 8859-2)"],
  ["windows-1251", "Cyrillic (Windows 1251)"],
  ["koi8-r", "Cyrillic (KOI8-R)"],
  ["ibm866", "Cyrillic (CP 866)"],
  ["windows-1253", "Greek (Windows 1253)"],
  ["windows-1254", "Turkish (Windows 1254)"],
  ["windows-1255", "Hebrew (Windows 1255)"],
  ["windows-1256", "Arabic (Windows 1256)"],
  ["windows-1257", "Baltic (Windows 1257)"],
  ["windows-1258", "Vietnamese (Windows 1258)"],
  ["windows-874", "Thai (Windows 874)"],
  ["shift_jis", "Japanese (Shift JIS)"],
  ["euc-jp", "Japanese (EUC-JP)"],
  ["gbk", "Simplified Chinese (GBK)"],
  ["gb18030", "Simplified Chinese (GB 18030)"],
  ["big5", "Traditional Chinese (Big5)"],
  ["euc-kr", "Korean (EUC-KR)"],
];

export function encodingLabel(value: string) {
  return ENCODINGS.find((e) => e[0] === value)?.[1] ?? value;
}
