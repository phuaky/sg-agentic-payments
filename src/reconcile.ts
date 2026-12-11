// File-system side of bank reconciliation.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseBankCsv, type BankCredit, type ParsedCsv } from "./reconcile-core.ts";

export * from "./reconcile-core.ts";

/** Stable row ID, so the same bank row is never recorded twice. */
export const bankRowId = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 12);

export const readBankCsv = (filePath: string): ParsedCsv => parseBankCsv(readFileSync(filePath, "utf8"), basename(filePath), bankRowId);
export const readBankCsvCredits = (filePath: string): BankCredit[] => readBankCsv(filePath).credits;
