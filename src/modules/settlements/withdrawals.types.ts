// Exactly one of vendorId / riderId is set.
export type WithdrawalBeneficiary =
  | { vendorId: string; riderId?: undefined }
  | { riderId: string; vendorId?: undefined };

export type WithdrawalBalance = {
  // Earnings past the hold, net of refunds, that a withdrawal would pay now. Can be negative
  // when refunds exceed earnings; the deficit comes off future earnings.
  availableKobo: number;
  // Delivered earnings still inside the hold window.
  pendingKobo: number;
  // Withdrawals sent to Paystack and not yet confirmed.
  processingKobo: number;
  minimumKobo: number;
  // Hold that applies to this beneficiary (longer until their first paid settlement).
  holdMinutes: number;
  // Most that may be withdrawn per Lagos day; 0 means no cap.
  dailyLimitKobo: number;
  // Still allowed today under the cap, or null when there is no cap.
  dailyRemainingKobo: number | null;
  // Fee taken from a withdrawal of the available balance (passed on from Paystack's transfer fee).
  withdrawalFeeKobo: number;
  // What would reach the bank: available minus the fee. 0 when nothing is withdrawable.
  receiveKobo: number;
  payoutAccountReady: boolean;
  enabled: boolean;
  canWithdraw: boolean;
};

export type WithdrawalRequestOutcome =
  | { outcome: 'created'; settlementId: string; amountKobo: number }
  | {
      outcome: 'disabled' | 'no_payout_account' | 'below_minimum' | 'over_limit';
      amountKobo: number;
      minimumKobo: number;
    };

export type WithdrawalResult = {
  settlementId: string;
  // What is sent to the bank (earnings minus the withdrawal fee).
  amountKobo: number;
  // pending: Paystack accepted the transfer; success: already paid; processing: outcome is
  // being confirmed and completes automatically.
  status: 'pending' | 'success' | 'processing';
  reference: string | null;
};

export type WithdrawalsRepositoryContract = {
  hasVendorAccess: (vendorId: string, userId: string) => Promise<boolean>;
  findRiderIdForUser: (userId: string, riderId?: string) => Promise<string | undefined>;
  getBalance: (
    beneficiary: WithdrawalBeneficiary
  ) => Promise<Omit<WithdrawalBalance, 'canWithdraw' | 'withdrawalFeeKobo' | 'receiveKobo'>>;
  // Fee that would be charged for withdrawing this gross amount.
  getWithdrawalFee: (grossKobo: number) => Promise<number>;
  requestWithdrawal: (
    beneficiary: WithdrawalBeneficiary,
    requestedBy: string
  ) => Promise<WithdrawalRequestOutcome>;
};
