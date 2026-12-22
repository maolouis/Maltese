// 抖音开放 CLI 插件的前端类型。字段与 Rust 的 camelCase 序列化一一对应。

export type DouyinErrorPayload = {
  code: string;
  message: string;
  detail?: string | null;
};

export type CliEnv = {
  installed: boolean;
  exePath: string | null;
  version: string | null;
  skillDir: string | null;
  skillInstalled: boolean;
  installDir: string | null;
};

export type AuthStatus = {
  loggedIn: boolean;
  credentialStatus: string;
  openId: string | null;
  expiresAt: string | null;
  tokenExpired: boolean;
  reauthorizationRequired: boolean;
  missingScopes: string[];
};

export type LoginBegin = {
  status: string;
  loggedIn: boolean;
  reused: boolean;
  pending: boolean;
  qrImagePath: string | null;
  qrDataUrl: string | null;
  verificationUrl: string | null;
  expiresAt: string | null;
  retryAfterSeconds: number;
};

export type LoginComplete = {
  status: string;
  loggedIn: boolean;
  openId: string | null;
  retryAfterSeconds: number;
  message: string | null;
};

export type Profile = {
  openId: string;
  nickname: string;
  signature: string;
  avatarUrl: string | null;
  uniqueId: string | null;
  shortId: string | null;
  followerCount: number;
  followingCount: number;
  awemeCount: number;
  totalFavorited: number;
};

export type Video = {
  id: string;
  title: string;
  desc: string;
  coverUrl: string | null;
  createTime: number;
  shareUrl: string | null;
  diggCount: number;
  commentCount: number;
  shareCount: number;
  collectCount: number;
  playCount: number | null;
};

export type VideoList = {
  videos: Video[];
  hasMore: boolean;
  cursor: string | null;
  warning: string | null;
};

export type ReplyComment = {
  cid: string;
  text: string;
  createTime: number;
  nickname: string;
  userId: string | null;
};

export type Comment = {
  cid: string;
  text: string;
  createTime: number;
  diggCount: number;
  nickname: string;
  avatarUrl: string | null;
  replyId: string | null;
  replyCount: number;
  replyComments?: ReplyComment[];
};

export type CommentPage = {
  total: number;
  hasMore: boolean;
  cursor: string | null;
  comments: Comment[];
};

export type AccountRecord = {
  openId: string;
  nickname: string;
  avatarUrl: string | null;
  uniqueId: string | null;
  shortId: string | null;
  lastLoginAt: number;
  lastSeenAt: number;
};

export type AccountBook = {
  version: number;
  accounts: AccountRecord[];
};

export type AccountView = {
  accounts: AccountRecord[];
  activeOpenId: string | null;
};

export type UpdateCheck = {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
};

export type InstallResult = {
  installed: boolean;
  exePath: string | null;
  version: string | null;
  logTail: string;
};

export type WriteResult = {
  submitted: boolean;
  message: string;
  logId: string | null;
  receiptCommentId?: string | null;
};

// T-61：AI 只读指令 + 回复提案状态机（字段与 Rust 的 camelCase 序列化一一对应）。
export type ProposalState =
  | "proposed"
  | "confirmed"
  | "submitting"
  | "submitted_verified"
  | "submitted_unverified"
  | "submit_unknown"
  | "failed"
  | "blocked"
  | "cancelled"
  | "expired";

export type ProposalSubmission = {
  startedAt: number | null;
  finishedAt: number | null;
  sendAttempted: boolean;
  logId: string | null;
  receiptCommentId: string | null;
  readbackVerdict: string | null;
  readbackAttempts: number;
  checkedAt: number | null;
  errorCode: string | null;
  errorMessage: string | null;
};

export type ReplyProposal = {
  id: string;
  protocolVersion: number;
  operation: string;
  accountNickname: string;
  videoId: string;
  videoTitle: string;
  videoShareUrl: string | null;
  commentId: string;
  commentAuthor: string;
  commentText: string;
  commentDigest: string;
  replyText: string;
  replyDigest: string;
  snapshotDigest: string;
  sourceChannel: string;
  sourceWindow: string;
  sourceRequestId: string;
  createdAt: number;
  expiresAt: number;
  confirmedAt: number | null;
  confirmedByWindow: string | null;
  confirmExpiresAt: number | null;
  state: ProposalState;
  submission: ProposalSubmission | null;
  errorCode: string | null;
  errorMessage: string | null;
};

export type DouyinOpsCapabilities = {
  pluginInstalled: boolean;
  pluginEnabled: boolean;
  cliInstalled: boolean;
  cliVersion: string | null;
  commentList: boolean;
  commentReply: boolean;
  loggedIn: boolean;
  nickname: string | null;
  canRead: boolean;
  canPropose: boolean;
  canSubmit: boolean;
  blockCode: string | null;
  blockMessage: string | null;
};
