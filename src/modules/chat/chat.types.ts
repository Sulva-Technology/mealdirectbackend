import type { CursorPage } from '../../common/api/pagination.js';

export type ChatSenderRole = 'rider' | 'customer' | 'vendor' | 'admin';

export type ChatMessage = {
  id: string;
  batchId: string;
  senderUserId: string;
  senderLabel: string;
  senderRole: ChatSenderRole;
  body: string;
  // text = ordinary message; location = rider-shared map pin (latitude/longitude set).
  kind: 'text' | 'location';
  latitude: number | null;
  longitude: number | null;
  createdAt: string;
  mine: boolean;
};

export type ChatWindow = {
  // True from the moment the rider accepts the batch until the chat TTL runs out.
  open: boolean;
  // When the chat closes; null while no rider has accepted the batch yet.
  expiresAt: string | null;
};

export type ChatStatus = ChatWindow & {
  // The caller may post right now (open and the batch is not finished).
  canPost: boolean;
};

export type ChatParticipant = {
  userId: string;
  role: ChatSenderRole;
  label: string;
  joinedAt: string;
};

export type ChatMessageListInput = {
  cursor?: string;
  limit: number;
};

export type ChatRepositoryContract = {
  isParticipant: (batchId: string, userId: string) => Promise<boolean>;
  findBatchStatus: (batchId: string) => Promise<string | undefined>;
  ensureAdminParticipant: (batchId: string, userId: string) => Promise<void>;
  findChatWindow: (batchId: string) => Promise<ChatWindow>;
  insertMessage: (batchId: string, senderUserId: string, body: string) => Promise<ChatMessage>;
  insertLocation: (
    batchId: string,
    senderUserId: string,
    latitude: number,
    longitude: number
  ) => Promise<ChatMessage>;
  listMessages: (
    batchId: string,
    viewerUserId: string,
    input: ChatMessageListInput
  ) => Promise<CursorPage<ChatMessage>>;
  listParticipants: (batchId: string) => Promise<ChatParticipant[]>;
};
