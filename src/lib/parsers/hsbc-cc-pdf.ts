import { createHash } from "node:crypto";

export interface HsbcCcPdfTransaction {
  refNo: string;
  date: string;
  narration: string;
  amount: number;
  type: "WITHDRAWAL" | "DEPOSIT";
}

export interface HsbcCcPdfParseSuccess {
  success: true;
  cardNo?: string;
  startDate?: string;
  endDate?: string;
  transactions: HsbcCcPdfTransaction[];
}

export interface HsbcCcPdfParseFailure {
  success: false;
  error: string;
  passwordRequired?: boolean;
}

export type HsbcCcPdfParseResult = HsbcCcPdfParseSuccess | HsbcCcPdfParseFailure;

interface TextItem {
  str: string;
  x: number;
  y: number;
  page: number;
}

const MONTHS: Record<string, string> = {
  JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06",
  JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12",
};

function parseAmount(value: string): number {
  const amount = Number.parseFloat(value.replace(/,/g, ""));
  return Number.isFinite(amount) ? amount : 0;
}

function buildRefNo(date: string, narration: string, amount: number, type: HsbcCcPdfTransaction["type"]): string {
  const fingerprint = ["hsbc_cc_pdf", date, narration.toLowerCase(), amount.toFixed(2), type].join("|");
  return `HSBC-CC-${createHash("sha1").update(fingerprint).digest("hex").slice(0, 24)}`;
}

function dateForToken(token: string, year: number): string | null {
  const match = token.match(/^(\d{1,2})([A-Z]{3})$/i);
  if (!match) return null;
  const month = MONTHS[match[2].toUpperCase()];
  if (!month) return null;
  return `${match[1].padStart(2, "0")}-${month}-${year}`;
}

function getStatementYear(items: TextItem[]): number {
  const years = items.flatMap((item) => item.str.match(/\b20\d{2}\b/g) ?? []).map(Number);
  return years[0] ?? new Date().getFullYear();
}

function extractTransactions(items: TextItem[], year: number): HsbcCcPdfTransaction[] {
  const transactions: HsbcCcPdfTransaction[] = [];
  const dateItems = items.filter((item) => item.x < 70 && /^\d{1,2}[A-Z]{3}$/i.test(item.str));

  for (const dateItem of dateItems) {
    // HSBC's date, description, amount, and CR marker often sit on slightly
    // different PDF baselines, so join columns by proximity rather than exact y.
    const sameLine = items.filter(
      (item) => item.page === dateItem.page && Math.abs(item.y - dateItem.y) <= 4
    );
    const amountItem = sameLine
      .filter((item) => item.x >= 300 && /^\d[\d,]*(?:\.\d{2})?$/.test(item.str))
      .sort((a, b) => Math.abs(a.y - dateItem.y) - Math.abs(b.y - dateItem.y))[0];
    if (!amountItem) continue;

    const date = dateForToken(dateItem.str, year);
    const amount = parseAmount(amountItem.str);
    if (!date || amount <= 0 || amount > 1_000_000) continue;

    const narration = sameLine
      .filter((item) => item.x >= 70 && item.x < amountItem.x && !/^(CR|DR)$/i.test(item.str))
      .map((item) => item.str)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (!narration) continue;
    if (/^(?:NET OUTSTANDING BALANCE|OPENING BALANCE|AVAILABLE CREDIT LIMIT)$/i.test(narration)) continue;

    const isCredit = sameLine.some((item) => item.x > amountItem.x && /^CR$/i.test(item.str));
    const type: HsbcCcPdfTransaction["type"] = isCredit ? "DEPOSIT" : "WITHDRAWAL";
    transactions.push({ refNo: buildRefNo(date, narration, amount, type), date, narration, amount, type });
  }
  return transactions;
}

function dateSortValue(date: string): number {
  const [day, month, year] = date.split("-").map(Number);
  return new Date(year, month - 1, day).getTime();
}

export async function parseHsbcCreditCardPdf(
  buffer: Uint8Array,
  password?: string
): Promise<HsbcCcPdfParseResult> {
  try {
    const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.js");
    const doc = await pdfjsLib.getDocument({
      data: buffer,
      password: password?.trim() || undefined,
      useSystemFonts: true,
      disableFontFace: true,
    }).promise;

    const items: TextItem[] = [];
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      const page = await doc.getPage(pageNo);
      const content = await page.getTextContent();
      for (const raw of content.items as Array<{ str: string; transform?: number[] }>) {
        const str = (raw.str ?? "").trim();
        if (!str) continue;
        items.push({
          str,
          x: Math.round(raw.transform?.[4] ?? 0),
          y: Math.round(raw.transform?.[5] ?? 0),
          page: pageNo,
        });
      }
    }

    const transactions = extractTransactions(items, getStatementYear(items));
    if (!transactions.length) {
      return { success: false, error: "No transactions were parsed from the HSBC credit-card PDF." };
    }

    transactions.sort((a, b) => dateSortValue(a.date) - dateSortValue(b.date));
    const fullText = items.map((item) => item.str).join(" ");
    const cardNo = fullText.match(/(?:\d{4}[ -]?){3}\d{4}/)?.[0];
    return {
      success: true,
      cardNo,
      startDate: transactions[0].date,
      endDate: transactions[transactions.length - 1].date,
      transactions,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to parse HSBC CC PDF";
    const lowered = message.toLowerCase();
    const passwordRequired = lowered.includes("password") || lowered.includes("incorrect password") || lowered.includes("needs a password");
    return {
      success: false,
      error: passwordRequired ? "Password required or incorrect. Check the HSBC PDF password shown in the upload screen." : message,
      passwordRequired,
    };
  }
}
