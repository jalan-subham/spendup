"use client";

import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { useAccounts } from "@/lib/store";
import type { HdfcRawRow, HdfcStatementMeta } from "@/lib/parsers/hdfc-text";
import type { Transaction, StatementSource, StatementType, Category, PaymentMethod, SplitStatus } from "@/lib/types";
import { CATEGORIES } from "@/lib/types";
import { PARSER_CATALOG, type ParserId } from "@/lib/parsers/catalog";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  FileUp, CheckCircle2, Loader2, AlertTriangle, ArrowUpRight, ArrowDownRight,
  Scissors, Building2, ChevronRight, Search, RefreshCw,
  Info, AlertCircle, Lock, CreditCard, Landmark, Copy, Check, Sparkles,
  ArrowUpDown, ArrowUp, ArrowDown
} from "lucide-react";
import {
  buildFullClassificationPrompt,
  parseClassifiedJson,
  type ClassifiedRow,
} from "@/lib/classification-prompt";
import { parseTxnDate, compareTxnDateDesc, compareTxnDateAsc } from "@/lib/date";
import Link from "next/link";

// ─── helpers ──────────────────────────────────────────────────────────────────

function formatINR(n: number) {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 }).format(Math.abs(n));
}

function parseStatementDate(s: string) {
  return parseTxnDate(s);
}

function isNarrationUnclearForPurpose(narration: string) {
  const text = narration.toLowerCase().trim();
  if (!text) return true;

  const merchantSignals = [
    "uber", "ola", "rapido", "metro", "bus", "cab", "auto", "taxi", "irctc",
    "swiggy", "zomato", "blinkit", "zepto", "amazon", "flipkart", "myntra",
  ];

  if (merchantSignals.some((token) => text.includes(token))) return false;

  // Treat narration as unclear if it mostly contains rails/ID tokens and lacks merchant meaning.
  const genericRailPattern = /\b(upi|trf|transfer|txn|ref|utr|vpa|pay|payment|collect|dr|debit|imps|neft|rtgs)\b/g;
  const genericMatches = text.match(genericRailPattern) ?? [];
  const alphaTokens = text.split(/[^a-z]+/).filter(Boolean);

  if (alphaTokens.length <= 2) return true;
  return genericMatches.length >= Math.ceil(alphaTokens.length / 2);
}

// ─── Step indicator ──────────────────────────────────────────────────────────

const STEPS = [
  { n: 1, label: "Upload" },
  { n: 2, label: "Validate" },
  { n: 3, label: "Classify" },
  { n: 4, label: "Review & Split" },
] as const;

