export const waitlistRoles = ['student', 'staff', 'vendor', 'rider'] as const;
export const foodSources = [
  'cafeteria',
  'cook_myself',
  'buka_outside',
  'delivery_app',
  'whatsapp_vendors',
  'other'
] as const;
export const budgetBands = ['under_1500', '1500_2500', '2500_4000', 'over_4000'] as const;
export const frequencyBands = ['0', '1_2', '3_5', '6_plus'] as const;
export const painPoints = [
  'price',
  'time',
  'quality',
  'distance',
  'hygiene',
  'variety',
  'other'
] as const;

export type WaitlistRole = (typeof waitlistRoles)[number];
export type FoodSource = (typeof foodSources)[number];
export type BudgetBand = (typeof budgetBands)[number];
export type FrequencyBand = (typeof frequencyBands)[number];
export type PainPoint = (typeof painPoints)[number];

/** Signups a campus needs before the launch team commits to opening it. */
export const WAITLIST_LAUNCH_THRESHOLD = 500;
/** A campus shows on the public leaderboard only from this many signups, so a typo or a prank entry never appears publicly. */
export const WAITLIST_PUBLIC_MINIMUM = 10;

export type JoinWaitlistInput = {
  fullName: string;
  phone: string;
  email?: string;
  campusName: string;
  state?: string;
  role: WaitlistRole;
  currentFoodSource?: FoodSource;
  budgetBand?: BudgetBand;
  ordersPerWeekBand?: FrequencyBand;
  biggestPain?: PainPoint;
  feedback?: string;
  referredByCode?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
};

export type UpsertSignupRecord = Omit<JoinWaitlistInput, 'referredByCode'> & {
  referralCode: string;
  referredByCode?: string;
};

export type UpsertSignupResult = {
  referralCode: string;
  campusName: string;
  campusKey: string;
  created: boolean;
};

export type JoinWaitlistResult = {
  referralCode: string;
  campusName: string;
  /** Signups for this campus, including this one. */
  campusCount: number;
  launchThreshold: number;
  /** false when this phone had already joined for this campus (answers were updated). */
  isNew: boolean;
};

export type CampusLeaderboardRow = {
  campusKey: string;
  campusName: string;
  signups: number;
  progressPercent: number;
};

export type CampusLeaderboard = {
  launchThreshold: number;
  publicMinimum: number;
  totalSignups: number;
  campuses: CampusLeaderboardRow[];
};

export type BreakdownEntry = { value: string; count: number };

export type WaitlistCampusSummary = {
  campusKey: string;
  campusName: string;
  total: number;
  students: number;
  staff: number;
  vendors: number;
  riders: number;
  last7Days: number;
  referred: number;
  progressPercent: number;
  /** Share of answering students who would order 3+ times a week, 0-100. */
  highIntentPercent: number;
  topPain: string | null;
  topBudget: string | null;
};

export type WaitlistReferrer = {
  id: string;
  fullName: string;
  phone: string;
  campusName: string;
  referrals: number;
};

export type WaitlistSummary = {
  launchThreshold: number;
  totalSignups: number;
  last7Days: number;
  campuses: WaitlistCampusSummary[];
  survey: {
    role: BreakdownEntry[];
    currentFoodSource: BreakdownEntry[];
    budgetBand: BreakdownEntry[];
    ordersPerWeekBand: BreakdownEntry[];
    biggestPain: BreakdownEntry[];
  };
  sources: BreakdownEntry[];
  topReferrers: WaitlistReferrer[];
};

export type WaitlistSignup = {
  id: string;
  fullName: string;
  phone: string;
  email: string | null;
  campusName: string;
  campusKey: string;
  state: string | null;
  role: WaitlistRole;
  currentFoodSource: FoodSource | null;
  budgetBand: BudgetBand | null;
  ordersPerWeekBand: FrequencyBand | null;
  biggestPain: PainPoint | null;
  feedback: string | null;
  referralCode: string;
  referrals: number;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  createdAt: string;
};

export type WaitlistSignupQuery = {
  campusKey?: string;
  role?: WaitlistRole;
  cursor?: { createdAt: string; id: string };
  limit: number;
};

export type WaitlistRepositoryContract = {
  upsertSignup: (record: UpsertSignupRecord) => Promise<UpsertSignupResult>;
  countForCampus: (campusKey: string) => Promise<number>;
  getLeaderboard: (
    minimum: number,
    limit: number
  ) => Promise<{
    total: number;
    rows: { campusKey: string; campusName: string; signups: number }[];
  }>;
  getSummary: () => Promise<
    Omit<WaitlistSummary, 'launchThreshold' | 'campuses'> & {
      campuses: Omit<WaitlistCampusSummary, 'progressPercent'>[];
    }
  >;
  listSignups: (query: WaitlistSignupQuery) => Promise<WaitlistSignup[]>;
};
