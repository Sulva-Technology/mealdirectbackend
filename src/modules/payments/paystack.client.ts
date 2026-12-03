import { BadGatewayException, BadRequestException, Inject, Injectable } from '@nestjs/common';

import { ErrorCodes } from '../../common/errors/error-codes.js';
import { EnvService } from '../../config/env.service.js';
import type {
  PaystackClientContract,
  PaystackCustomerInput,
  PaystackCustomerResult,
  PaystackDedicatedAccountInput,
  PaystackDedicatedAccountResult,
  PaystackFetchTransferResult,
  PaystackInitializeInput,
  PaystackInitializeResult,
  PaystackRecipientDetails,
  PaystackRecipientInput,
  PaystackRecipientResult,
  PaystackRefundInput,
  PaystackRefundResult,
  PaystackResolveAccountInput,
  PaystackResolveAccountResult,
  PaystackTransferInput,
  PaystackTransferResult,
  PaystackVerifyResult
} from './payments.types.js';

type PaystackEnvelope = {
  status?: boolean;
  message?: string;
  data?: unknown;
  meta?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringFrom(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberFrom(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function badGateway(message: string): BadGatewayException {
  return new BadGatewayException({
    code: ErrorCodes.INTERNAL_SERVER_ERROR,
    message
  });
}

/**
 * Paystack answered 404: the resource (e.g. a transfer reference) does not exist. Kept distinct
 * from every other upstream failure (429, 5xx, auth) because only a 404 proves "never created".
 */
export class PaystackNotFoundError extends BadGatewayException {}

// Upper bound for any Paystack call so a stalled upstream can never hang a request (or a
// withdrawal) forever. A timeout surfaces as a non-HTTP error, i.e. "outcome unknown".
const PAYSTACK_REQUEST_TIMEOUT_MS = 20_000;

@Injectable()
export class PaystackClient implements PaystackClientContract {
  constructor(@Inject(EnvService) private readonly env: EnvService) {}

  async initializeTransaction(input: PaystackInitializeInput): Promise<PaystackInitializeResult> {
    // Return the customer to the order's payment-status screen after checkout, so its
    // poll triggers our active verify. Without this Paystack redirects to the dashboard
    // default and a paid order can sit showing "pending" until a webhook lands.
    const orderId = input.metadata.orderId;
    const customerAppBase = this.env.get('APP_URL_CUSTOMER');
    const callbackUrl =
      input.callbackUrl ??
      (orderId !== undefined && customerAppBase !== undefined
        ? `${customerAppBase}/#/payment/status/${orderId}`
        : undefined);

    const envelope = await this.request('/transaction/initialize', {
      method: 'POST',
      body: JSON.stringify({
        amount: input.amountKobo,
        currency: input.currency,
        email: input.email,
        metadata: input.metadata,
        reference: input.reference,
        ...(callbackUrl === undefined ? {} : { callback_url: callbackUrl })
      })
    });

    if (!isRecord(envelope.data)) {
      throw badGateway('Paystack initialization returned an invalid response.');
    }

    const authorizationUrl = stringFrom(envelope.data.authorization_url);
    const accessCode = stringFrom(envelope.data.access_code);
    const reference = stringFrom(envelope.data.reference);
    if (authorizationUrl === undefined || accessCode === undefined || reference === undefined) {
      throw badGateway('Paystack initialization response was missing checkout details.');
    }

    return {
      accessCode,
      authorizationUrl,
      providerPayload: this.providerPayload(envelope),
      reference
    };
  }

  async verifyTransaction(reference: string): Promise<PaystackVerifyResult> {
    const envelope = await this.request(`/transaction/verify/${encodeURIComponent(reference)}`, {
      method: 'GET'
    });

    if (!isRecord(envelope.data)) {
      throw badGateway('Paystack verification returned an invalid response.');
    }

    const status = stringFrom(envelope.data.status);
    const verifiedReference = stringFrom(envelope.data.reference);
    const amountKobo = numberFrom(envelope.data.amount);
    const currency = stringFrom(envelope.data.currency);
    const transactionId = stringFrom(envelope.data.id) ?? numberFrom(envelope.data.id)?.toString();

    if (
      status === undefined ||
      verifiedReference === undefined ||
      amountKobo === undefined ||
      currency === undefined ||
      transactionId === undefined
    ) {
      throw badGateway('Paystack verification response was missing payment details.');
    }

    return {
      amountKobo,
      currency,
      providerPayload: this.providerPayload(envelope),
      reference: verifiedReference,
      status,
      transactionId
    };
  }

  /** One page (up to 100) of successful transactions created at or after fromIso. */
  async listSuccessfulTransactions(
    fromIso: string,
    page: number
  ): Promise<{ transactions: Record<string, unknown>[]; pageCount: number }> {
    const query = new URLSearchParams({
      status: 'success',
      from: fromIso,
      perPage: '100',
      page: String(page)
    });
    const envelope = await this.request(`/transaction?${query.toString()}`, { method: 'GET' });
    const transactions = Array.isArray(envelope.data) ? envelope.data.filter(isRecord) : [];
    const pageCount = isRecord(envelope.meta) ? numberFrom(envelope.meta.pageCount) : undefined;
    return { transactions, pageCount: pageCount ?? 1 };
  }

  async createRefund(input: PaystackRefundInput): Promise<PaystackRefundResult> {
    const body: Record<string, unknown> = {
      amount: input.amountKobo,
      transaction: input.transaction
    };
    if (input.reasonText !== undefined) {
      body.customer_note = input.reasonText;
      body.merchant_note = input.reasonText;
    }

    const envelope = await this.request('/refund', {
      method: 'POST',
      body: JSON.stringify(body)
    });

    if (!isRecord(envelope.data)) {
      throw badGateway('Paystack refund returned an invalid response.');
    }

    const id = stringFrom(envelope.data.id) ?? numberFrom(envelope.data.id);
    const status = stringFrom(envelope.data.status) ?? 'pending';
    const amountKobo = numberFrom(envelope.data.amount) ?? input.amountKobo;
    if (id === undefined) {
      throw badGateway('Paystack refund response was missing a refund reference.');
    }

    return {
      amountKobo,
      id,
      providerPayload: this.providerPayload(envelope),
      status
    };
  }

  // Ask the bank who owns the account, so payouts only ever target a verified holder.
  async resolveAccount(input: PaystackResolveAccountInput): Promise<PaystackResolveAccountResult> {
    const query = new URLSearchParams({
      account_number: input.accountNumber,
      bank_code: input.bankCode
    });
    const envelope = await this.request(`/bank/resolve?${query.toString()}`, { method: 'GET' });

    if (!isRecord(envelope.data)) {
      throw badGateway('Paystack account lookup returned an invalid response.');
    }
    const accountName = stringFrom(envelope.data.account_name);
    if (accountName === undefined || accountName.length === 0) {
      throw badGateway('Paystack account lookup was missing the account name.');
    }
    return { accountName };
  }

  async createTransferRecipient(input: PaystackRecipientInput): Promise<PaystackRecipientResult> {
    const envelope = await this.request('/transferrecipient', {
      method: 'POST',
      body: JSON.stringify({
        type: 'nuban',
        name: input.name,
        account_number: input.accountNumber,
        bank_code: input.bankCode,
        currency: input.currency
      })
    });

    if (!isRecord(envelope.data)) {
      throw badGateway('Paystack recipient returned an invalid response.');
    }

    const recipientCode = stringFrom(envelope.data.recipient_code);
    if (recipientCode === undefined) {
      throw badGateway('Paystack recipient response was missing a code.');
    }

    return { providerPayload: this.providerPayload(envelope), recipientCode };
  }

  async fetchTransferRecipient(recipientCode: string): Promise<PaystackRecipientDetails> {
    const envelope = await this.request(`/transferrecipient/${encodeURIComponent(recipientCode)}`, {
      method: 'GET'
    });

    if (!isRecord(envelope.data) || !isRecord(envelope.data.details)) {
      throw badGateway('Paystack recipient lookup returned an invalid response.');
    }

    const details = envelope.data.details;
    const accountNumber = stringFrom(details.account_number);
    const accountName = stringFrom(details.account_name) ?? stringFrom(envelope.data.name);
    const bankName = stringFrom(details.bank_name);
    const bankCode = stringFrom(details.bank_code);

    if (accountNumber === undefined || bankName === undefined) {
      throw badGateway('Paystack recipient response was missing bank account details.');
    }

    return {
      accountNumber,
      accountName: accountName ?? '',
      bankName,
      bankCode: bankCode ?? ''
    };
  }

  async initiateTransfer(input: PaystackTransferInput): Promise<PaystackTransferResult> {
    const envelope = await this.request('/transfer', {
      method: 'POST',
      body: JSON.stringify({
        source: 'balance',
        amount: input.amountKobo,
        recipient: input.recipientCode,
        reference: input.reference,
        reason: input.reason
      })
    });

    if (!isRecord(envelope.data)) {
      throw badGateway('Paystack transfer returned an invalid response.');
    }

    const transferCode = stringFrom(envelope.data.transfer_code);
    const status = stringFrom(envelope.data.status) ?? 'pending';
    if (transferCode === undefined) {
      throw badGateway('Paystack transfer response was missing a code.');
    }

    return { providerPayload: this.providerPayload(envelope), status, transferCode };
  }

  async fetchTransfer(referenceOrCode: string): Promise<PaystackFetchTransferResult> {
    const envelope = await this.request(`/transfer/verify/${encodeURIComponent(referenceOrCode)}`, {
      method: 'GET'
    });

    if (!isRecord(envelope.data)) {
      throw badGateway('Paystack transfer verification returned an invalid response.');
    }

    const status = stringFrom(envelope.data.status);
    if (status === undefined) {
      throw badGateway('Paystack transfer verification response was missing a status.');
    }

    return { providerPayload: this.providerPayload(envelope), status };
  }

  async createCustomer(input: PaystackCustomerInput): Promise<PaystackCustomerResult> {
    const envelope = await this.request('/customer', {
      method: 'POST',
      body: JSON.stringify({
        email: input.email,
        ...(input.firstName === undefined ? {} : { first_name: input.firstName }),
        ...(input.lastName === undefined ? {} : { last_name: input.lastName }),
        ...(input.phone === undefined ? {} : { phone: input.phone })
      })
    });

    if (!isRecord(envelope.data)) {
      throw badGateway('Paystack customer creation returned an invalid response.');
    }

    const customerCode = stringFrom(envelope.data.customer_code);
    if (customerCode === undefined) {
      throw badGateway('Paystack customer creation response was missing the customer code.');
    }

    return { customerCode, providerPayload: this.providerPayload(envelope) };
  }

  async createDedicatedAccount(
    input: PaystackDedicatedAccountInput
  ): Promise<PaystackDedicatedAccountResult> {
    const preferredBank = input.preferredBank ?? this.env.get('WALLET_DVA_PROVIDER');
    const envelope = await this.request('/dedicated_account', {
      method: 'POST',
      body: JSON.stringify({
        customer: input.customerCode,
        preferred_bank: preferredBank,
        ...(input.firstName === undefined ? {} : { first_name: input.firstName }),
        ...(input.lastName === undefined ? {} : { last_name: input.lastName }),
        ...(input.phone === undefined ? {} : { phone: input.phone })
      })
    });

    if (!isRecord(envelope.data)) {
      throw badGateway('Paystack dedicated account creation returned an invalid response.');
    }

    const bank = isRecord(envelope.data.bank) ? envelope.data.bank : {};
    const accountNumber = stringFrom(envelope.data.account_number);
    const accountName = stringFrom(envelope.data.account_name);
    const bankName = stringFrom(bank.name);
    const bankSlug = stringFrom(bank.slug);

    if (
      accountNumber === undefined ||
      accountName === undefined ||
      bankName === undefined ||
      bankSlug === undefined
    ) {
      throw badGateway('Paystack dedicated account response was missing bank details.');
    }

    return {
      accountNumber,
      accountName,
      bankName,
      bankSlug,
      providerPayload: this.providerPayload(envelope)
    };
  }

  private async request(path: string, init: RequestInit): Promise<PaystackEnvelope> {
    const secret = this.env.get('PAYSTACK_SECRET_KEY');
    if (secret === undefined) {
      throw new BadRequestException({
        code: ErrorCodes.VALIDATION_FAILED,
        message: 'Paystack is not configured.'
      });
    }

    const response = await fetch(`${this.env.get('PAYSTACK_BASE_URL')}${path}`, {
      ...init,
      signal: AbortSignal.timeout(PAYSTACK_REQUEST_TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json'
      }
    });
    const payload = await response.json();

    if (!isRecord(payload)) {
      throw badGateway('Paystack returned a malformed response.');
    }

    const envelope = payload as PaystackEnvelope;
    if (response.status === 404) {
      throw new PaystackNotFoundError({
        code: ErrorCodes.INTERNAL_SERVER_ERROR,
        message: stringFrom(envelope.message) ?? 'Paystack resource was not found.'
      });
    }
    if (!response.ok || envelope.status !== true) {
      throw badGateway(stringFrom(envelope.message) ?? 'Paystack rejected the payment request.');
    }

    return envelope;
  }

  private providerPayload(envelope: PaystackEnvelope): Record<string, unknown> {
    return {
      ...(envelope.status === undefined ? {} : { status: envelope.status }),
      ...(envelope.message === undefined ? {} : { message: envelope.message }),
      ...(isRecord(envelope.data) ? { data: envelope.data } : {})
    };
  }
}
