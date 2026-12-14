import { isRecord } from "./types.js";
import type { Operator, RpcRequest } from "./types.js";
import { PreferenceError, unsignedAmount } from "./preferences.js";

export function checkQuoteRequest(
  body: RpcRequest | RpcRequest[],
  cap: string | undefined,
  mint: string,
) {
  if (Array.isArray(body))
    throw new PreferenceError("JSON-RPC batches are not supported");
  if (cap === undefined) return;
  if (unsignedAmount(cap) === null)
    throw new PreferenceError("Invalid maxFeeNeiroRaw");
  if (
    body.method !== "estimateTransactionFee" ||
    !isRecord(body.params) ||
    body.params.fee_token !== mint ||
    !(typeof body.id === "string" || Number.isSafeInteger(body.id))
  )
    throw new PreferenceError(
      "maxFeeNeiroRaw requires one estimateTransactionFee request with an ID and explicit NEIRO fee_token; it does not apply to signing or submission",
    );
}
export interface QuoteFailure {
  message: string;
  status: number;
  code: number;
}
// These are response consistency checks, not pricing math or transaction verification.
// A Kora quote does not echo its token mint; the requested fee_token is the unit
// context. We cannot independently prove the token conversion from this response.
export function checkQuotes(
  body: RpcRequest | RpcRequest[],
  response: unknown,
  row: Operator,
  cap?: string,
): QuoteFailure | null {
  if (Array.isArray(body))
    return {
      status: 400,
      code: -32600,
      message: "JSON-RPC batches are not supported",
    };
  if (body.method !== "estimateTransactionFee") return null;
  const parsedCap = cap === undefined ? null : unsignedAmount(cap);
  if (cap !== undefined && parsedCap === null)
    return {
      status: 400,
      code: -32602,
      message: "Invalid maxFeeNeiroRaw",
    };
  const invalid = (): QuoteFailure => ({
    status: 502,
    code: -32002,
    message: "Operator quote failed identity or response checks",
  });
  if (body.id === undefined) {
    if (parsedCap !== null) return invalid();
    return null;
  }
  if (!isRecord(response) || response.id !== body.id) return invalid();
  const reply = response;
  if (reply.jsonrpc !== "2.0") return invalid();
  if (Object.hasOwn(reply, "error") && !Object.hasOwn(reply, "result"))
    return null; // Preserve Kora's own error unchanged.
  if (Object.hasOwn(reply, "error") || !isRecord(reply.result))
    return invalid();
  const quote = reply.result;
  const isFree = isRecord(row.price) && row.price.type === "free";
  const lamports = unsignedAmount(quote.fee_in_lamports);
  if (
    quote.signer_pubkey !== row.payer ||
    quote.payment_address !== row.paymentAddress ||
    lamports === null
  )
    return invalid();
  const token = isRecord(body.params) ? body.params.fee_token : undefined;
  // Kora may omit token conversion for a genuinely free (zero-lamport) quote.
  const amount =
    quote.fee_in_token == null && isFree && lamports === 0n
      ? 0n
      : unsignedAmount(quote.fee_in_token);
  if (token !== undefined && (typeof token !== "string" || amount === null))
    return invalid();
  if (quote.fee_in_token != null && amount === null) return invalid();
  if (Object.hasOwn(quote, "fee_token") && quote.fee_token !== token)
    return invalid();
  if (parsedCap !== null && (amount === null || amount > parsedCap))
    return {
      status: 422,
      code: -32003,
      message: "Operator quote exceeds maxFeeNeiroRaw",
    };
  return null;
}