function StepBar({ current }: { current: number }) {
  return (
    <div className="grid grid-cols-2 divide-y divide-border overflow-hidden rounded-[4px] border border-border bg-secondary sm:grid-cols-4 sm:divide-x sm:divide-y-0">
      {STEPS.map((s) => {
        const active = s.n === current;
        const done = s.n < current;
        return (
          <div
            key={s.n}
            className={`flex items-center gap-2.5 px-4 py-2.5 text-xs font-medium transition-colors duration-120 ${
              active
                ? "bg-accent text-accent-foreground font-semibold"
                : done
                ? "bg-background text-success"
                : "text-muted-foreground"
            }`}
          >
            {done ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" />
            ) : (
              <span
                className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[2px] border font-mono text-[10px] ${
                  active
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-current"
                }`}
              >
                {s.n}
              </span>
            )}
            <span>{s.label}</span>
          </div>
        );
      })}
    </div>
  );
}

// ─── Step 1: Upload ──────────────────────────────────────────────────────────

type BillLite = {
  id: string;
  cardId: string;
  cycleName: string;
  transactions?: Array<{ statementType?: string | null }>;
};

function Step1Upload({
  banks,
  bills,
  sources,
  setSources,
  parserId,
  setParserId,
  uploadKind,
  setUploadKind,
  selectedCcBillId,
  setSelectedCcBillId,
  onParsed,
}: {
  banks: ReturnType<typeof useAccounts>["banks"];
  bills: BillLite[];
  sources: StatementSource[];
  setSources: (s: StatementSource[]) => void;
  parserId: ParserId | "";
  setParserId: (id: ParserId) => void;
  uploadKind: "" | "cc" | "non_cc";
  setUploadKind: (k: "" | "cc" | "non_cc") => void;
  selectedCcBillId: string;
  setSelectedCcBillId: (id: string) => void;
  onParsed: (meta: HdfcStatementMeta, rows: HdfcRawRow[], fileName: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const [ccBankId, setCcBankId] = useState("");
  const [ccCardId, setCcCardId] = useState("");
  const [nonCcBankId, setNonCcBankId] = useState("");

  const [password, setPassword] = useState("");
  const [requiresPassword, setRequiresPassword] = useState(false);
  const [currentFile, setCurrentFile] = useState<File | null>(null);

  const selectedNonCcBank = banks.find((bank) => bank.id === nonCcBankId);
  const selectedCcBank = banks.find((bank) => bank.id === ccBankId);
  const selectedBank = uploadKind === "cc" ? selectedCcBank : uploadKind === "non_cc" ? selectedNonCcBank : null;
  const ccCards = (selectedCcBank?.cards ?? []).filter((card) => card.type === "credit");
  const nonCcCards = (selectedNonCcBank?.cards ?? []).filter((card) => card.type !== "credit");

  const billsForCard = bills.filter((bill) => bill.cardId === ccCardId);
  const previouslyImportedCycles = billsForCard.filter((bill) =>
    (bill.transactions ?? []).some((tx) => tx.statementType === "credit_card")
  );

  const availableParsers = useMemo(() => {
    if (!selectedBank) return [];
    const bankNameLower = selectedBank.name.toLowerCase();
    const isHdfc = bankNameLower.includes("hdfc");
    const isIcici = bankNameLower.includes("icici");
    const isAxis = bankNameLower.includes("axis");
    const isHsbc = bankNameLower.includes("hsbc");

    return PARSER_CATALOG.filter((parser) => {
      // Bank matching
      if (parser.bankKeyword === "hdfc" && !isHdfc) return false;
      if (parser.bankKeyword === "icici" && !isIcici) return false;
      if (parser.bankKeyword === "axis" && !isAxis) return false;
      if (parser.bankKeyword === "hsbc" && !isHsbc) return false;
      // Flow / statement type matching
      if (uploadKind === "cc" && parser.statementType !== "credit_card") return false;
      if (uploadKind === "non_cc" && parser.statementType !== "bank_account") return false;
      return true;
    });
  }, [uploadKind, selectedBank]);

  // Auto-select or reset parser when available parsers change
  useEffect(() => {
    if (availableParsers.length === 1) {
      if (parserId !== availableParsers[0].id) {
        setParserId(availableParsers[0].id);
      }
    } else if (parserId && !availableParsers.some((p) => p.id === parserId)) {
      setParserId("" as ParserId);
    }
  }, [availableParsers, parserId, setParserId]);

  useEffect(() => {
    setSources([]);
    setSelectedCcBillId("");
    setError("");
  }, [uploadKind, setSelectedCcBillId, setSources]);

  useEffect(() => {
    if (uploadKind !== "cc") return;
    if (!ccBankId || !ccCardId) {
      setSources([]);
      return;
    }
    setSources([{ bankId: ccBankId, cardId: ccCardId, statementType: "credit_card" }]);
  }, [uploadKind, ccBankId, ccCardId, setSources]);

  useEffect(() => {
    if (uploadKind !== "non_cc") return;
    if (!nonCcBankId) {
      setSources([]);
      return;
    }
    const bank = banks.find((b) => b.id === nonCcBankId);
    if (!bank) {
      setSources([]);
      return;
    }
    const mapped = bank.cards
      .filter((card) => card.type !== "credit")
      .map((card) => ({ bankId: bank.id, cardId: card.id, statementType: "bank_account" as StatementType }));
    setSources(mapped);
  }, [uploadKind, nonCcBankId, banks, setSources]);

  // Clear stale validation/parsing errors when parser changes.
  useEffect(() => {
    setError("");
    setRequiresPassword(false);
    setCurrentFile(null);
    setPassword(PARSER_CATALOG.find((parser) => parser.id === parserId)?.defaultPassword ?? "");
  }, [parserId]);

  const handleFile = useCallback(async (file: File, pass?: string) => {
    if (!parserId) {
      setError("Select a parser before uploading a statement.");
      return;
    }

    if (!uploadKind) {
      setError("Select what you want to upload first: CC statement or non-CC bank statement.");
      return;
    }

    if (uploadKind === "cc" && !selectedCcBillId) {
      setError("Select a billing cycle before uploading a CC statement.");
      return;
    }

    if (uploadKind === "non_cc" && sources.length === 0) {
      setError("Select a bank with at least one non-CC source before uploading.");
      return;
    }

    setError("");
    setLoading(true);
    const effectivePassword = pass ?? PARSER_CATALOG.find((parser) => parser.id === parserId)?.defaultPassword;
    setPassword(effectivePassword ?? "");
    try {
      const formData = new FormData();
      formData.append("file", file);
      formData.append("parserId", parserId);
      if (effectivePassword) formData.append("password", effectivePassword);

      const res = await fetch("/api/upload-statement", { method: "POST", body: formData });
      const result = await res.json();

      if (!res.ok) {
        if (res.status === 401 && result.passwordRequired) {
          setRequiresPassword(true);
          setCurrentFile(file);
          throw new Error("This statement is password protected. Enter password to continue.");
        }
        throw new Error(result.error || "Failed to parse statement");
      }

      const rows = (result.rows || []) as HdfcRawRow[];
      const meta = result.meta as HdfcStatementMeta | undefined;
      if (!rows.length) throw new Error("No transactions found for selected parser.");
      if (!meta) throw new Error("Parser did not return statement metadata.");

      onParsed(meta, rows, file.name);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Parse failed");
    } finally {
      setLoading(false);
    }
  }, [onParsed, parserId, selectedCcBillId, sources.length, uploadKind]);

  const canSelectFile =
    !!parserId &&
    !!uploadKind &&
    sources.length > 0 &&
    (uploadKind !== "cc" || !!selectedCcBillId);

  const activeParser = PARSER_CATALOG.find((parser) => parser.id === parserId);

  return (
    <div className="grid gap-5 lg:grid-cols-5">
      {/* Source selection */}
      <Card className="lg:col-span-2">
        <CardHeader className="border-b border-border pb-3">
          <CardTitle className="text-sm font-semibold">Import Type &amp; Source</CardTitle>
          <CardDescription className="space-y-1.5 text-xs">
            <p>Select statement type and target bank/card before uploading.</p>
            <p className="rounded-[2px] border border-border bg-secondary px-2.5 py-1.5 text-[11px] text-muted-foreground">
              <strong className="text-foreground">Rule:</strong> One billing cycle maps to one CC statement import.
            </p>
          </CardDescription>
        </CardHeader>
        <CardContent>
          {banks.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-6 text-center text-muted-foreground">
              <Building2 className="h-6 w-6 opacity-40" />
              <p className="text-xs">No banks configured.</p>
              <Link href="/settings" className="inline-flex items-center rounded-[2px] border border-border bg-background px-2.5 py-1 text-xs font-medium hover:bg-secondary transition-colors">Go to Settings →</Link>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant={uploadKind === "cc" ? "default" : "outline"}
                  className="h-9 text-xs gap-1.5"
                  onClick={() => {
                    setUploadKind("cc");
                    setNonCcBankId("");
                  }}
                >
                  <CreditCard className="h-3.5 w-3.5" />
                  CC Statement
                </Button>
                <Button
                  type="button"
                  variant={uploadKind === "non_cc" ? "default" : "outline"}
                  className="h-9 text-xs gap-1.5"
                  onClick={() => {
                    setUploadKind("non_cc");
                    setCcBankId("");
                    setCcCardId("");
                  }}
                >
                  <Landmark className="h-3.5 w-3.5" />
                  Bank Statement
                </Button>
              </div>

              {uploadKind === "cc" && (
                <div className="space-y-3 rounded-[2px] border border-border bg-secondary p-3.5">
                  <p className="text-xs font-semibold text-foreground">Credit Card Flow</p>
                  <p className="text-[11px] text-muted-foreground -mt-2">Select bank, credit card, then billing cycle.</p>
                  <Select value={ccBankId} onValueChange={(value) => { setCcBankId(value ?? ""); setCcCardId(""); setSelectedCcBillId(""); }}>
                    <SelectTrigger className="h-8 w-full text-xs">
                      <SelectValue placeholder="Select bank">
                        {selectedCcBank?.name}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {banks.filter((bank) => bank.cards.some((card) => card.type === "credit")).map((bank) => (
                        <SelectItem key={bank.id} value={bank.id} className="text-xs">{bank.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Select value={ccCardId} onValueChange={(value) => { setCcCardId(value ?? ""); setSelectedCcBillId(""); }}>
                    <SelectTrigger className="h-8 w-full text-xs" disabled={!ccBankId}>
                      <SelectValue placeholder="Select credit card">
                        {ccCards.find((card) => card.id === ccCardId)?.nickname}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {ccCards.map((card) => (
                        <SelectItem key={card.id} value={card.id} className="text-xs">
                          {card.nickname} {card.last4 ? `(•${card.last4})` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Select value={selectedCcBillId} onValueChange={(value) => setSelectedCcBillId(value ?? "")}>
                    <SelectTrigger className="h-8 w-full text-xs" disabled={!ccCardId}>
                      <SelectValue placeholder="Link billing cycle">
                        {billsForCard.find((bill) => bill.id === selectedCcBillId)?.cycleName}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {billsForCard.map((bill) => (
                        <SelectItem key={bill.id} value={bill.id} className="text-xs">
                          {bill.cycleName}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  {ccCardId && billsForCard.length === 0 && (
                    <p className="rounded-[2px] border border-[#e0bf00]/60 bg-[#fffbc2] px-2.5 py-1.5 text-[11px] text-[#614e00] dark:bg-[#2e2600] dark:text-[#faf1a3]">
                      No billing cycle found for this card. Create a cycle in Bills and retry.
                    </p>
                  )}

                  {ccCardId && previouslyImportedCycles.length > 0 && (
                    <p className="rounded-[2px] border border-border bg-background px-2.5 py-1.5 text-[11px] text-muted-foreground">
                      {previouslyImportedCycles.length} cycle(s) already have imported CC rows. Duplicates are skipped by ref no on save.
                    </p>
                  )}
                </div>
              )}

              {uploadKind === "non_cc" && (
                <div className="space-y-3 rounded-[2px] border border-border bg-secondary p-3.5">
                  <p className="text-xs font-semibold text-foreground">Bank Account Flow</p>
                  <p className="text-[11px] text-muted-foreground -mt-2">Choose one bank. All debit/UPI sources for it are included.</p>
                  <Select value={nonCcBankId} onValueChange={(value) => setNonCcBankId(value ?? "")}>
                    <SelectTrigger className="h-8 w-full text-xs">
                      <SelectValue placeholder="Select bank">
                        {selectedNonCcBank?.name}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {banks.filter((bank) => bank.cards.some((card) => card.type !== "credit")).map((bank) => (
                        <SelectItem key={bank.id} value={bank.id} className="text-xs">{bank.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  {nonCcBankId && (
                    <div className="rounded-[2px] border border-border bg-background p-2.5">
                      <p className="mb-1 text-[11px] font-semibold text-muted-foreground">Included sources</p>
                      {nonCcCards.length === 0 ? (
                        <p className="text-[11px] text-warning">No non-CC sources configured for this bank.</p>
                      ) : (
                        nonCcCards.map((card) => (
                          <p key={card.id} className="text-[11px] leading-5 text-muted-foreground">
                            {card.nickname} {card.last4 ? `•${card.last4}` : ""}
                          </p>
                        ))
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* File upload */}
      <Card className="lg:col-span-3 transition-colors hover:border-input"
        onClick={() => !requiresPassword && canSelectFile && inputRef.current?.click()}>
        <CardContent className="p-6">
          <div className="grid gap-6 md:grid-cols-[1.1fr_0.9fr] items-start">
            <div className="space-y-4">
              <div className="w-full max-w-sm" onClick={e => e.stopPropagation()}>
                <p className="mb-1.5 text-left text-xs font-semibold text-foreground">Parser</p>
                <Select
                  value={parserId}
                  onValueChange={(v) => v && setParserId(v as ParserId)}
                  disabled={availableParsers.length === 0}
                >
                  <SelectTrigger className="h-9 w-full bg-background text-xs">
                    <SelectValue placeholder={
                      !uploadKind
                        ? "Select upload type first"
                        : !selectedBank
                        ? "Select bank first"
                        : availableParsers.length === 0
                        ? "No parser for selected bank"
                        : "Choose parser"
                    }>
                      {activeParser?.label}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {availableParsers.map((parser) => (
                      <SelectItem key={parser.id} value={parser.id} className="text-xs">
                        {parser.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {activeParser && (
                  <p className="mt-1.5 text-left font-mono text-[11px] text-muted-foreground">
                    {activeParser.label} · {activeParser.supportedExtensions.join(", ")}
                  </p>
                )}
                {activeParser?.defaultPassword && (
                  <p className="mt-1.5 text-left text-[11px] text-muted-foreground">
                    Default PDF password: <code className="font-mono text-foreground">{activeParser.defaultPassword}</code>
                  </p>
                )}
              </div>

              {requiresPassword ? (
                <div className="w-full max-w-sm space-y-3" onClick={e => e.stopPropagation()}>
                  <div className="rounded-[2px] border border-[#e0bf00]/60 bg-[#fffbc2] p-4 text-left text-[#614e00] dark:bg-[#2e2600]/60 dark:text-[#faf1a3]">
                    <p className="mb-3 flex items-center gap-2 text-xs font-semibold">
                      <Lock className="h-4 w-4" /> Password Required
                    </p>
                    <Input type={activeParser?.defaultPassword ? "text" : "password"} placeholder="Enter PDF password" value={password} onChange={e => setPassword(e.target.value)} />
                    <Button className="mt-3 w-full" onClick={() => handleFile(currentFile!, password)}>Unlock &amp; Parse PDF</Button>
                    <Button variant="ghost" className="mt-1 w-full text-xs" onClick={() => { setRequiresPassword(false); setCurrentFile(null); }}>Cancel</Button>
                  </div>
                  {error && <p className="flex items-center gap-1 text-xs text-destructive"><AlertCircle className="h-3 w-3" />{error}</p>}
                </div>
              ) : (
                <div className="rounded-[2px] border border-border bg-secondary p-4 text-left">
                  <p className="mb-2 text-xs font-semibold text-foreground">Ready-To-Import Summary</p>
                  <p className="text-[11px] text-muted-foreground">Flow: <span className="font-mono font-medium text-foreground">{uploadKind === "cc" ? "CC Statement" : uploadKind === "non_cc" ? "Non-CC Bank Statement" : "Not selected"}</span></p>
                  <p className="mt-1 text-[11px] text-muted-foreground">Sources: <span className="font-mono font-medium text-foreground">{sources.length}</span></p>
                  {uploadKind === "cc" && (
                    <p className="mt-1 text-[11px] text-muted-foreground">Billing cycle: <span className="font-mono font-medium text-foreground">{selectedCcBillId ? (billsForCard.find((bill) => bill.id === selectedCcBillId)?.cycleName || "Linked") : "Not selected"}</span></p>
                  )}
                  {sources.length > 0 && (
                    <div className="mt-2.5 space-y-1 border-t border-border pt-2">
                      {sources.map((s, i) => {
                        const b = banks.find((bank) => bank.id === s.bankId);
                        const c = b?.cards.find((card) => card.id === s.cardId);
                        return (
                          <p key={i} className="font-mono text-[10px] leading-5 text-muted-foreground">
                            {b?.name} · {c?.nickname} ({s.statementType === "bank_account" ? "Bank" : "CC"})
                          </p>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="flex min-h-[280px] cursor-pointer flex-col items-center justify-center rounded-[2px] border border-dashed border-input bg-secondary/60 p-6 text-center transition-colors hover:border-primary/60 hover:bg-secondary"
              onClick={() => !requiresPassword && canSelectFile && inputRef.current?.click()}>
              <input ref={inputRef} type="file" accept=".txt,.text,.xls,.xlsx,.pdf" className="hidden"
                onChange={e => e.target.files?.[0] && handleFile(e.target.files[0])} />
              {loading ? (
                <div className="space-y-3">
                  <Loader2 className="mx-auto h-8 w-8 animate-spin text-primary" />
                  <p className="text-xs font-medium">Parsing statement…</p>
                </div>
              ) : (
                <>
                  <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-[2px] border border-primary/30 bg-accent">
                    <FileUp className="h-4 w-4 text-primary" />
                  </div>
                  <div className="mt-3">
                    <p className="text-sm font-semibold">Drop statement file here</p>
                    <p className="mt-1 text-xs text-muted-foreground">Select flow, source, and parser on the left.</p>
                  </div>
                  <Button size="sm" className="mt-4" onClick={e => {
                    e.stopPropagation();
                    if (inputRef.current) {
                      inputRef.current.value = "";
                      inputRef.current.click();
                    }
                  }} disabled={!canSelectFile}>
                    {!uploadKind ? "Select upload type first" : sources.length === 0 ? "Select sources first" : !parserId ? "Select parser first" : uploadKind === "cc" && !selectedCcBillId ? "Select billing cycle" : "Select File"}
                  </Button>
                  {error && <p className="mt-2 flex items-center gap-1 text-xs text-destructive"><AlertCircle className="h-3 w-3" />{error}</p>}
                </>
              )}
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

// ─── Step 2: Validate metadata ───────────────────────────────────────────────

const CLASSIFICATION_METAS = [
  {
    id: "transport_upi_150_250",
    label: "Transport Meta",
    hint: "UPI transactions in the INR 150-250 range with unclear narration/purpose are likely Transport.",
  },
] as const;

function Step2Validate({
  meta,
  rowCount,
  duplicates,
  selectedMetaIds,
  onToggleMeta,
  onConfirm,
  onOpenPromptMode,
}: {
  meta: HdfcStatementMeta;
  rowCount: number;
  duplicates: string[];
  selectedMetaIds: string[];
  onToggleMeta: (metaId: string) => void;
  onConfirm: () => void;
  onOpenPromptMode: () => void;
}) {
  const expectedTotal = meta.drCount + meta.crCount;
  const countMatch = rowCount === expectedTotal;

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-sm font-semibold">Statement Preview</CardTitle>
          <CardDescription className="text-xs">Verify these details match your statement before classifying.</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
            {[
              { label: "Period", value: `${meta.startDate} → ${meta.endDate}` },
              { label: "Opening Balance", value: formatINR(meta.openingBalance) },
              { label: "Closing Balance", value: formatINR(meta.closingBalance) },
              { label: "Account", value: `••••${meta.accountNo.slice(-4)}` },
            ].map(item => (
              <div key={item.label} className="rounded-lg bg-muted/40 p-3">
                <p className="text-[10px] font-medium text-muted-foreground mb-0.5">{item.label}</p>
                <p className="text-sm font-semibold">{item.value}</p>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
            <div className="rounded-lg bg-destructive/5 border border-destructive/20 p-3">
              <p className="text-[10px] text-muted-foreground mb-0.5">Total Debits</p>
              <p className="text-sm font-semibold text-destructive">−{formatINR(meta.totalDebits)}</p>
              <p className="text-[10px] text-muted-foreground">{meta.drCount} transactions</p>
            </div>
            <div className="rounded-lg bg-emerald-50 border border-emerald-100 p-3">
              <p className="text-[10px] text-muted-foreground mb-0.5">Total Credits</p>
              <p className="text-sm font-semibold text-emerald-600">+{formatINR(meta.totalCredits)}</p>
              <p className="text-[10px] text-muted-foreground">{meta.crCount} transactions</p>
            </div>
            <div className={`rounded-lg border p-3 ${countMatch ? "bg-emerald-50 border-emerald-100" : "bg-amber-50 border-amber-100"}`}>
              <p className="text-[10px] text-muted-foreground mb-0.5">Rows Parsed</p>
              <p className={`text-sm font-semibold ${countMatch ? "text-emerald-600" : "text-amber-600"}`}>{rowCount}</p>
              <p className="text-[10px] text-muted-foreground">Expected: {expectedTotal}</p>
            </div>
            <div className={`rounded-lg border p-3 ${duplicates.length === 0 ? "bg-muted/40" : "bg-amber-50 border-amber-100"}`}>
              <p className="text-[10px] text-muted-foreground mb-0.5">Duplicates</p>
              <p className={`text-sm font-semibold ${duplicates.length > 0 ? "text-amber-600" : ""}`}>{duplicates.length}</p>
              <p className="text-[10px] text-muted-foreground">{duplicates.length > 0 ? "Will be skipped" : "None found"}</p>
            </div>
          </div>

          {duplicates.length > 0 && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 p-3 mb-4 text-xs text-amber-700">
              <p className="font-semibold flex items-center gap-1.5"><AlertTriangle className="h-3.5 w-3.5" />Duplicate transactions detected</p>
              <p className="mt-1">These ref numbers already exist and will be skipped: {duplicates.slice(0, 3).join(", ")}{duplicates.length > 3 ? ` +${duplicates.length - 3} more` : ""}</p>
            </div>
          )}

          {!countMatch && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 p-3 mb-4 text-xs text-amber-700">
              <AlertTriangle className="h-3.5 w-3.5 inline mr-1" />
              Row count mismatch — some transactions may have wrapped oddly. You can still proceed; review them in step 4.
            </div>
          )}

          <div className="rounded-lg border bg-muted/25 p-3 mb-4">
            <p className="text-xs font-semibold mb-2">Classification Metas (optional)</p>
            <p className="text-[11px] text-muted-foreground mb-2">
              Selected metas are injected into the AI classifier prompt for this import.
            </p>
            <div className="space-y-2">
              {CLASSIFICATION_METAS.map((metaItem) => {
                const selected = selectedMetaIds.includes(metaItem.id);
                return (
                  <button
                    key={metaItem.id}
                    type="button"
                    onClick={() => onToggleMeta(metaItem.id)}
                    className={`w-full text-left rounded-md border px-3 py-2 transition-colors ${selected ? "border-primary bg-primary/10" : "border-border bg-background hover:bg-muted/40"}`}
                  >
                    <p className="text-xs font-medium">{metaItem.label}</p>
                    <p className="text-[11px] text-muted-foreground mt-0.5">{metaItem.hint}</p>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={onConfirm} className="gap-2">
              Looks good — Classify with AI <ChevronRight className="h-4 w-4" />
            </Button>
            <Button variant="outline" onClick={onOpenPromptMode} className="gap-2 border-purple-200 text-purple-700 hover:bg-purple-50">
              <Sparkles className="h-4 w-4 text-purple-600" />
              Prompt Output Mode (Copy / Paste LLM)
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

// ─── Step 3: Classify (progress) ─────────────────────────────────────────────

function Step3Classify({
  progress,
  total,
  current,
  onOpenPromptMode,
}: {
  progress: number;
  total: number;
  current: string;
  onOpenPromptMode?: () => void;
}) {
  return (
    <Card>
      <CardContent className="flex flex-col items-center justify-center py-16 text-center space-y-5">
        <div className="relative">
          <Loader2 className="h-10 w-10 animate-spin text-primary" />
        </div>
        <div>
          <p className="text-sm font-semibold">Classifying transactions with AI…</p>
          <p className="text-xs text-muted-foreground mt-1">{current}</p>
        </div>
        <div className="w-64 space-y-1.5">
          <Progress value={(progress / total) * 100} className="h-1.5" />
          <p className="text-xs text-muted-foreground">{progress} / {total} rows</p>
        </div>
        {onOpenPromptMode && (
          <div className="pt-2">
            <Button variant="ghost" size="sm" onClick={onOpenPromptMode} className="text-xs text-muted-foreground hover:text-purple-600 gap-1.5">
              <Sparkles className="h-3.5 w-3.5" />
              Rate limit or want to use your own LLM? Switch to Prompt Mode →
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ─── Prompt Output Mode Dialog ───────────────────────────────────────────────

function PromptModeDialog({
  open,
  onOpenChange,
  promptText,
  rawRowsCount,
  onApplyClassification,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  promptText: string;
  rawRowsCount: number;
  onApplyClassification: (classified: ClassifiedRow[]) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [pasted, setPasted] = useState("");
  const [parseResult, setParseResult] = useState<{ success: boolean; data: ClassifiedRow[]; error?: string } | null>(null);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(promptText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // Fallback in case clipboard permissions are restricted
    }
  };

  const handlePastedChange = (val: string) => {
    setPasted(val);
    if (!val.trim()) {
      setParseResult(null);
      return;
    }
    const res = parseClassifiedJson(val);
    setParseResult(res);
  };

  const handleApply = () => {
    if (!parseResult || !parseResult.success || parseResult.data.length === 0) return;
    onApplyClassification(parseResult.data);
    onOpenChange(false);
    setPasted("");
    setParseResult(null);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[90vh] flex flex-col p-6 overflow-hidden">
        <DialogHeader className="pb-2 border-b">
          <DialogTitle className="flex items-center gap-2 text-base font-bold text-foreground">
            <Sparkles className="h-5 w-5 text-purple-600" />
            Prompt Output Mode (External LLM Classification)
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            Copy the pre-structured prompt into ChatGPT, Claude, DeepSeek, Gemini, or a local model, then paste the returned JSON array below to apply classifications.
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto space-y-5 py-3 pr-1">
          {/* Step 1: Copy Prompt */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                <span className="flex h-5 w-5 items-center justify-center rounded-full bg-purple-100 text-purple-700 text-[10px] font-bold">1</span>
                Copy Prompt for LLM ({rawRowsCount} transactions)
              </label>
              <Button size="sm" variant={copied ? "secondary" : "outline"} onClick={handleCopy} className="h-7 text-xs gap-1.5">
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? "Copied to Clipboard!" : "Copy Prompt"}
              </Button>
            </div>
            <textarea
              readOnly
              value={promptText}
              rows={6}
              className="w-full text-xs font-mono bg-muted/40 border rounded-md p-3 select-all focus:outline-none focus:ring-1 focus:ring-primary resize-y"
            />
          </div>

          {/* Step 2: Paste Output */}
          <div className="space-y-2">
            <label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-purple-100 text-purple-700 text-[10px] font-bold">2</span>
              Paste LLM Response (JSON Array)
            </label>
            <textarea
              placeholder={`Paste the JSON output from your LLM here (e.g. [\n  { "refNo": "...", "transactionType": "spend", "category": "Food", "paymentMethod": "UPI", "confidence": 0.95 }\n])`}
              value={pasted}
              onChange={(e) => handlePastedChange(e.target.value)}
              rows={7}
              className="w-full text-xs font-mono bg-background border rounded-md p-3 focus:outline-none focus:ring-2 focus:ring-primary resize-y"
            />

            {/* Validation Feedback */}
            {parseResult && (
              <div>
                {parseResult.success ? (
                  <div className="rounded-md bg-emerald-50 border border-emerald-200 p-2.5 flex items-center gap-2 text-xs text-emerald-700">
                    <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                    <span>
                      <strong>Valid JSON!</strong> Parsed <strong>{parseResult.data.length}</strong> classified transaction entries.
                    </span>
                  </div>
                ) : (
                  <div className="rounded-md bg-destructive/10 border border-destructive/20 p-2.5 flex items-center gap-2 text-xs text-destructive">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>
                      <strong>JSON Syntax Issue:</strong> {parseResult.error}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        <DialogFooter className="pt-3 border-t flex items-center justify-between sm:justify-between">
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={handleApply}
            disabled={!parseResult?.success || parseResult.data.length === 0}
            className="gap-2"
          >
            Apply Classification & Review <ChevronRight className="h-4 w-4" />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ─── Step 4: Review & Annotate ───────────────────────────────────────────────

const TX_TYPE_COLORS: Record<string, string> = {
  spend: "text-foreground",
  income: "text-emerald-600",
  cc_settlement: "text-amber-600",
  investment: "text-violet-600",
  transfer: "text-blue-600",
  refund: "text-emerald-500",
  adjustment: "text-sky-600",
  excluded: "text-slate-500",
};

const TX_TYPE_LABELS: Record<string, string> = {
  spend: "Spend",
  income: "Income",
  income_debit: "Income Debit",
  cc_settlement: "CC Settle",
  investment: "Invest",
  transfer_in: "Transfer In",
  transfer_out: "Transfer Out",
  refund: "Refund",
  refund_settlement: "Refund Settle",
  adjustment: "Adjustment",
  excluded: "Excluded",
};

const SPLIT_STATUS_LABELS: Record<NonNullable<Transaction["splitStatus"]>, string> = {
  none: "Not Split",
  to_split: "To Split",
  splitwise_logged: "On Splitwise",
  settled: "Cleared",
};

function Step4Review({ transactions, bills, banks, onUpdate, onBillCreated, onNext }: {
  transactions: Transaction[];
  bills: any[];
  banks: ReturnType<typeof useAccounts>["banks"];
  onUpdate: (id: string, patch: Partial<Transaction>) => void;
  onBillCreated: (bill: any) => void;
  onNext: () => void;
}) {
  const [search, setSearch] = useState("");
  const [filterType, setFilterType] = useState<string>("all");
  const [filterAnnotated, setFilterAnnotated] = useState<string>("all");

  const [isCreateBillDialogOpen, setIsCreateBillDialogOpen] = useState(false);
  const [targetTxId, setTargetTxId] = useState<string>("");
  const [newBillCardId, setNewBillCardId] = useState("");
  const [newBillCycleName, setNewBillCycleName] = useState("");
  const [newBillAmount, setNewBillAmount] = useState("");
  const [newBillError, setNewBillError] = useState("");
  const [isCreatingBill, setIsCreatingBill] = useState(false);

  const creditCards = banks
    .flatMap((b) => b.cards.filter((c) => c.type === "credit").map((c) => ({ ...c, bankName: b.name })))
    .sort((a, b) => `${a.bankName}-${a.nickname}`.localeCompare(`${b.bankName}-${b.nickname}`));

  const openCreateBillDialog = (tx: Transaction) => {
    setTargetTxId(tx.id);
    setNewBillCardId(tx.cardId ?? "");
    setNewBillCycleName("");
    setNewBillAmount(Math.abs(tx.amount).toString());
    setNewBillError("");
    setIsCreateBillDialogOpen(true);
  };

  const createBillFromClassification = async () => {
    if (!newBillCardId || !newBillCycleName || !newBillAmount) {
      setNewBillError("Credit card, cycle name, and bill amount are required.");
      return;
    }

    setNewBillError("");
    setIsCreatingBill(true);
    try {
      const res = await fetch("/api/bills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cardId: newBillCardId,
          cycleName: newBillCycleName,
          billAmount: parseFloat(newBillAmount) || 0,
        }),
      });

      const bill = await res.json();
      if (!res.ok) {
        setNewBillError(bill.error || "Failed to create billing cycle.");
        return;
      }

      onBillCreated(bill);
      if (targetTxId) {
        onUpdate(targetTxId, { linkedBillId: bill.id, annotated: true });
      }
      setIsCreateBillDialogOpen(false);
    } catch {
      setNewBillError("An unexpected error occurred while creating the billing cycle.");
    } finally {
      setIsCreatingBill(false);
    }
  };

  const unannotated = transactions.filter(t => !t.annotated).length;
  const lowConf = transactions.filter(t => (t.confidence ?? 1) < 0.75 && !t.annotated).length;

  const filtered = transactions.filter(t => {
    if (search && !t.narration.toLowerCase().includes(search.toLowerCase()) && !(t.category ?? "").toLowerCase().includes(search.toLowerCase())) return false;
    if (filterType !== "all" && t.transactionType !== filterType) return false;
    if (filterAnnotated === "unannotated" && t.annotated) return false;
    if (filterAnnotated === "low_conf" && ((t.confidence ?? 1) >= 0.75 || t.annotated)) return false;
    return true;
  });

  // Totals (Neutral labeling during import before confirm)
  const totalOutgoing = transactions.filter(t => t.amount < 0).reduce((s, t) => s + Math.abs(t.amount), 0);
  const totalIncoming = transactions.filter(t => t.amount >= 0).reduce((s, t) => s + Math.abs(t.amount), 0);
  const totalCC = transactions.filter(t => t.transactionType === "cc_settlement").reduce((s, t) => s + Math.abs(t.amount), 0);
  const totalInvest = transactions.filter(t => t.transactionType === "investment").reduce((s, t) => s + Math.abs(t.amount), 0);
  const includedRows = transactions.filter(t => t.transactionType !== "excluded");
  const includedNet = includedRows.reduce((s, t) => s - t.amount, 0);

  return (
    <div className="space-y-4">
      <Card className="border-dashed border-primary/30 bg-primary/3">
        <CardContent className="p-4 flex gap-3">
          <Info className="h-4 w-4 text-primary mt-0.5 shrink-0" />
          <p className="text-xs text-muted-foreground">
            Mark expenses you plan to split on Splitwise. When you receive the settlement payment,
            SpendUp will match it and reduce your net spend for that transaction automatically.
          </p>
        </CardContent>
      </Card>

      {/* Summary totals */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        {[
          { label: "Outgoing", value: totalOutgoing, color: "text-foreground", icon: <ArrowDownRight className="h-3.5 w-3.5" /> },
          { label: "Incoming", value: totalIncoming, color: "text-emerald-600", icon: <ArrowUpRight className="h-3.5 w-3.5" /> },
          { label: "CC Payments", value: totalCC, color: "text-amber-600", icon: <AlertTriangle className="h-3.5 w-3.5" /> },
          { label: "Investments", value: totalInvest, color: "text-violet-600", icon: <RefreshCw className="h-3.5 w-3.5" /> },
          {
            label: "Included Net",
            value: includedNet,
            color: includedNet >= 0 ? "text-foreground" : "text-emerald-600",
            icon: <CheckCircle2 className="h-3.5 w-3.5" />,
            subLabel: `${includedRows.length} non-excluded`,
          },
        ].map(item => (
          <Card key={item.label}>
            <CardContent className="p-4">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs text-muted-foreground">{item.label}</span>
                <span className={item.color}>{item.icon}</span>
              </div>
              <p className={`text-lg font-semibold ${item.color}`}>
                {item.value >= 0 ? formatINR(item.value) : `-${formatINR(item.value)}`}
              </p>
              {"subLabel" in item && item.subLabel && (
                <p className="text-[10px] text-muted-foreground mt-1">{item.subLabel}</p>
              )}
            </CardContent>
          </Card>
        ))}
      </div>

      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-sm font-semibold">Review Transactions</CardTitle>
              <CardDescription className="text-xs">
                {unannotated > 0 ? <span className="text-amber-600 font-medium">{unannotated} unannotated</span> : <span className="text-emerald-600 font-medium">All annotated ✓</span>}
                {lowConf > 0 && <span className="ml-2 text-amber-500">· {lowConf} need review</span>}
              </CardDescription>
            </div>
            <Button onClick={onNext} disabled={unannotated > 0} className="gap-2">
              <CheckCircle2 className="h-4 w-4" /> Save to Ledger
            </Button>
          </div>
          {/* Filters */}
          <div className="flex flex-wrap gap-2 pt-2">
            <div className="relative">
              <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
              <Input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search…" className="h-8 pl-8 w-48 text-xs" />
            </div>
            <Select value={filterType} onValueChange={(v) => v && setFilterType(v)}>
              <SelectTrigger className="h-8 w-36 text-xs"><SelectValue placeholder="Type" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All types</SelectItem>
                {Object.entries(TX_TYPE_LABELS).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
              </SelectContent>
            </Select>
            <Select value={filterAnnotated} onValueChange={(v) => v && setFilterAnnotated(v)}>
              <SelectTrigger className="h-8 w-40 text-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All</SelectItem>
                <SelectItem value="unannotated">Unannotated</SelectItem>
                <SelectItem value="low_conf">Low confidence</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent border-y">
                <TableHead className="text-xs">Date</TableHead>
                <TableHead className="text-xs">Narration</TableHead>
                <TableHead className="text-xs">Comment</TableHead>
                <TableHead className="text-xs">Source Card</TableHead>
                <TableHead className="text-xs">Type</TableHead>
                <TableHead className="text-xs">Category</TableHead>
                <TableHead className="text-xs">Conf.</TableHead>
                <TableHead className="text-xs text-right">Amount</TableHead>
                <TableHead className="text-xs text-center pr-5">Split?</TableHead>
                <TableHead className="text-xs text-center pr-5">Exclude</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map(tx => {
                const needsReview = (tx.confidence ?? 1) < 0.75 && !tx.annotated;
                return (
                  <TableRow key={tx.id} className={needsReview ? "bg-amber-50/40" : ""}>
                    <TableCell className="pl-5 text-xs font-mono text-muted-foreground whitespace-nowrap">{tx.date}</TableCell>
                    <TableCell className="max-w-[260px]">
                      <p className="text-xs font-medium truncate">{tx.narration}</p>
                      {tx.refNo && <p className="text-[10px] text-muted-foreground font-mono">{tx.refNo}</p>}
                    </TableCell>
                    <TableCell>
                      <Input
                        value={tx.comment ?? ""}
                        onChange={(e) => onUpdate(tx.id, { comment: e.target.value })}
                        placeholder={tx.splitStatus === "to_split" || tx.splitStatus === "splitwise_logged" ? "Split note..." : "Add note..."}
                        className="h-7 w-40 text-[10px]"
                      />
                    </TableCell>
                    <TableCell>
                      {tx.statementType === "credit_card" ? (
                        <div className="h-7 px-2 py-1 flex items-center text-[10px] font-medium text-muted-foreground bg-muted/40 rounded border border-transparent whitespace-nowrap">
                          {banks.find(b => b.id === tx.bankId)?.cards.find(c => c.id === tx.cardId)?.nickname || "Credit Card"}
                        </div>
                      ) : (
                        <Select value={tx.cardId ?? "none"} onValueChange={v => v && onUpdate(tx.id, { cardId: v === "none" ? undefined : v, annotated: true })}>
                          <SelectTrigger className="h-7 w-24 text-[10px] border-none shadow-none bg-muted/40 hover:bg-muted">
                            <SelectValue>
                              {tx.cardId && tx.cardId !== "none" 
                                ? banks.find(b => b.id === tx.bankId)?.cards.find(c => c.id === tx.cardId)?.nickname || "Unknown"
                                : "Unknown Source"}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none" className="text-[10px]">Unknown Source</SelectItem>
                            {banks.find(b => b.id === tx.bankId)?.cards.filter(c => c.type !== "credit").map(c => (
                              <SelectItem key={c.id} value={c.id} className="text-[10px]">
                                {c.nickname} {c.last4 && `(•${c.last4})`}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                    </TableCell>
                    <TableCell>
                      <div className="space-y-1">
                        <Select
                          value={tx.transactionType}
                          onValueChange={(v) => {
                            if (!v) return;
                            const nextType = v as Transaction["transactionType"];
                            onUpdate(tx.id, {
                              transactionType: nextType,
                              linkedBillId: nextType === "cc_settlement" ? tx.linkedBillId : undefined,
                              annotated: true,
                            });
                          }}
                        >
                          <SelectTrigger className="h-7 w-28 text-[10px] border-none shadow-none bg-muted/40 hover:bg-muted flex-shrink-0">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {Object.entries(TX_TYPE_LABELS).map(([k, v]) => <SelectItem key={k} value={k} className="text-[10px]">{v}</SelectItem>)}
                          </SelectContent>
                        </Select>
                        {tx.transactionType === "cc_settlement" && (
                          <div className="flex items-center gap-1.5">
                            <Select value={(tx.linkedBillId || "none") as string} onValueChange={v => v && onUpdate(tx.id, { linkedBillId: v === "none" ? undefined : v, annotated: true })}>
                              <SelectTrigger className="h-6 w-28 text-[9px] bg-amber-50 text-amber-900 border-amber-200">
                                <SelectValue placeholder="Link Bill...">
                                  {tx.linkedBillId ? bills.find((b) => b.id === tx.linkedBillId)?.cycleName : "Not linked"}
                                </SelectValue>
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="none" className="text-[9px]">Not linked</SelectItem>
                                {bills.map(b => (
                                  <SelectItem key={b.id} value={b.id} className="text-[9px]">{b.cycleName}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <Button
                              variant="outline"
                              size="sm"
                              className="h-6 px-2 text-[9px]"
                              onClick={() => openCreateBillDialog(tx)}
                            >
                              + Cycle
                            </Button>
                          </div>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>
                      <Select value={tx.category ?? "Other"} onValueChange={v => v && onUpdate(tx.id, { category: v as Category, annotated: true })}>
                        <SelectTrigger className="h-7 w-28 text-[10px] border-none shadow-none bg-muted/40 hover:bg-muted">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {CATEGORIES.map(c => <SelectItem key={c} value={c} className="text-xs">{c}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </TableCell>
                    <TableCell>
                      {tx.confidence != null ? (
                        <div className="flex items-center gap-1.5">
                          <div className="h-1 w-10 rounded-full bg-muted overflow-hidden">
                            <div className="h-full rounded-full" style={{ width: `${tx.confidence * 100}%`, backgroundColor: tx.confidence >= 0.75 ? "hsl(var(--primary))" : "#f59e0b" }} />
                          </div>
                          <span className={`text-[10px] ${tx.confidence < 0.75 ? "text-amber-500" : "text-muted-foreground"}`}>{Math.round(tx.confidence * 100)}%</span>
                        </div>
                      ) : (
                        <span className="text-[10px] text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className={`text-xs text-right tabular-nums ${tx.amount >= 0 ? "text-emerald-600 p-0" : "text-foreground"} ${tx.splitStatus === "to_split" ? "font-bold text-violet-700 font-mono" : "font-medium"}`}>
                      {tx.amount >= 0 ? "+" : "−"}{formatINR(tx.amount)}
                    </TableCell>
                    <TableCell className="text-center pr-5">
                      {tx.transactionType === "spend" ? (
                        <button
                          onClick={() => onUpdate(tx.id, { splitStatus: tx.splitStatus === "to_split" ? "none" : "to_split" })}
                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[10px] font-medium transition-colors ${
                            tx.splitStatus === "to_split"
                              ? "bg-violet-600 text-white border-violet-600"
                              : "border-border text-muted-foreground hover:border-violet-400 hover:text-violet-600"
                          }`}
                        >
                          <Scissors className="h-3 w-3" />
                          {tx.splitStatus === "to_split" ? "To Split" : "Split"}
                        </button>
                      ) : (
                        <span className="text-[10px] text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="text-center pr-5">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={tx.transactionType === "excluded"}
                        aria-label={tx.transactionType === "excluded" ? "Included" : "Excluded"}
                        onClick={() =>
                          onUpdate(tx.id, {
                            transactionType: tx.transactionType === "excluded" ? "spend" : "excluded",
                            splitStatus: "none",
                            annotated: true,
                          })
                        }
                        className={`relative inline-flex h-7 w-12 items-center rounded-full border p-1 transition-colors ${
                          tx.transactionType === "excluded"
                            ? "bg-slate-700 border-slate-700"
                            : "bg-muted border-border hover:border-slate-400"
                        }`}
                      >
                        <span
                          className={`h-5 w-5 rounded-full bg-background shadow-sm transition-transform ${
                            tx.transactionType === "excluded" ? "translate-x-5" : "translate-x-0"
                          }`}
                        />
                      </button>
                    </TableCell>
                  </TableRow>
                );
              })}
              {filtered.length === 0 && (
                <TableRow><TableCell colSpan={10} className="h-16 text-center text-xs text-muted-foreground">No matching transactions</TableCell></TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Dialog open={isCreateBillDialogOpen} onOpenChange={setIsCreateBillDialogOpen}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle>Create Billing Cycle</DialogTitle>
            <DialogDescription>
              Create and immediately link a billing cycle for this CC settlement transaction.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-1">
            <div>
              <p className="text-xs font-medium mb-1">Credit Card</p>
                <Select value={newBillCardId} onValueChange={(value) => setNewBillCardId(value ?? "")}>
                <SelectTrigger className="h-9 text-xs">
                  <SelectValue placeholder="Select credit card">
                    {creditCards.find((card) => card.id === newBillCardId)?.bankName} {creditCards.find((card) => card.id === newBillCardId)?.nickname ? `· ${creditCards.find((card) => card.id === newBillCardId)?.nickname}` : ""}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {creditCards.map((card) => (
                    <SelectItem key={card.id} value={card.id} className="text-xs">
                      {card.bankName} · {card.nickname} {card.last4 ? `(•${card.last4})` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div>
              <p className="text-xs font-medium mb-1">Cycle Name</p>
              <Input
                placeholder="e.g. Mar 2026"
                value={newBillCycleName}
                onChange={(e) => setNewBillCycleName(e.target.value)}
                className="h-9 text-sm"
              />
            </div>

            <div>
              <p className="text-xs font-medium mb-1">Bill Amount</p>
              <Input
                type="number"
                placeholder="25000"
                value={newBillAmount}
                onChange={(e) => setNewBillAmount(e.target.value)}
                className="h-9 text-sm"
              />
            </div>

            {newBillError && (
              <p className="text-xs text-destructive">{newBillError}</p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsCreateBillDialogOpen(false)}>Cancel</Button>
            <Button onClick={createBillFromClassification} disabled={isCreatingBill}>
              {isCreatingBill ? "Creating..." : "Create & Link"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}


// ─── Main page ────────────────────────────────────────────────────────────────

export default function ImportPage() {
  const { banks, loaded } = useAccounts();
  const [activeTab, setActiveTab] = useState<"import" | "split_tracker" | "manual_add">("import");
  const [step, setStep] = useState(1);
  const [sources, setSources] = useState<StatementSource[]>([]);
  const [parserId, setParserId] = useState<ParserId | "">("");
  const [uploadKind, setUploadKind] = useState<"" | "cc" | "non_cc">("");
  const [selectedCcBillId, setSelectedCcBillId] = useState("");

  // Parse results
  const [meta, setMeta] = useState<HdfcStatementMeta | null>(null);
  const [rawRows, setRawRows] = useState<HdfcRawRow[]>([]);
  const [fileName, setFileName] = useState("");
  const [duplicates, setDuplicates] = useState<string[]>([]);

  // Classified transactions
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [classifyProgress, setClassifyProgress] = useState(0);
  const [classifyTotal, setClassifyTotal] = useState(0);
  const [classifyLabel, setClassifyLabel] = useState("");
  const [selectedMetaIds, setSelectedMetaIds] = useState<string[]>([]);
  const [promptDialogOpen, setPromptDialogOpen] = useState(false);
  const transportMetaSelected = selectedMetaIds.includes("transport_upi_150_250");

  const [saved, setSaved] = useState(false);
  const [snapshotDialogOpen, setSnapshotDialogOpen] = useState(false);
  const [snapshotClosingBalance, setSnapshotClosingBalance] = useState("");
  const [snapshotAsOfDate, setSnapshotAsOfDate] = useState("");
  const [snapshotError, setSnapshotError] = useState("");
  const [snapshotSaving, setSnapshotSaving] = useState(false);
  const [ledgerTransactions, setLedgerTransactions] = useState<Transaction[]>([]);
  const [trackerLoading, setTrackerLoading] = useState(false);
  const [trackerError, setTrackerError] = useState("");
  const [splitCommentDrafts, setSplitCommentDrafts] = useState<Record<string, string>>({});
  const [splitCommentSavingId, setSplitCommentSavingId] = useState<string>("");
  const [splitStatusFilter, setSplitStatusFilter] = useState<"all" | NonNullable<Transaction["splitStatus"]>>("all");
  const [splitSearch, setSplitSearch] = useState("");
  const [splitCategoryFilter, setSplitCategoryFilter] = useState<string>("all");
  const [splitSortColumn, setSplitSortColumn] = useState<"date" | "amount" | "status">("date");
  const [splitSortDir, setSplitSortDir] = useState<"asc" | "desc">("desc");
  const [manualBusy, setManualBusy] = useState(false);
  const [manualMessage, setManualMessage] = useState("");
  const [manualTx, setManualTx] = useState({
    id: "",
    refNo: "",
    date: "",
    narration: "",
    comment: "",
    amount: "",
    category: "Other",
    transactionType: "spend" as Transaction["transactionType"],
    paymentMethod: "Other" as PaymentMethod,
    confidence: "",
    annotated: true,
    splitStatus: "none" as NonNullable<Transaction["splitStatus"]>,
    splitSettledAmount: "",
    bankId: "",
    cardId: "",
    statementType: "bank_account" as StatementType,
    closingBalance: "",
    linkedBillId: "",
  });

  // Load existing refNos for dedup check (from DB)
  const getExistingRefNos = async (): Promise<Set<string>> => {
    try {
      const res = await fetch("/api/transactions");
      if (!res.ok) return new Set();
      const txs: Transaction[] = await res.json();
      return new Set(txs.map((t: Transaction) => t.refNo).filter(Boolean));
    } catch { return new Set(); }
  };

  async function saveTransactions(txs: Transaction[]) {
    const res = await fetch("/api/transactions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transactions: txs }),
    });
    if (!res.ok) throw new Error("Failed to persist transactions");
    return res.json();
  }

  const persistLedgerSave = async () => {
    try {
      await saveTransactions(transactions);
      setSaved(true);
    } catch (e) {
      alert("Save failed: " + (e instanceof Error ? e.message : String(e)));
      return;
    }

    setStep(1);
    setMeta(null);
    setRawRows([]);
    setTransactions([]);
    setSources([]);
    setUploadKind("");
    setSelectedCcBillId("");
    setSelectedMetaIds([]);
    setClassifyProgress(0);
    setDuplicates([]);
  };

  const loadLedgerTransactions = useCallback(async () => {
    setTrackerLoading(true);
    setTrackerError("");
    try {
      const res = await fetch("/api/transactions");
      if (!res.ok) throw new Error("Failed to load transactions");
      const data: Transaction[] = await res.json();
      setLedgerTransactions(data);
      const commentDraftMap = data.reduce<Record<string, string>>((acc, tx) => {
        acc[tx.id] = tx.comment ?? "";
        return acc;
      }, {});
      setSplitCommentDrafts(commentDraftMap);
    } catch (e) {
      setTrackerError(e instanceof Error ? e.message : "Failed to load transactions");
    } finally {
      setTrackerLoading(false);
    }
  }, []);

  const patchLedgerTx = useCallback(async (id: string, patch: Partial<Transaction>) => {
    const res = await fetch("/api/transactions", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, ...patch }),
    });

    if (!res.ok) {
      throw new Error("Failed to update transaction");
    }
  }, []);

  const updateSplitStatus = useCallback(async (id: string, splitStatus: NonNullable<Transaction["splitStatus"]>) => {
    await patchLedgerTx(id, { splitStatus });

    setLedgerTransactions((prev) => prev.map((tx) => (tx.id === id ? { ...tx, splitStatus } : tx)));
  }, [patchLedgerTx]);

  const updateLedgerComment = useCallback(async (id: string, comment: string) => {
    setSplitCommentSavingId(id);
    try {
      await patchLedgerTx(id, { comment: comment.trim() ? comment : undefined });
      setLedgerTransactions((prev) => prev.map((tx) => (tx.id === id ? { ...tx, comment: comment.trim() ? comment : undefined } : tx)));
    } finally {
      setSplitCommentSavingId("");
    }
  }, [patchLedgerTx]);

  const handleManualCreate = useCallback(async () => {
    setManualMessage("");

    const amount = Number(manualTx.amount);
    if (!manualTx.refNo.trim() || !manualTx.date.trim() || !manualTx.narration.trim() || Number.isNaN(amount)) {
      setManualMessage("refNo, date, narration and amount are required.");
      return;
    }

    const confidence = manualTx.confidence.trim() ? Number(manualTx.confidence) : undefined;
    const splitSettledAmount = manualTx.splitSettledAmount.trim() ? Number(manualTx.splitSettledAmount) : undefined;
    const closingBalance = manualTx.closingBalance.trim() ? Number(manualTx.closingBalance) : undefined;

    if ((confidence != null && Number.isNaN(confidence)) || (splitSettledAmount != null && Number.isNaN(splitSettledAmount)) || (closingBalance != null && Number.isNaN(closingBalance))) {
      setManualMessage("confidence, split settled amount, and closing balance must be valid numbers.");
      return;
    }

    const payload: Transaction = {
      id: manualTx.id.trim() || `manual-${Date.now()}`,
      refNo: manualTx.refNo.trim(),
      date: manualTx.date.trim(),
      narration: manualTx.narration.trim(),
      comment: manualTx.comment.trim() || undefined,
      amount,
      category: manualTx.category || undefined,
      transactionType: manualTx.transactionType,
      paymentMethod: manualTx.paymentMethod,
      confidence,
      annotated: manualTx.annotated,
      splitStatus: manualTx.splitStatus,
      splitSettledAmount,
      bankId: manualTx.bankId.trim() || undefined,
      cardId: manualTx.cardId.trim() || undefined,
      statementType: manualTx.statementType,
      closingBalance,
      linkedBillId: manualTx.linkedBillId.trim() || undefined,
    };

    setManualBusy(true);
    try {
      const res = await fetch("/api/transactions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transactions: [payload] }),
      });
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || "Failed to create transaction");

      if (result.saved === 1) {
        setManualMessage("Transaction saved.");
        await loadLedgerTransactions();
      } else {
        setManualMessage("No transaction created (likely duplicate refNo for this user).");
      }
    } catch (e) {
      setManualMessage(e instanceof Error ? e.message : "Failed to create transaction");
    } finally {
      setManualBusy(false);
    }
  }, [manualTx, loadLedgerTransactions]);

  const handleParsed = async (m: HdfcStatementMeta, rows: HdfcRawRow[], name: string) => {
    setMeta(m);
    setRawRows(rows);
    setFileName(name);

    // Dedup check against DB
    const existing = await getExistingRefNos();
    const dups = rows.filter(r => r.refNo && existing.has(r.refNo)).map(r => r.refNo);
    setDuplicates(dups);

    setStep(2);
  };

  const currentDedupedRows = useMemo(() => {
    return rawRows.filter(r => !duplicates.includes(r.refNo));
  }, [rawRows, duplicates]);

  const fullPromptText = useMemo(() => {
    const selectedMetaHints = CLASSIFICATION_METAS
      .filter((metaItem) => selectedMetaIds.includes(metaItem.id))
      .map((metaItem) => metaItem.hint);
    return buildFullClassificationPrompt(currentDedupedRows, selectedMetaHints);
  }, [currentDedupedRows, selectedMetaIds]);

  const mapClassifiedToTransactions = useCallback((deduped: HdfcRawRow[], classified: ClassifiedRow[]): Transaction[] => {
    const classMap = new Map(classified.map(c => [c.refNo, c]));
    const source = sources[0];
    const sourceBankId = source?.bankId;
    const validCards = banks.find(b => b.id === sourceBankId)?.cards || [];

    return deduped.map((row, idx) => {
      const cls = classMap.get(row.refNo);
      const inferredPayment = (cls?.paymentMethod ?? "").toLowerCase();

      let aiCardId: string | undefined = source?.cardId;
      if (source?.statementType === "bank_account" && inferredPayment) {
        // Attempt to find a non-CC card matching "upi" or "debit"
        const match = validCards.find(c => c.type !== "credit" && (c.type === inferredPayment.split(" ")[0] || c.nickname.toLowerCase().includes(inferredPayment)));
        if (match) aiCardId = match.id;
      }

      if (source?.statementType === "bank_account" && !inferredPayment) {
        aiCardId = undefined;
      }

      const isDebit = row.withdrawal != null;
      const amt = isDebit ? -(row.withdrawal ?? 0) : (row.deposit ?? 0);
      const amountAbs = Math.abs(amt);
      const narration = row.narration ?? "";
      const narrationLower = narration.toLowerCase();
      const hasUpiSignal =
        inferredPayment.includes("upi") ||
        /\bupi\b/.test(narrationLower) ||
        /@[a-z]/.test(narrationLower);
      const lowSignalCategory = !cls?.category || cls.category === "Other";
      const shouldForceTransport =
        transportMetaSelected &&
        isDebit &&
        amountAbs >= 150 &&
        amountAbs <= 250 &&
        hasUpiSignal &&
        isNarrationUnclearForPurpose(narration) &&
        lowSignalCategory;

      const finalCategory = shouldForceTransport
        ? "Transport"
        : (cls?.category as Category ?? "Other");
      const finalType = shouldForceTransport
        ? "spend"
        : (cls?.transactionType ?? (isDebit ? "spend" : "income"));
      const finalPaymentMethod = source?.statementType === "credit_card"
        ? "Credit Card"
        : shouldForceTransport
          ? "UPI"
          : (cls?.paymentMethod ?? "Other");
      const finalConfidence = shouldForceTransport
        ? Math.max(cls?.confidence ?? 0, 0.8)
        : cls?.confidence;

      return {
        id: `${row.refNo || idx}-${Date.now()}`,
        refNo: row.refNo,
        date: row.date,
        narration: row.narration,
        amount: amt,
        category: finalCategory as Category,
        paymentMethod: finalPaymentMethod as PaymentMethod,
        transactionType: finalType as Transaction["transactionType"],
        confidence: finalConfidence,
        annotated: (finalConfidence ?? 0) >= 0.75,
        splitStatus: "none" as SplitStatus,
        bankId: sourceBankId,
        cardId: source?.statementType === "bank_account" ? aiCardId : source?.cardId,
        statementType: source?.statementType,
        linkedBillId: source?.statementType === "credit_card" ? (selectedCcBillId || undefined) : undefined,
        closingBalance: row.closingBalance,
      };
    });
  }, [sources, banks, transportMetaSelected, selectedCcBillId]);

  const handleApplyPromptClassification = useCallback((classified: ClassifiedRow[]) => {
    const txs = mapClassifiedToTransactions(currentDedupedRows, classified);
    setTransactions(txs);
    setStep(4);
  }, [currentDedupedRows, mapClassifiedToTransactions]);

  const handleValidated = async () => {
    setStep(3);
    const deduped = currentDedupedRows;
    setClassifyTotal(deduped.length);
    setClassifyProgress(0);
    setClassifyLabel("Starting classification…");

    try {
      const selectedMetaHints = CLASSIFICATION_METAS
        .filter((metaItem) => selectedMetaIds.includes(metaItem.id))
        .map((metaItem) => metaItem.hint);

      // Call API in a single request (batching is handled server-side)
      setClassifyLabel(`Sending ${deduped.length} rows to AI…`);
      const res = await fetch("/api/classify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rows: deduped, metaHints: selectedMetaHints }),
      });
      const data = await res.json();
      setClassifyProgress(deduped.length);

      if (!res.ok) throw new Error(data.error ?? "Classification failed");

      const classified: ClassifiedRow[] = data.classified;
      const txs = mapClassifiedToTransactions(deduped, classified);
      setTransactions(txs);
      setStep(4);
    } catch (e) {
      alert("Classification error: " + (e instanceof Error ? e.message : String(e)));
      setStep(2);
    }
  };

  const updateTx = (id: string, patch: Partial<Transaction>) =>
    setTransactions(ts => ts.map(t => t.id === id ? { ...t, ...patch } : t));

  const handleConfirm = async () => {
    const source = sources[0];
    const shouldAskSnapshot = !!meta && source?.statementType === "bank_account" && !!source.bankId;

    if (shouldAskSnapshot) {
      const lastDate = snapshotLastDate;
      const lastDateRows = snapshotLastDateRows;
      const lastRow = lastDateRows.length > 0 ? lastDateRows[lastDateRows.length - 1] : undefined;
      const defaultClosing = lastRow?.closingBalance ?? meta?.closingBalance;
      setSnapshotClosingBalance(defaultClosing != null ? String(defaultClosing) : "");
      setSnapshotAsOfDate(lastRow?.date || lastDate || meta?.endDate || "");
      setSnapshotError("");
      setSnapshotDialogOpen(true);
      return;
    }

    await persistLedgerSave();
  };

  const confirmSnapshotAndSave = async (skipSnapshot: boolean) => {
    if (!skipSnapshot) {
      const closing = snapshotClosingBalance.trim() ? Number(snapshotClosingBalance) : NaN;
      if (!Number.isFinite(closing)) {
        setSnapshotError("Closing balance must be a valid number.");
        return;
      }

      if (!sources[0]?.bankId || !snapshotAsOfDate.trim()) {
        setSnapshotError("Missing bank or date for the snapshot.");
        return;
      }

      setSnapshotSaving(true);
      setSnapshotError("");
      try {
        const res = await fetch("/api/balance-snapshots", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bankId: sources[0].bankId,
            asOfDate: snapshotAsOfDate.trim(),
            closingBalance: closing,
          }),
        });

        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data?.error || "Failed to save snapshot");
        }
      } catch (e) {
        setSnapshotError(e instanceof Error ? e.message : "Failed to save snapshot");
        setSnapshotSaving(false);
        return;
      }
      setSnapshotSaving(false);
    }

    setSnapshotDialogOpen(false);
    await persistLedgerSave();
  };

  const toggleMeta = (metaId: string) => {
    setSelectedMetaIds((prev) =>
      prev.includes(metaId) ? prev.filter((id) => id !== metaId) : [...prev, metaId]
    );
  };

  const [bills, setBills] = useState<any[]>([]);
  useEffect(() => {
    fetch("/api/bills").then(r => r.json()).then(setBills).catch(() => {});
  }, []);

  const handleBillCreated = (bill: any) => {
    setBills((prev) => {
      const exists = prev.some((existing) => existing.id === bill.id);
      if (exists) {
        return prev.map((existing) => (existing.id === bill.id ? { ...existing, ...bill } : existing));
      }
      return [bill, ...prev];
    });
  };

  useEffect(() => {
    if (activeTab !== "import") {
      loadLedgerTransactions();
    }
  }, [activeTab, loadLedgerTransactions]);

  const snapshotLastDate = useMemo(() => {
    if (!rawRows.length) return "";
    return rawRows.reduce((latest, row) => {
      if (!latest) return row.date;
      return parseStatementDate(row.date) > parseStatementDate(latest) ? row.date : latest;
    }, "");
  }, [rawRows]);

  const snapshotLastDateRows = useMemo(() => {
    if (!snapshotLastDate) return [] as HdfcRawRow[];
    return rawRows.filter((row) => row.date === snapshotLastDate && row.closingBalance != null);
  }, [rawRows, snapshotLastDate]);

  const splitTracked = useMemo(() => {
    return ledgerTransactions
      .filter((tx) => tx.splitStatus && tx.splitStatus !== "none")
      .sort((a, b) => compareTxnDateDesc(a.date, b.date));
  }, [ledgerTransactions]);

  const splitTrackerTotal = useMemo(
    () => splitTracked.reduce((sum, tx) => sum + Math.abs(tx.amount), 0),
    [splitTracked]
  );

  const splitTrackerPending = useMemo(
    () =>
      splitTracked
        .filter((tx) => tx.splitStatus === "to_split" || tx.splitStatus === "splitwise_logged")
        .reduce((sum, tx) => sum + Math.abs(tx.amount), 0),
    [splitTracked]
  );

  const splitFilteredTracked = useMemo(() => {
    let result = splitStatusFilter === "all"
      ? splitTracked
      : splitTracked.filter((tx) => tx.splitStatus === splitStatusFilter);

    // Text search filter
    if (splitSearch.trim()) {
      const q = splitSearch.toLowerCase();
      result = result.filter(
        (tx) =>
          tx.narration.toLowerCase().includes(q) ||
          (tx.comment ?? "").toLowerCase().includes(q) ||
          (tx.category ?? "").toLowerCase().includes(q)
      );
    }

    // Category filter
    if (splitCategoryFilter !== "all") {
      result = result.filter((tx) => (tx.category ?? "Other") === splitCategoryFilter);
    }

    // Sorting
    const SPLIT_STATUS_ORDER: Record<string, number> = { to_split: 0, splitwise_logged: 1, settled: 2, none: 3 };
    result = [...result].sort((a, b) => {
      let cmp = 0;
      if (splitSortColumn === "date") {
        cmp = parseTxnDate(a.date) - parseTxnDate(b.date);
      } else if (splitSortColumn === "amount") {
        cmp = Math.abs(a.amount) - Math.abs(b.amount);
      } else if (splitSortColumn === "status") {
        cmp = (SPLIT_STATUS_ORDER[a.splitStatus || "none"] ?? 3) - (SPLIT_STATUS_ORDER[b.splitStatus || "none"] ?? 3);
      }
      return splitSortDir === "asc" ? cmp : -cmp;
    });

    return result;
  }, [splitTracked, splitStatusFilter, splitSearch, splitCategoryFilter, splitSortColumn, splitSortDir]);

  const splitStatusCounts = useMemo(() => {
    return splitTracked.reduce((acc, tx) => {
      const status = tx.splitStatus || "none";
      acc[status] = (acc[status] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);
  }, [splitTracked]);

  const splitCategoriesAvailable = useMemo(() => {
    const cats = new Set(splitTracked.map((tx) => tx.category ?? "Other"));
    return Array.from(cats).sort();
  }, [splitTracked]);

  const toggleSplitSort = useCallback((col: "date" | "amount" | "status") => {
    setSplitSortColumn((prev) => {
      if (prev === col) {
        setSplitSortDir((d) => (d === "asc" ? "desc" : "asc"));
      } else {
        setSplitSortDir(col === "amount" ? "desc" : col === "date" ? "desc" : "asc");
      }
      return col;
    });
  }, []);

  const snapshotBankName = useMemo(() => {
    return sources[0]?.bankId
      ? banks.find((bank) => bank.id === sources[0]?.bankId)?.name
      : undefined;
  }, [sources, banks]);

  if (!loaded) {
    return (
      <div className="p-8 space-y-4 max-w-[1300px]">
        <div>
          <p className="text-xs font-medium text-muted-foreground uppercase tracking-widest mb-1">Transaction Workspace</p>
          <h1 className="text-2xl font-semibold tracking-tight">Transactions</h1>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground py-8">
          <Loader2 className="h-4 w-4 animate-spin text-primary" />
          <span>Loading workspace and accounts…</span>
        </div>
      </div>
    );
  }

  return (
    <div className="p-8 space-y-6 max-w-[1300px]">
      <div>
        <p className="text-xs font-medium text-muted-foreground uppercase tracking-widest mb-1">Transaction Workspace</p>
        <h1 className="text-2xl font-semibold tracking-tight">Transactions</h1>
      </div>

      <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as "import" | "split_tracker" | "manual_add")} className="space-y-5">
        <TabsList>
          <TabsTrigger value="import">Import</TabsTrigger>
          <TabsTrigger value="split_tracker">Split Tracker</TabsTrigger>
          <TabsTrigger value="manual_add">Add Transaction</TabsTrigger>
        </TabsList>

        <TabsContent value="import" className="space-y-6">
          {saved && (
            <div className="rounded-lg bg-emerald-50 border border-emerald-200 p-4 flex items-center gap-3 text-emerald-700">
              <CheckCircle2 className="h-5 w-5" />
              <div>
                <p className="text-sm font-semibold">Transactions saved!</p>
                <p className="text-xs">They are now available in your <Link href="/" className="underline">dashboard</Link>.</p>
              </div>
            </div>
          )}

          <StepBar current={step} />

          {step === 1 && (
            <Step1Upload
              banks={banks}
              bills={bills}
              sources={sources}
              setSources={setSources}
              parserId={parserId}
              setParserId={setParserId}
              uploadKind={uploadKind}
              setUploadKind={setUploadKind}
              selectedCcBillId={selectedCcBillId}
              setSelectedCcBillId={setSelectedCcBillId}
              onParsed={handleParsed}
            />
          )}
          {step === 2 && meta && (
            <Step2Validate
              meta={meta}
              rowCount={rawRows.filter((r) => !duplicates.includes(r.refNo)).length}
              duplicates={duplicates}
              selectedMetaIds={selectedMetaIds}
              onToggleMeta={toggleMeta}
              onConfirm={handleValidated}
              onOpenPromptMode={() => setPromptDialogOpen(true)}
            />
          )}
          {step === 3 && (
            <Step3Classify
              progress={classifyProgress}
              total={classifyTotal}
              current={classifyLabel}
              onOpenPromptMode={() => setPromptDialogOpen(true)}
            />
          )}
          {step === 4 && <Step4Review bills={bills} banks={banks} transactions={transactions} onUpdate={updateTx} onBillCreated={handleBillCreated} onNext={handleConfirm} />}

          <PromptModeDialog
            open={promptDialogOpen}
            onOpenChange={setPromptDialogOpen}
            promptText={fullPromptText}
            rawRowsCount={currentDedupedRows.length}
            onApplyClassification={handleApplyPromptClassification}
          />

          <Dialog open={snapshotDialogOpen} onOpenChange={setSnapshotDialogOpen}>
            <DialogContent className="sm:max-w-[520px]">
              <DialogHeader>
                <DialogTitle>Confirm Balance Snapshot</DialogTitle>
                <DialogDescription>
                  We use this closing balance snapshot for the dashboard. Verify or adjust before saving.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-4 py-1">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="rounded-lg border bg-muted/30 p-3">
                    <p className="text-[10px] text-muted-foreground">Bank</p>
                    <p className="text-sm font-semibold">{snapshotBankName ?? "Selected bank"}</p>
                  </div>
                  <div className="rounded-lg border bg-muted/30 p-3">
                    <p className="text-[10px] text-muted-foreground">As of Date</p>
                    <p className="text-sm font-semibold">{snapshotAsOfDate || "—"}</p>
                  </div>
                </div>

                {snapshotLastDateRows.length > 0 && (
                  <div className="rounded-lg border bg-muted/20 p-3">
                    <p className="text-xs font-semibold">Last Date Closing Balances ({snapshotLastDate})</p>
                    <p className="text-[11px] text-muted-foreground mb-2">
                      Pick the last transaction from the statement date.
                    </p>
                    <div className="space-y-2">
                      {snapshotLastDateRows.map((row) => (
                        <button
                          key={row.refNo || row.narration}
                          type="button"
                          className={`w-full rounded-md border px-3 py-2 text-left text-xs transition-colors ${
                            Number(snapshotClosingBalance) === row.closingBalance
                              ? "border-primary bg-primary/10"
                              : "border-border bg-background hover:bg-muted/40"
                          }`}
                          onClick={() => {
                            setSnapshotClosingBalance(String(row.closingBalance));
                            setSnapshotAsOfDate(row.date);
                          }}
                        >
                          <div className="flex items-center justify-between gap-3">
                            <span className="truncate">{row.narration || "(No narration)"}</span>
                            <span className="font-semibold tabular-nums">{formatINR(row.closingBalance)}</span>
                          </div>
                          {row.refNo && <p className="mt-1 text-[10px] text-muted-foreground font-mono">{row.refNo}</p>}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <p className="text-xs font-medium mb-1">As of Date</p>
                    <Input
                      value={snapshotAsOfDate}
                      onChange={(e) => setSnapshotAsOfDate(e.target.value)}
                      className="h-9"
                      placeholder="DD/MM/YY"
                    />
                  </div>
                  <div>
                    <p className="text-xs font-medium mb-1">Closing Balance</p>
                    <Input
                      type="number"
                      value={snapshotClosingBalance}
                      onChange={(e) => setSnapshotClosingBalance(e.target.value)}
                      className="h-9"
                    />
                  </div>
                </div>

                {snapshotError && (
                  <p className="text-xs text-destructive">{snapshotError}</p>
                )}
              </div>
              <DialogFooter className="gap-2">
                <Button variant="outline" onClick={() => setSnapshotDialogOpen(false)} disabled={snapshotSaving}>
                  Cancel
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => confirmSnapshotAndSave(true)}
                  disabled={snapshotSaving}
                >
                  Save Without Snapshot
                </Button>
                <Button onClick={() => confirmSnapshotAndSave(false)} disabled={snapshotSaving}>
                  {snapshotSaving ? "Saving…" : "Confirm & Save"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </TabsContent>

        <TabsContent value="split_tracker" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-semibold">Splitwise Tracker</CardTitle>
              <CardDescription className="text-xs">
                Track spend transactions from your ledger and update their Splitwise lifecycle.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="rounded-md border bg-muted/30 p-3">
                  <p className="text-[11px] text-muted-foreground">Total In Split Tracker</p>
                  <p className="text-sm font-semibold">{formatINR(splitTrackerTotal)}</p>
                </div>
                <div className="rounded-md border bg-muted/30 p-3">
                  <p className="text-[11px] text-muted-foreground">Pending (To Split + On Splitwise)</p>
                  <p className="text-sm font-semibold">{formatINR(splitTrackerPending)}</p>
                </div>
              </div>

              {trackerError && <p className="text-xs text-destructive">{trackerError}</p>}

              {!trackerLoading && splitTracked.length > 0 && (
                <div className="space-y-3">
                  {/* Status filter pills */}
                  <div className="flex items-center gap-2 flex-wrap">
                    <p className="text-[11px] text-muted-foreground mr-1">Status:</p>
                    <Button
                      size="sm"
                      variant={splitStatusFilter === "all" ? "default" : "outline"}
                      className="h-7 text-[10px] px-3"
                      onClick={() => setSplitStatusFilter("all")}
                    >
                      All ({splitTracked.length})
                    </Button>
                    {(["to_split", "splitwise_logged", "settled"] as const).map((status) => (
                      <Button
                        key={status}
                        size="sm"
                        variant={splitStatusFilter === status ? "default" : "outline"}
                        className="h-7 text-[10px] px-3"
                        onClick={() => setSplitStatusFilter(status)}
                      >
                        {SPLIT_STATUS_LABELS[status]} ({splitStatusCounts[status] || 0})
                      </Button>
                    ))}
                  </div>

                  {/* Search + category filter row */}
                  <div className="flex items-center gap-2 flex-wrap">
                    <div className="relative">
                      <Search className="absolute left-2.5 top-2 h-3.5 w-3.5 text-muted-foreground" />
                      <Input
                        value={splitSearch}
                        onChange={(e) => setSplitSearch(e.target.value)}
                        placeholder="Search narration, comment, category…"
                        className="h-8 pl-8 w-64 text-xs"
                      />
                    </div>
                    <Select value={splitCategoryFilter} onValueChange={(v) => v && setSplitCategoryFilter(v)}>
                      <SelectTrigger className="h-8 w-40 text-xs">
                        <SelectValue placeholder="Category" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All categories</SelectItem>
                        {splitCategoriesAvailable.map((cat) => (
                          <SelectItem key={cat} value={cat} className="text-xs">{cat}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {(splitSearch || splitCategoryFilter !== "all") && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-8 text-[10px] px-2 text-muted-foreground hover:text-foreground"
                        onClick={() => { setSplitSearch(""); setSplitCategoryFilter("all"); }}
                      >
                        Clear filters
                      </Button>
                    )}
                    <span className="ml-auto text-[10px] text-muted-foreground">
                      {splitFilteredTracked.length} of {splitTracked.length} shown
                    </span>
                  </div>
                </div>
              )}

              {trackerLoading ? (
                <p className="text-xs text-muted-foreground">Loading split tracker...</p>
              ) : splitTracked.length === 0 ? (
                <p className="text-xs text-muted-foreground">No split-tracked transactions yet.</p>
              ) : splitFilteredTracked.length === 0 ? (
                <p className="text-xs text-muted-foreground">No transactions with status "{SPLIT_STATUS_LABELS[splitStatusFilter as keyof typeof SPLIT_STATUS_LABELS]}".</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-xs">
                        <button
                          className="inline-flex items-center gap-1 hover:text-foreground transition-colors"
                          onClick={() => toggleSplitSort("date")}
                        >
                          Date
                          {splitSortColumn === "date" ? (
                            splitSortDir === "asc" ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />
                          ) : (
                            <ArrowUpDown className="h-3 w-3 opacity-40" />
                          )}
                        </button>
                      </TableHead>
                      <TableHead className="text-xs">Narration</TableHead>
                      <TableHead className="text-xs">Comment</TableHead>
                      <TableHead className="text-xs text-right">
                        <button
                          className="inline-flex items-center gap-1 hover:text-foreground transition-colors ml-auto"
                          onClick={() => toggleSplitSort("amount")}
                        >
                          Amount
                          {splitSortColumn === "amount" ? (
                            splitSortDir === "asc" ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />
                          ) : (
                            <ArrowUpDown className="h-3 w-3 opacity-40" />
                          )}
                        </button>
                      </TableHead>
                      <TableHead className="text-xs">
                        <button
                          className="inline-flex items-center gap-1 hover:text-foreground transition-colors"
                          onClick={() => toggleSplitSort("status")}
                        >
                          Status
                          {splitSortColumn === "status" ? (
                            splitSortDir === "asc" ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />
                          ) : (
                            <ArrowUpDown className="h-3 w-3 opacity-40" />
                          )}
                        </button>
                      </TableHead>
                      <TableHead className="text-xs">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {splitFilteredTracked.map((tx) => (
                      <TableRow key={tx.id}>
                        <TableCell className="text-xs">{tx.date}</TableCell>
                        <TableCell className="text-xs max-w-[420px] truncate">{tx.narration}</TableCell>
                        <TableCell className="w-[240px]">
                          <div className="flex items-center gap-2">
                            <Input
                              value={splitCommentDrafts[tx.id] ?? tx.comment ?? ""}
                              onChange={(e) => setSplitCommentDrafts((prev) => ({ ...prev, [tx.id]: e.target.value }))}
                              placeholder="Add split note..."
                              className="h-7 text-[10px]"
                            />
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-[10px]"
                              disabled={splitCommentSavingId === tx.id || (splitCommentDrafts[tx.id] ?? tx.comment ?? "") === (tx.comment ?? "")}
                              onClick={async () => {
                                try {
                                  await updateLedgerComment(tx.id, splitCommentDrafts[tx.id] ?? "");
                                } catch {
                                  alert("Failed to save comment.");
                                }
                              }}
                            >
                              Save
                            </Button>
                          </div>
                        </TableCell>
                        <TableCell className="text-xs text-right">{formatINR(tx.amount)}</TableCell>
                        <TableCell className="text-xs">{SPLIT_STATUS_LABELS[tx.splitStatus || "none"]}</TableCell>
                        <TableCell>
                          <div className="flex gap-2 flex-wrap">
                            {tx.splitStatus === "to_split" && (
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 text-[10px]"
                                onClick={async () => {
                                  try {
                                    await updateSplitStatus(tx.id, "splitwise_logged");
                                  } catch {
                                    alert("Failed to mark as put on Splitwise.");
                                  }
                                }}
                              >
                                Mark Put On Splitwise
                              </Button>
                            )}
                            {(tx.splitStatus === "to_split" || tx.splitStatus === "splitwise_logged") && (
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 text-[10px]"
                                onClick={async () => {
                                  try {
                                    await updateSplitStatus(tx.id, "settled");
                                  } catch {
                                    alert("Failed to mark as cleared.");
                                  }
                                }}
                              >
                                Mark Splitwise Cleared
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant="destructive"
                              className="h-7 text-[10px]"
                              onClick={async () => {
                                const confirmed = window.confirm("This will remove this transaction from split tracking. Continue?");
                                if (!confirmed) return;
                                try {
                                  await updateSplitStatus(tx.id, "none");
                                } catch {
                                  alert("Failed to mark as unsplit.");
                                }
                              }}
                            >
                              Mark Unsplit
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="manual_add" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-sm font-semibold">Manual Transaction Entry</CardTitle>
              <CardDescription className="text-xs">
                Enter all fields directly for personal logging.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <Input placeholder="id (optional)" value={manualTx.id} onChange={(e) => setManualTx((prev) => ({ ...prev, id: e.target.value }))} />
                <Input placeholder="refNo (required)" value={manualTx.refNo} onChange={(e) => setManualTx((prev) => ({ ...prev, refNo: e.target.value }))} />
                <Input placeholder="date (required)" value={manualTx.date} onChange={(e) => setManualTx((prev) => ({ ...prev, date: e.target.value }))} />

                <Input placeholder="narration (required)" value={manualTx.narration} onChange={(e) => setManualTx((prev) => ({ ...prev, narration: e.target.value }))} className="md:col-span-3" />
                <Input placeholder="comment (optional)" value={manualTx.comment} onChange={(e) => setManualTx((prev) => ({ ...prev, comment: e.target.value }))} className="md:col-span-3" />
                <Input type="number" placeholder="amount (required)" value={manualTx.amount} onChange={(e) => setManualTx((prev) => ({ ...prev, amount: e.target.value }))} />
                <Input type="number" placeholder="confidence (optional)" value={manualTx.confidence} onChange={(e) => setManualTx((prev) => ({ ...prev, confidence: e.target.value }))} />
                <Input type="number" placeholder="closing balance (optional)" value={manualTx.closingBalance} onChange={(e) => setManualTx((prev) => ({ ...prev, closingBalance: e.target.value }))} />

                <Input type="number" placeholder="split settled amount (optional)" value={manualTx.splitSettledAmount} onChange={(e) => setManualTx((prev) => ({ ...prev, splitSettledAmount: e.target.value }))} />
                <Input placeholder="bankId (optional)" value={manualTx.bankId} onChange={(e) => setManualTx((prev) => ({ ...prev, bankId: e.target.value }))} />
                <Input placeholder="cardId (optional)" value={manualTx.cardId} onChange={(e) => setManualTx((prev) => ({ ...prev, cardId: e.target.value }))} />

                <Input placeholder="linkedBillId (optional)" value={manualTx.linkedBillId} onChange={(e) => setManualTx((prev) => ({ ...prev, linkedBillId: e.target.value }))} />

                <Select value={manualTx.transactionType} onValueChange={(value) => setManualTx((prev) => ({ ...prev, transactionType: value as Transaction["transactionType"] }))}>
                  <SelectTrigger><SelectValue placeholder="transactionType" /></SelectTrigger>
                  <SelectContent>
                    {Object.entries(TX_TYPE_LABELS).map(([value, label]) => (
                      <SelectItem key={value} value={value}>{label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                <Select value={manualTx.paymentMethod} onValueChange={(value) => setManualTx((prev) => ({ ...prev, paymentMethod: value as PaymentMethod }))}>
                  <SelectTrigger><SelectValue placeholder="paymentMethod" /></SelectTrigger>
                  <SelectContent>
                    {["UPI", "Debit", "Credit Card", "Net Banking", "Cash", "Other"].map((value) => (
                      <SelectItem key={value} value={value}>{value}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                <Select value={manualTx.category || "Other"} onValueChange={(value) => setManualTx((prev) => ({ ...prev, category: value ?? "Other" }))}>
                  <SelectTrigger><SelectValue placeholder="category" /></SelectTrigger>
                  <SelectContent>
                    {CATEGORIES.map((value) => (
                      <SelectItem key={value} value={value}>{value}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                <Select value={manualTx.statementType} onValueChange={(value) => setManualTx((prev) => ({ ...prev, statementType: value as StatementType }))}>
                  <SelectTrigger><SelectValue placeholder="statementType" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="bank_account">bank_account</SelectItem>
                    <SelectItem value="credit_card">credit_card</SelectItem>
                  </SelectContent>
                </Select>

                <Select value={manualTx.splitStatus} onValueChange={(value) => setManualTx((prev) => ({ ...prev, splitStatus: value as NonNullable<Transaction["splitStatus"]> }))}>
                  <SelectTrigger><SelectValue placeholder="splitStatus" /></SelectTrigger>
                  <SelectContent>
                    {Object.entries(SPLIT_STATUS_LABELS).map(([value, label]) => (
                      <SelectItem key={value} value={value}>{label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                <Select value={manualTx.annotated ? "true" : "false"} onValueChange={(value) => setManualTx((prev) => ({ ...prev, annotated: value === "true" }))}>
                  <SelectTrigger><SelectValue placeholder="annotated" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="true">annotated: true</SelectItem>
                    <SelectItem value="false">annotated: false</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {manualMessage && <p className="text-xs text-muted-foreground">{manualMessage}</p>}

              <Button onClick={handleManualCreate} disabled={manualBusy}>
                {manualBusy ? "Saving..." : "Save Manual Transaction"}
              </Button>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
